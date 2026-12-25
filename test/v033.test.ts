import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { FileChangeType } from "vscode-languageserver/node";
import { LintEngine } from "../server/src/engine.js";
import { applyFixes } from "../server/src/fixer.js";
import {
  getIndexSnapshotPath,
  INDEX_CACHE_PRISMCOP_VERSION,
  INDEX_CACHE_SCHEMA_VERSION,
  loadProjectSnapshot,
} from "../server/src/navigation/diskCache.js";
import { ALL_RULES } from "../server/src/rules/index.js";
import type { WorkspaceConfig } from "../server/src/types.js";
import { WorkspaceManager } from "../server/src/workspaceManager.js";

function makeConfig(targetRailsVersion: number | null = null): WorkspaceConfig {
  return {
    targetRubyVersion: 3.3,
    targetRailsVersion,
    excludePatterns: [],
    disabledRules: new Set(),
    severityOverrides: new Map(),
  };
}

const tempDirs: string[] = [];

function createTempTree(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "prismcop-v033-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.3.3 Section 1 & 2: Find All References", () => {
  it("resolves local variables with block shadowing isolation, instance variables across class files, and project-wide calls/constants/callbacks/&:proc with false-positive filtering and multi-project isolation", async () => {
    const parent = createTempTree({
      "proj1/.ruby-version": "3.3.0\n",
      "proj1/app/models/user.rb": [
        "class User",
        "  def activate",
        "    @status = :active",
        "    @status",
        "  end",
        "",
        "  def check_shadow(user)",
        "    total = 1",
        "    items.each do |total|",
        "      total + 1",
        "    end",
        "    total + user.to_i",
        "  end",
        "end",
        "",
      ].join("\n"),
      "proj1/app/models/user_extra.rb": [
        "class User",
        "  def status_label",
        "    @status.to_s",
        "  end",
        "end",
        "",
      ].join("\n"),
      "proj1/app/models/invoice.rb": [
        "class Invoice",
        "  def activate",
        "    :invoice",
        "  end",
        "end",
        "",
      ].join("\n"),
      "proj1/app/controllers/users_controller.rb": [
        "class UsersController",
        "  before_action :load_user",
        "",
        "  def update",
        "    u = User.find(1)",
        "    u.activate",
        "    inv = Invoice.find(2)",
        "    inv.activate",
        "    users.each(&:activate)",
        "    load_user",
        "  end",
        "",
        "  private",
        "",
        "  def load_user",
        "    @current = User.new",
        "  end",
        "end",
        "",
      ].join("\n"),
      "proj2/.ruby-version": "3.3.0\n",
      "proj2/app/models/user.rb": [
        "class User",
        "  def activate",
        "    :other_project",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const p1 = path.join(parent, "proj1");
    const p2 = path.join(parent, "proj2");
    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(p1).href, pathToFileURL(p2).href]);

    const readDoc = (abs: string) => ({
      uri: pathToFileURL(abs).href,
      text: readFileSync(abs, "utf8"),
    });

    const userDoc = readDoc(path.join(p1, "app/models/user.rb"));
    const userExtraUri = pathToFileURL(path.join(p1, "app/models/user_extra.rb")).href;
    const ctrlDoc = readDoc(path.join(p1, "app/controllers/users_controller.rb"));

    // 1. Local variable `total` at line 7 (`total = 1`) — excludes shadowed `|total|` and `total + 1` inside block!
    const outerTotalRefs = await manager.getReferences(
      userDoc.uri,
      { line: 7, character: 5 },
      true,
      { version: 1, text: userDoc.text }
    );
    expect(outerTotalRefs.map((l) => l.range.start.line)).toEqual([7, 11]);

    // Inner shadowed `total` inside block at line 9 (`total + 1`) only matches block param + body
    const innerTotalRefs = await manager.getReferences(
      userDoc.uri,
      { line: 9, character: 7 },
      true,
      { version: 1, text: userDoc.text }
    );
    expect(innerTotalRefs.map((l) => l.range.start.line)).toEqual([8, 9]);

    // `includeDeclaration: false` omits the declaration line
    const outerNoDecl = await manager.getReferences(
      userDoc.uri,
      { line: 7, character: 5 },
      false,
      { version: 1, text: userDoc.text }
    );
    expect(outerNoDecl.map((l) => l.range.start.line)).toEqual([11]);

    // 2. Instance variable `@status` spans `user.rb` AND reopened `user_extra.rb`, never leaking to proj2
    const ivarRefs = await manager.getReferences(
      userDoc.uri,
      { line: 2, character: 5 },
      true,
      { version: 1, text: userDoc.text }
    );
    expect(ivarRefs).toHaveLength(3);
    expect(ivarRefs.some((l) => l.uri === userExtraUri)).toBe(true);
    expect(ivarRefs.every((l) => !l.uri.includes("proj2"))).toBe(true);

    // 3. Project-wide `User#activate` finds `u.activate` + `&:activate`, filters out `inv.activate` (receiverHint = Invoice), and stays inside proj1
    const activateWithDecl = await manager.getReferences(
      userDoc.uri,
      { line: 1, character: 8 },
      true,
      { version: 1, text: userDoc.text }
    );
    const activateLines = activateWithDecl.map(
      (l) => `${path.basename(l.uri)}:${l.range.start.line}`
    );
    expect(activateLines).toContain("user.rb:1"); // declaration
    expect(activateLines).toContain("users_controller.rb:5"); // u.activate
    expect(activateLines).toContain("users_controller.rb:8"); // &:activate
    expect(activateLines).not.toContain("users_controller.rb:7"); // inv.activate filtered out!
    expect(activateWithDecl.every((l) => !l.uri.includes("proj2"))).toBe(true);

    // `includeDeclaration: false` excludes `def activate`
    const activateNoDecl = await manager.getReferences(
      userDoc.uri,
      { line: 1, character: 8 },
      false,
      { version: 1, text: userDoc.text }
    );
    expect(activateNoDecl.some((l) => l.uri === userDoc.uri && l.range.start.line === 1)).toBe(false);

    // 4. Callback + call references for private `load_user`
    const cbRefs = await manager.getReferences(
      ctrlDoc.uri,
      { line: 14, character: 7 },
      true,
      { version: 1, text: ctrlDoc.text }
    );
    expect(cbRefs.map((l) => l.range.start.line)).toEqual([1, 9, 14]);

    // 5. Constant `User` references across proj1 only
    const userConstRefs = await manager.getReferences(
      userDoc.uri,
      { line: 0, character: 7 },
      true,
      { version: 1, text: userDoc.text }
    );
    expect(userConstRefs.length).toBeGreaterThanOrEqual(4);
    expect(userConstRefs.every((l) => !l.uri.includes("proj2"))).toBe(true);

    // 6. Respects `navigationEnabled: false`
    manager.updateSettings({ navigationEnabled: false });
    expect(
      await manager.getReferences(
        userDoc.uri,
        { line: 1, character: 8 },
        true,
        { version: 1, text: userDoc.text }
      )
    ).toEqual([]);
    manager.dispose();
  });
});

describe("v0.3.3 Section 3: Safe Rename Symbol (prepareRename & rename)", () => {
  it("allows local vars/params, ivars, private methods, and unambiguous constants; rejects keywords, operators, initialize, ambiguous dynamic public methods, and invalid newNames", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/services/order_sync.rb": [
        "class OrderSync",
        "  DEFAULT_LIMIT = 25",
        "",
        "  def initialize(order_id)",
        "    @order_id = order_id",
        "  end",
        "",
        "  def call(amount)",
        "    total = amount + DEFAULT_LIMIT",
        "    compute_fee(total)",
        "  end",
        "",
        "  private",
        "",
        "  def compute_fee(value)",
        "    value + @order_id",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/controllers/orders_controller.rb": [
        "class OrdersController",
        "  def create",
        "    svc = OrderSync.new(1)",
        "    svc.call(OrderSync::DEFAULT_LIMIT)",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const syncAbs = path.join(repo, "app/services/order_sync.rb");
    const ctrlAbs = path.join(repo, "app/controllers/orders_controller.rb");
    const syncUri = pathToFileURL(syncAbs).href;
    const ctrlUri = pathToFileURL(ctrlAbs).href;
    const syncText = readFileSync(syncAbs, "utf8");

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(repo).href]);

    // 1. Local variable `total` -> accepted & renamed cleanly
    const prepLocal = await manager.prepareRename(
      syncUri,
      { line: 8, character: 5 },
      { version: 1, text: syncText }
    );
    expect(prepLocal?.placeholder).toBe("total");

    const localEdit = await manager.rename(
      syncUri,
      { line: 8, character: 5 },
      "grand_total",
      { version: 1, text: syncText }
    );
    expect(localEdit?.changes?.[syncUri]).toHaveLength(2);
    expect(localEdit?.changes?.[syncUri]!.every((e) => e.newText === "grand_total")).toBe(true);

    // Invalid newName (keyword or uppercase) rejected cleanly
    expect(
      await manager.rename(
        syncUri,
        { line: 8, character: 5 },
        "class",
        { version: 1, text: syncText }
      )
    ).toBeNull();
    expect(
      await manager.rename(
        syncUri,
        { line: 8, character: 5 },
        "BadConst",
        { version: 1, text: syncText }
      )
    ).toBeNull();

    // 2. Instance variable `@order_id` -> auto-prefixes `@` when bare name given
    const prepIvar = await manager.prepareRename(
      syncUri,
      { line: 4, character: 6 },
      { version: 1, text: syncText }
    );
    expect(prepIvar?.placeholder).toBe("@order_id");

    const ivarEdit = await manager.rename(
      syncUri,
      { line: 4, character: 6 },
      "invoice_id",
      { version: 1, text: syncText }
    );
    expect(ivarEdit?.changes?.[syncUri]).toHaveLength(2);
    expect(ivarEdit?.changes?.[syncUri]!.every((e) => e.newText === "@invoice_id")).toBe(true);

    // 3. Private method `compute_fee` -> accepted & renames both def and call
    const prepPriv = await manager.prepareRename(
      syncUri,
      { line: 14, character: 8 },
      { version: 1, text: syncText }
    );
    expect(prepPriv?.placeholder).toBe("compute_fee");
    const privEdit = await manager.rename(
      syncUri,
      { line: 14, character: 8 },
      "calculate_fee",
      { version: 1, text: syncText }
    );
    expect(privEdit?.changes?.[syncUri]).toHaveLength(2);

    // 4. Unambiguous project-local constant `DEFAULT_LIMIT` -> renames across both files
    const prepConst = await manager.prepareRename(
      syncUri,
      { line: 1, character: 4 },
      { version: 1, text: syncText }
    );
    expect(prepConst?.placeholder).toBe("DEFAULT_LIMIT");
    const constEdit = await manager.rename(
      syncUri,
      { line: 1, character: 4 },
      "MAX_LIMIT",
      { version: 1, text: syncText }
    );
    expect(constEdit?.changes?.[syncUri]).toHaveLength(2);
    expect(constEdit?.changes?.[ctrlUri]).toHaveLength(1);

    // 5. Rejections: `initialize`, public method `call`, operator `+`, keyword `def`
    expect(
      await manager.prepareRename(
        syncUri,
        { line: 3, character: 8 },
        { version: 1, text: syncText }
      )
    ).toBeNull();
    expect(
      await manager.prepareRename(
        syncUri,
        { line: 7, character: 7 },
        { version: 1, text: syncText }
      )
    ).toBeNull();
    expect(
      await manager.prepareRename(
        syncUri,
        { line: 8, character: 19 }, // `+`
        { version: 1, text: syncText }
      )
    ).toBeNull();
    expect(
      await manager.prepareRename(
        syncUri,
        { line: 7, character: 3 }, // `def`
        { version: 1, text: syncText }
      )
    ).toBeNull();

    manager.dispose();
  });
});

describe("v0.3.3 Section 4: Rails db/schema.rb Column Awareness & schemaVersion 2 Cache", () => {
  it("parses db/schema.rb, resolves model columns & self.table_name overrides for Go-to-Definition and Hover, and persists schemaTables in schemaVersion 2 snapshot", async () => {
    const storageDir = createTempTree({});
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "db/schema.rb": [
        "ActiveRecord::Schema[7.1].define(version: 2026_01_01_000000) do",
        '  create_table "users", force: :cascade do |t|',
        '    t.string "email", null: false',
        '    t.boolean "active", default: false',
        "    t.timestamps null: false",
        "  end",
        "",
        '  create_table "legacy_accounts", force: :cascade do |t|',
        '    t.string "billing_code", null: false',
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/user.rb": [
        "class User < ApplicationRecord",
        "  def domain",
        "    email.split('@').last",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/account.rb": [
        "class Account < ApplicationRecord",
        '  self.table_name = "legacy_accounts"',
        "end",
        "",
      ].join("\n"),
      "app/services/mailer.rb": [
        "class Mailer",
        "  def deliver",
        "    user = User.find(1)",
        "    user.email",
        "    user.created_at",
        "    acc = Account.find(1)",
        "    acc.billing_code",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const schemaAbs = path.join(repo, "db/schema.rb");
    const schemaUri = pathToFileURL(schemaAbs).href;
    const mailerAbs = path.join(repo, "app/services/mailer.rb");
    const mailerUri = pathToFileURL(mailerAbs).href;
    const mailerText = readFileSync(mailerAbs, "utf8");
    const userAbs = path.join(repo, "app/models/user.rb");
    const userUri = pathToFileURL(userAbs).href;
    const userText = readFileSync(userAbs, "utf8");

    const mgr1 = new WorkspaceManager(undefined, {
      symbolIndexOptions: { storagePath: storageDir, diskFlushDebounceMs: 10 },
    });
    mgr1.setWorkspaceFolders([pathToFileURL(repo).href]);

    // 1. `user.email` -> jumps to `db/schema.rb` line 2 (`t.string "email", null: false`)
    const emailDef = await mgr1.getDefinition(
      mailerUri,
      { line: 3, character: 10 },
      { version: 1, text: mailerText }
    );
    expect(emailDef).toHaveLength(1);
    expect(emailDef![0]!.targetUri).toBe(schemaUri);
    expect(emailDef![0]!.targetRange.start.line).toBe(2);

    // Hover renders exact column type & constraints
    const emailHover = await mgr1.getHover(
      mailerUri,
      { line: 3, character: 10 },
      { version: 1, text: mailerText }
    );
    const md = (emailHover!.contents as { value: string }).value;
    expect(md).toContain("```ruby\nUser#email # => string (null: false)\n```");
    expect(md).toContain("_Database Column_ on `users`");
    expect(md).toContain(
      `Defined in [db/schema.rb:3](${schemaUri}#L3) · \`F12\` Definition · \`Shift+F12\` References · *PrismCop*`
    );

    // 2. `user.created_at` -> resolves `t.timestamps` on line 4
    const tsDef = await mgr1.getDefinition(
      mailerUri,
      { line: 4, character: 11 },
      { version: 1, text: mailerText }
    );
    expect(tsDef).toHaveLength(1);
    expect(tsDef![0]!.targetUri).toBe(schemaUri);
    expect(tsDef![0]!.targetRange.start.line).toBe(4);

    // 3. Bare `email` inside `class User` resolves to `db/schema.rb` line 2
    const selfEmailDef = await mgr1.getDefinition(
      userUri,
      { line: 2, character: 5 },
      { version: 1, text: userText }
    );
    expect(selfEmailDef).toHaveLength(1);
    expect(selfEmailDef![0]!.targetUri).toBe(schemaUri);
    expect(selfEmailDef![0]!.targetRange.start.line).toBe(2);

    // 4. `self.table_name = "legacy_accounts"` -> `acc.billing_code` resolves to line 8
    const legacyDef = await mgr1.getDefinition(
      mailerUri,
      { line: 6, character: 10 },
      { version: 1, text: mailerText }
    );
    expect(legacyDef).toHaveLength(1);
    expect(legacyDef![0]!.targetUri).toBe(schemaUri);
    expect(legacyDef![0]!.targetRange.start.line).toBe(8);

    // 5. Rename is cleanly rejected on schema column `user.email`
    expect(
      await mgr1.prepareRename(
        mailerUri,
        { line: 3, character: 10 },
        { version: 1, text: mailerText }
      )
    ).toBeNull();

    // 6. `db/schema.rb` remains excluded from linting diagnostics
    const schemaDiags = await mgr1.validateDocument(
      schemaUri,
      readFileSync(schemaAbs, "utf8"),
      1
    );
    expect(schemaDiags).toEqual([]);

    // 7. Persisted disk cache uses `schemaVersion: 2`, `prismcopVersion: "0.3.3"`, and hydrates `schemaTables`
    await mgr1.getSymbolIndexManager().waitForReconciliation(repo);
    await mgr1.getSymbolIndexManager().flushDiskCache(repo);
    const snapPath = getIndexSnapshotPath(storageDir, repo);
    expect(existsSync(snapPath)).toBe(true);
    const rawSnap = JSON.parse(readFileSync(snapPath, "utf8")) as {
      schemaVersion: number;
      prismcopVersion: string;
      schemaTables?: { tables: Array<{ tableName: string }> };
    };
    expect(rawSnap.schemaVersion).toBe(INDEX_CACHE_SCHEMA_VERSION);
    expect(rawSnap.schemaVersion).toBe(3);
    expect(rawSnap.prismcopVersion).toBe(INDEX_CACHE_PRISMCOP_VERSION);
    expect(rawSnap.schemaTables?.tables.map((t) => t.tableName).sort()).toEqual([
      "legacy_accounts",
      "users",
    ]);
    mgr1.dispose();

    // Warm boot hydrates `schemaTables` cleanly
    const hydrated = await loadProjectSnapshot(storageDir, repo);
    expect(hydrated?.schemaTables?.tables).toHaveLength(2);
  });
});

describe("v0.3.3 Section 5: Rails Controller -> View & Partial Navigation", () => {
  it("resolves controller actions, namespaced controllers, and literal render / partial calls to existing app/views/** files and returns null when missing", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/views/orders/show.html.erb": "<h1>Order</h1>\n",
      "app/views/orders/_item.html.erb": "<li>Item</li>\n",
      "app/views/admin/orders/index.turbo_stream.erb": "<turbo-stream />\n",
      "app/views/shared/_header.html.erb": "<header />\n",
      "app/controllers/orders_controller.rb": [
        "class OrdersController < ApplicationController",
        "  def show",
        '    render partial: "shared/header"',
        '    render "item"',
        '    render "nonexistent_view"',
        "  end",
        "",
        "  def missing_action",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/controllers/admin/orders_controller.rb": [
        "module Admin",
        "  class OrdersController < ApplicationController",
        "    def index",
        '      render "orders/show"',
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const mgr = new WorkspaceManager();
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    const ordersCtrlAbs = path.join(repo, "app/controllers/orders_controller.rb");
    const ordersCtrlUri = pathToFileURL(ordersCtrlAbs).href;
    const ordersCtrlText = readFileSync(ordersCtrlAbs, "utf8");

    const adminCtrlAbs = path.join(repo, "app/controllers/admin/orders_controller.rb");
    const adminCtrlUri = pathToFileURL(adminCtrlAbs).href;
    const adminCtrlText = readFileSync(adminCtrlAbs, "utf8");

    // 1. `def show` -> `app/views/orders/show.html.erb`
    const showDef = await mgr.getDefinition(
      ordersCtrlUri,
      { line: 1, character: 7 },
      { version: 1, text: ordersCtrlText }
    );
    expect(showDef).toHaveLength(1);
    expect(showDef![0]!.targetUri).toBe(
      pathToFileURL(path.join(repo, "app/views/orders/show.html.erb")).href
    );
    expect(showDef![0]!.targetRange.start.line).toBe(0);

    // Hover shows clickable view link
    const showHover = await mgr.getHover(
      ordersCtrlUri,
      { line: 1, character: 7 },
      { version: 1, text: ordersCtrlText }
    );
    const showHoverMd = (showHover!.contents as { value: string }).value;
    expect(showHoverMd).toContain("[app/views/orders/show.html.erb:1]");
    expect(showHoverMd).toContain("*PrismCop*");

    // 2. `render partial: "shared/header"` -> `app/views/shared/_header.html.erb`
    const partialDef = await mgr.getDefinition(
      ordersCtrlUri,
      { line: 2, character: 23 },
      { version: 1, text: ordersCtrlText }
    );
    expect(partialDef).toHaveLength(1);
    expect(partialDef![0]!.targetUri).toContain("app/views/shared/_header.html.erb");

    // 3. `render "item"` falls back to `_item.html.erb`
    const itemPartialDef = await mgr.getDefinition(
      ordersCtrlUri,
      { line: 3, character: 13 },
      { version: 1, text: ordersCtrlText }
    );
    expect(itemPartialDef).toHaveLength(1);
    expect(itemPartialDef![0]!.targetUri).toContain("app/views/orders/_item.html.erb");

    // 4. Non-existent view returns null
    const missingRender = await mgr.getDefinition(
      ordersCtrlUri,
      { line: 4, character: 14 },
      { version: 1, text: ordersCtrlText }
    );
    expect(missingRender).toBeNull();

    // 5. Namespaced controller `admin/orders_controller.rb` `def index` -> `app/views/admin/orders/index.turbo_stream.erb`
    const adminIndexDef = await mgr.getDefinition(
      adminCtrlUri,
      { line: 2, character: 9 },
      { version: 1, text: adminCtrlText }
    );
    expect(adminIndexDef).toHaveLength(1);
    expect(adminIndexDef![0]!.targetUri).toContain(
      "app/views/admin/orders/index.turbo_stream.erb"
    );

    // 6. Cross-dir literal `render "orders/show"` inside namespaced controller
    const crossDirRender = await mgr.getDefinition(
      adminCtrlUri,
      { line: 3, character: 16 },
      { version: 1, text: adminCtrlText }
    );
    expect(crossDirRender).toHaveLength(1);
    expect(crossDirRender![0]!.targetUri).toContain("app/views/orders/show.html.erb");

    mgr.dispose();
  });
});

describe("v0.3.3 Section 6: Three New Mentorship Cops (62 Total Cops)", () => {
  it("registers 64 AST/layout rules (+ Lint/Syntax = 65 total cops)", () => {
    expect(ALL_RULES).toHaveLength(72);
  });

  it("Rails/FindBy flags .where(...).first/.take with safe auto-fix and skips .order(...) chains", async () => {
    const engine = new LintEngine(ALL_RULES);
    const config = makeConfig(7.1);

    const code = [
      "# frozen_string_literal: true",
      "User.where(email: email).first",
      'Order.where("status = ?", "open").take',
      "User.order(:created_at).where(active: true).first",
      "User.where(active: true).first(5)",
      "",
    ].join("\n");

    const res = await engine.lint(code, "/repo/app/services/finder.rb", config, "/repo");
    const hits = res.offenses.filter((o) => o.code === "Rails/FindBy");
    expect(hits).toHaveLength(2);
    expect(hits.every((o) => o.fix?.safe === true)).toBe(true);

    const fixed = applyFixes(
      code,
      hits.map((o) => o.fix!)
    );
    expect(fixed).toContain("User.find_by(email: email)");
    expect(fixed).toContain('Order.find_by("status = ?", "open")');
    // Ordered chain and `.first(5)` remain untouched
    expect(fixed).toContain("User.order(:created_at).where(active: true).first");
    expect(fixed).toContain("User.where(active: true).first(5)");
  });

  it("Rails/NegateInclude flags !x.include?(y) on Rails projects with safe auto-fix and skips plain Ruby & safe-navigation &.", async () => {
    const engine = new LintEngine(ALL_RULES);
    const railsConfig = makeConfig(7.1);

    const code = [
      "# frozen_string_literal: true",
      "return if !roles.include?(user.role)",
      "return if !roles&.include?(user.role)",
      "",
    ].join("\n");

    const railsRes = await engine.lint(
      code,
      "/repo/app/models/user.rb",
      railsConfig,
      "/repo"
    );
    const railsHits = railsRes.offenses.filter((o) => o.code === "Rails/NegateInclude");
    expect(railsHits).toHaveLength(1);
    expect(railsHits[0]!.fix?.safe).toBe(true);
    expect(applyFixes(code, [railsHits[0]!.fix!])).toContain(
      "return if roles.exclude?(user.role)"
    );

    // Non-Rails plain Ruby file outside `app/` with no TargetRailsVersion -> skipped
    const plainConfig = makeConfig(null);
    const plainRes = await engine.lint(
      code,
      "/repo/lib/plain_helper.rb",
      plainConfig,
      "/repo"
    );
    expect(
      plainRes.offenses.filter((o) => o.code === "Rails/NegateInclude")
    ).toHaveLength(0);
  });

  it("Lint/ShadowingOuterLocalVariable flags shadowed block parameters and skips _ / _-prefixed parameters", async () => {
    const engine = new LintEngine(ALL_RULES);
    const config = makeConfig(null);

    const code = [
      "# frozen_string_literal: true",
      "def notify_team(user)",
      "  count = 0",
      "  members.each do |user, _count, _|",
      "    deliver(user)",
      "  end",
      "  other.each do |member|",
      "    deliver(member)",
      "  end",
      "  count",
      "end",
      "",
    ].join("\n");

    const res = await engine.lint(code, "/repo/lib/notifier.rb", config, "/repo");
    const hits = res.offenses.filter(
      (o) => o.code === "Lint/ShadowingOuterLocalVariable"
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]!.message).toContain("`user`");
    expect(hits[0]!.fix).toBeUndefined();
  });
});

describe("v0.3.3 Adversarial Code Review Regressions (H1-H4, M1-M5, L1-L2)", () => {
  it("H1: resolves RequiredKeywordParameterNode & OptionalKeywordParameterNode in references and rejects rename from both param declarations and body usages", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/services/billing.rb": [
        "class Billing",
        '  def charge(amount:, currency: "USD")',
        "    puts amount",
        "    puts currency",
        "    items.each do |amount|",
        "      log(amount)",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const abs = path.join(repo, "app/services/billing.rb");
    const uri = pathToFileURL(abs).href;
    const text = readFileSync(abs, "utf8");
    const mgr = new WorkspaceManager();
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    // 1. Find References from RequiredKeywordParameterNode (`amount:` line 1, col 14)
    const reqRefsFromDecl = await mgr.getReferences(
      uri,
      { line: 1, character: 14 },
      true,
      { version: 1, text }
    );
    expect(reqRefsFromDecl.map((l) => l.range.start.line)).toEqual([1, 2]);

    // Find References from body usage (`amount` line 2, col 10) includes `amount:` declaration
    const reqRefsFromBody = await mgr.getReferences(
      uri,
      { line: 2, character: 10 },
      true,
      { version: 1, text }
    );
    expect(reqRefsFromBody.map((l) => l.range.start.line)).toEqual([1, 2]);

    // 2. Find References from OptionalKeywordParameterNode (`currency:` line 1, col 23) & body (line 3, col 10)
    const optRefsFromDecl = await mgr.getReferences(
      uri,
      { line: 1, character: 23 },
      true,
      { version: 1, text }
    );
    expect(optRefsFromDecl.map((l) => l.range.start.line)).toEqual([1, 3]);

    // 3. prepareRename rejects BOTH required and optional keyword params from BOTH declaration and body usages
    expect(
      await mgr.prepareRename(uri, { line: 1, character: 14 }, { version: 1, text })
    ).toBeNull();
    expect(
      await mgr.prepareRename(uri, { line: 2, character: 10 }, { version: 1, text })
    ).toBeNull();
    expect(
      await mgr.prepareRename(uri, { line: 1, character: 23 }, { version: 1, text })
    ).toBeNull();
    expect(
      await mgr.prepareRename(uri, { line: 3, character: 10 }, { version: 1, text })
    ).toBeNull();

    // 4. Shadowed non-keyword block param `|amount|` (line 4, col 20) & usage (line 5, col 11) STILL allows local rename
    const shadowedPrep = await mgr.prepareRename(
      uri,
      { line: 5, character: 11 },
      { version: 1, text }
    );
    expect(shadowedPrep?.placeholder).toBe("amount");
    const shadowedRename = await mgr.rename(
      uri,
      { line: 5, character: 11 },
      "item_amount",
      { version: 1, text }
    );
    expect(shadowedRename?.changes?.[uri]?.map((e) => e.range.start.line)).toEqual([
      5, 4,
    ]);

    mgr.dispose();
  });

  it("H2: renameSymbol does not truncate cross-file edits at 200 occurrences while getReferences remains capped at 200", async () => {
    const usageLines = Array.from(
      { length: 75 },
      (_, i) => `    BigRenameConst.call(${i})`
    );
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/services/big_rename_const.rb": [
        "class BigRenameConst",
        "  def self.call(n)",
        "    n",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/services/caller_a.rb": ["class CallerA", "  def run", ...usageLines, "  end", "end", ""].join("\n"),
      "app/services/caller_b.rb": ["class CallerB", "  def run", ...usageLines, "  end", "end", ""].join("\n"),
      "app/services/caller_c.rb": ["class CallerC", "  def run", ...usageLines, "  end", "end", ""].join("\n"),
    });

    const defAbs = path.join(repo, "app/services/big_rename_const.rb");
    const defUri = pathToFileURL(defAbs).href;
    const defText = readFileSync(defAbs, "utf8");

    const mgr = new WorkspaceManager();
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    // getReferences stays capped at 200
    const refs = await mgr.getReferences(
      defUri,
      { line: 0, character: 8 },
      true,
      { version: 1, text: defText }
    );
    expect(refs).toHaveLength(200);

    // renameSymbol renames ALL 1 + (75 * 3) = 226 occurrences across all 4 files!
    const edit = await mgr.rename(
      defUri,
      { line: 0, character: 8 },
      "RenamedBigConst",
      { version: 1, text: defText }
    );
    expect(edit?.changes).toBeDefined();
    const totalEdits = Object.values(edit!.changes!).reduce(
      (sum, arr) => sum + arr.length,
      0
    );
    expect(totalEdits).toBe(226);

    mgr.dispose();
  });

  it("H3: refreshes schemaTables when open db/schema.rb is saved or updated/deleted by watcher, resolves STI subclass columns, and discards corrupt schemaVersion 2 snapshots", async () => {
    const storageDir = createTempTree({});
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "db/schema.rb": [
        "ActiveRecord::Schema[7.1].define(version: 1) do",
        '  create_table "users" do |t|',
        '    t.string "email", null: false',
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/user.rb": [
        "class User < ApplicationRecord",
        "end",
        "",
      ].join("\n"),
      "app/models/admin_user.rb": [
        "class AdminUser < User",
        "  def contact",
        "    email",
        "    phone",
        "    external_id",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const schemaAbs = path.join(repo, "db/schema.rb");
    const schemaUri = pathToFileURL(schemaAbs).href;
    const adminAbs = path.join(repo, "app/models/admin_user.rb");
    const adminUri = pathToFileURL(adminAbs).href;
    const adminText = readFileSync(adminAbs, "utf8");

    const mgr = new WorkspaceManager(undefined, {
      symbolIndexOptions: {
        storagePath: storageDir,
        watcherCoalesceMs: 10,
        diskFlushDebounceMs: 10,
      },
    });
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    // 1. STI subclass `AdminUser < User` resolves inherited `users.email`
    const emailDef = await mgr.getDefinition(
      adminUri,
      { line: 2, character: 5 },
      { version: 1, text: adminText }
    );
    expect(emailDef).toHaveLength(1);
    expect(emailDef![0]!.targetUri).toBe(schemaUri);
    expect(emailDef![0]!.targetRange.start.line).toBe(2);

    // `phone` does not exist yet
    expect(
      await mgr.getDefinition(
        adminUri,
        { line: 3, character: 5 },
        { version: 1, text: adminText }
      )
    ).toBeNull();

    // 2. Simulate user having `db/schema.rb` open and saving a new column `phone`
    mgr.getSymbolIndexManager().markFileOpen(schemaAbs);
    const updatedSchema1 = [
      "ActiveRecord::Schema[7.1].define(version: 2) do",
      '  create_table "users" do |t|',
      '    t.string "email", null: false',
      '    t.string "phone"',
      "  end",
      "end",
      "",
    ].join("\n");
    writeFileSync(schemaAbs, updatedSchema1, "utf8");
    await mgr.indexSavedDocument(schemaUri, { version: 2, text: updatedSchema1 });

    const phoneDef = await mgr.getDefinition(
      adminUri,
      { line: 3, character: 5 },
      { version: 1, text: adminText }
    );
    expect(phoneDef).toHaveLength(1);
    expect(phoneDef![0]!.targetRange.start.line).toBe(3);

    // 3. Simulate `rails db:migrate` updating `db/schema.rb` while tab stays open (watcher event)
    const updatedSchema2 = [
      "ActiveRecord::Schema[7.1].define(version: 3) do",
      '  create_table "users" do |t|',
      '    t.string "email", null: false',
      '    t.string "phone"',
      '    t.string "external_id"',
      "  end",
      "end",
      "",
    ].join("\n");
    writeFileSync(schemaAbs, updatedSchema2, "utf8");
    mgr.queueWatchedRubyFileChange(schemaUri, FileChangeType.Changed, true);
    await mgr.getSymbolIndexManager().flushWatchedChanges(repo);

    const extDef = await mgr.getDefinition(
      adminUri,
      { line: 4, character: 6 },
      { version: 1, text: adminText }
    );
    expect(extDef).toHaveLength(1);
    expect(extDef![0]!.targetRange.start.line).toBe(4);

    // 4. Deleting `db/schema.rb` while open clears schemaTables
    unlinkSync(schemaAbs);
    mgr.queueWatchedRubyFileChange(schemaUri, FileChangeType.Deleted, true);
    await mgr.getSymbolIndexManager().flushWatchedChanges(repo);

    expect(
      await mgr.getDefinition(
        adminUri,
        { line: 2, character: 5 },
        { version: 1, text: adminText }
      )
    ).toBeNull();

    mgr.dispose();

    // 5. Corrupt schemaVersion 2 snapshot (`bad ref.kind` and `bad schemaTables`) discarded cleanly
    const snapPath = getIndexSnapshotPath(storageDir, repo);
    mkdirSync(path.dirname(snapPath), { recursive: true });
    writeFileSync(
      snapPath,
      JSON.stringify({
        schemaVersion: INDEX_CACHE_SCHEMA_VERSION,
        prismcopVersion: INDEX_CACHE_PRISMCOP_VERSION,
        projectRoot: repo,
        files: {
          "app/models/user.rb": {
            mtimeMs: 1,
            size: 10,
            symbols: [],
            classes: [],
            refs: [{ name: "foo", kind: "invalid_kind", line: 0, character: 0, length: 3 }],
          },
        },
      }),
      "utf8"
    );
    expect(await loadProjectSnapshot(storageDir, repo)).toBeNull();
    expect(existsSync(snapPath)).toBe(false);

    writeFileSync(
      snapPath,
      JSON.stringify({
        schemaVersion: INDEX_CACHE_SCHEMA_VERSION,
        prismcopVersion: INDEX_CACHE_PRISMCOP_VERSION,
        projectRoot: repo,
        files: {},
        schemaTables: {
          mtimeMs: 1,
          size: 10,
          tables: [{ tableName: "users", line: -1, character: 0, length: 5, columns: [] }],
        },
      }),
      "utf8"
    );
    expect(await loadProjectSnapshot(storageDir, repo)).toBeNull();
    expect(existsSync(snapPath)).toBe(false);
  });

  it("H4 & L2: isolates block-local variables across sibling blocks, handles shadowed block param defaults (`|x = x|`), and treats LocalVariableTargetNode as declaration", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/services/scoper.rb": [
        "class Scoper",
        "  def process(a, b)",
        "    a.each do |item|",
        "      tmp = item * 2",
        "      [1].each { |n| log(tmp + n) }",
        "    end",
        "    b.each do |item|",
        "      tmp = item + 1",
        "      save(tmp)",
        "    end",
        "  end",
        "",
        "  def default_shadow",
        "    x = 1",
        "    fn { |x = x| x + 1 }",
        "    x",
        "  end",
        "",
        "  def multi_assign",
        "    first_v, second_v = [1, 2]",
        "    first_v + second_v",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const abs = path.join(repo, "app/services/scoper.rb");
    const uri = pathToFileURL(abs).href;
    const text = readFileSync(abs, "utf8");
    const mgr = new WorkspaceManager();
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    // 1. Sibling block 1 `tmp` (lines 3 & 4) does NOT bleed into sibling block 2 (lines 7 & 8)
    const block1Refs = await mgr.getReferences(
      uri,
      { line: 3, character: 7 },
      true,
      { version: 1, text }
    );
    expect(block1Refs.map((l) => l.range.start.line)).toEqual([3, 4]);

    const block2Refs = await mgr.getReferences(
      uri,
      { line: 7, character: 7 },
      true,
      { version: 1, text }
    );
    expect(block2Refs.map((l) => l.range.start.line)).toEqual([7, 8]);

    // Rename `tmp` inside block 1 ONLY renames lines 3 & 4
    const block1Rename = await mgr.rename(
      uri,
      { line: 3, character: 7 },
      "doubled",
      { version: 1, text }
    );
    expect(block1Rename?.changes?.[uri]?.map((e) => e.range.start.line)).toEqual([
      4, 3,
    ]);

    // 2. Outer `x` in `default_shadow` includes `x = 1` (line 13), default value `= x` (line 14, col 14), and final `x` (line 15)
    const outerXRefs = await mgr.getReferences(
      uri,
      { line: 13, character: 4 },
      true,
      { version: 1, text }
    );
    expect(outerXRefs.map((l) => `${l.range.start.line}:${l.range.start.character}`)).toEqual([
      "13:4",
      "14:14",
      "15:4",
    ]);

    // Inner `x` in `|x = x| x + 1` includes param `x` (14:10) and body `x` (14:17), NOT default `= x` (14:14)
    const innerXRefs = await mgr.getReferences(
      uri,
      { line: 14, character: 17 },
      true,
      { version: 1, text }
    );
    expect(innerXRefs.map((l) => `${l.range.start.line}:${l.range.start.character}`)).toEqual([
      "14:10",
      "14:17",
    ]);

    // 3. `includeDeclaration: false` on `LocalVariableTargetNode` (`first_v, second_v = [1, 2]`) omits line 19
    const multiNoDecl = await mgr.getReferences(
      uri,
      { line: 19, character: 5 },
      false,
      { version: 1, text }
    );
    expect(multiNoDecl.map((l) => l.range.start.line)).toEqual([20]);

    mgr.dispose();
  });

  it("M1, M2 & M5: preserves Find References on controller actions with views, blocks view path traversal/symlinks/dirs, resolves dotted template prefixes, and keeps excluded files out of RAM index", async () => {
    const outsideDir = createTempTree({
      "secret.html.erb": "<h1>Outside</h1>\n",
    });
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "db/schema.rb": [
        "ActiveRecord::Schema[7.1].define(version: 1) do",
        '  create_table "orders" do |t|',
        '    t.string "code"',
        "  end",
        "end",
        "",
      ].join("\n"),
      "vendor/bundle/third_party.rb": [
        "class VendorOnlyClass",
        "  def vendor_secret_call",
        "    VendorOnlyClass.new",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/views/orders/show.html.erb": "<h1>Show</h1>\n",
      "app/controllers/orders_controller.rb": [
        "class OrdersController < ApplicationController",
        "  before_action :authorize, only: :show",
        "",
        "  def show",
        '    render "orders/show.html"',
        '    render "../../secret"',
        '    render "escape_link"',
        '    render "dir_entry"',
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    // Create a symlink inside app/views/orders pointing outside projectRoot, plus a directory named `dir_entry.html.erb`
    symlinkSync(
      path.join(outsideDir, "secret.html.erb"),
      path.join(repo, "app/views/orders/escape_link.html.erb")
    );
    mkdirSync(path.join(repo, "app/views/orders/dir_entry.html.erb"), {
      recursive: true,
    });

    const ctrlAbs = path.join(repo, "app/controllers/orders_controller.rb");
    const ctrlUri = pathToFileURL(ctrlAbs).href;
    const ctrlText = readFileSync(ctrlAbs, "utf8");
    const vendorAbs = path.join(repo, "vendor/bundle/third_party.rb");
    const vendorUri = pathToFileURL(vendorAbs).href;
    const vendorText = readFileSync(vendorAbs, "utf8");

    const mgr = new WorkspaceManager();
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    // M1: Go-to-Definition on `def show` still jumps to the view...
    const showDef = await mgr.getDefinition(
      ctrlUri,
      { line: 3, character: 7 },
      { version: 1, text: ctrlText }
    );
    expect(showDef).toHaveLength(1);
    expect(showDef![0]!.targetUri).toContain("app/views/orders/show.html.erb");

    // ...while Find All References on `def show` returns the Ruby method declaration (NOT `[]`!)
    const showRefs = await mgr.getReferences(
      ctrlUri,
      { line: 3, character: 7 },
      true,
      { version: 1, text: ctrlText }
    );
    expect(showRefs).toHaveLength(1);
    expect(showRefs[0]!.uri).toBe(ctrlUri);
    expect(showRefs[0]!.range.start.line).toBe(3);

    // M2: Dotted template prefix `render "orders/show.html"` resolves `show.html.erb`
    const dottedDef = await mgr.getDefinition(
      ctrlUri,
      { line: 4, character: 16 },
      { version: 1, text: ctrlText }
    );
    expect(dottedDef).toHaveLength(1);
    expect(dottedDef![0]!.targetUri).toContain("app/views/orders/show.html.erb");

    // M2: Path traversal, external symlink, and directory entry all return null
    expect(
      await mgr.getDefinition(
        ctrlUri,
        { line: 5, character: 15 },
        { version: 1, text: ctrlText }
      )
    ).toBeNull();
    expect(
      await mgr.getDefinition(
        ctrlUri,
        { line: 6, character: 15 },
        { version: 1, text: ctrlText }
      )
    ).toBeNull();
    expect(
      await mgr.getDefinition(
        ctrlUri,
        { line: 7, character: 15 },
        { version: 1, text: ctrlText }
      )
    ).toBeNull();

    // M5: Hovering/defining inside excluded `vendor/bundle/third_party.rb` does NOT pollute RAM `refsByName`/`byName`
    await mgr.getHover(vendorUri, { line: 2, character: 6 }, { version: 1, text: vendorText });
    const projectIndex = mgr.getSymbolIndexManager().getProjectIndex(repo);
    expect(projectIndex.byName.get("VendorOnlyClass")).toBeUndefined();
    expect(projectIndex.refsByName.get("VendorOnlyClass")).toBeUndefined();

    mgr.dispose();
  });

  it("M3, M4 & L1: Rails/FindBy skips .where.order.first & preserves inline comments, Rails/NegateInclude skips !! double negation, and Lint/ShadowingOuterLocalVariable checks block param defaults", async () => {
    const engine = new LintEngine(ALL_RULES);
    const railsConfig = makeConfig(7.1);

    // M3: `.where(...).order(...).first` skipped; multiline comment omits auto-fix
    const findByCode = [
      "# frozen_string_literal: true",
      "User.where(active: true).order(:created_at).first",
      "User.where(email: email) # keep this comment",
      "  .first",
      "",
    ].join("\n");
    const findByRes = await engine.lint(
      findByCode,
      "/repo/app/services/finder.rb",
      railsConfig,
      "/repo"
    );
    const findByHits = findByRes.offenses.filter((o) => o.code === "Rails/FindBy");
    expect(findByHits).toHaveLength(1);
    expect(findByHits[0]!.fix).toBeUndefined();

    // M4: `!!roles.include?(x)` skipped, while `not roles.include?(x)` still flags & fixes
    const negateCode = [
      "# frozen_string_literal: true",
      "flag = !!roles.include?(user.role)",
      "return if not roles.include?(user.role)",
      "",
    ].join("\n");
    const negateRes = await engine.lint(
      negateCode,
      "/repo/app/models/user.rb",
      railsConfig,
      "/repo"
    );
    const negateHits = negateRes.offenses.filter(
      (o) => o.code === "Rails/NegateInclude"
    );
    expect(negateHits).toHaveLength(1);
    expect(applyFixes(negateCode, [negateHits[0]!.fix!])).toContain(
      "return if roles.exclude?(user.role)"
    );
    expect(applyFixes(negateCode, [negateHits[0]!.fix!])).toContain(
      "flag = !!roles.include?(user.role)"
    );

    // L1: nested lambda inside block parameter default + multi-assign / for / rescue
    const shadowCode = [
      "# frozen_string_literal: true",
      "def demo(items)",
      "  x = 1",
      "  a, b = [1, 2]",
      "  items.each { |val = ->(x) { x }| val }",
      "  for item in items",
      "    items.each { |item| item }",
      "  end",
      "  begin",
      "    work(a, b)",
      "  rescue StandardError => err",
      "    items.each { |err| err }",
      "  end",
      "end",
      "",
    ].join("\n");
    const shadowRes = await engine.lint(
      shadowCode,
      "/repo/lib/demo.rb",
      makeConfig(null),
      "/repo"
    );
    const shadowHits = shadowRes.offenses.filter(
      (o) => o.code === "Lint/ShadowingOuterLocalVariable"
    );
    expect(shadowHits.map((o) => o.message)).toEqual([
      expect.stringContaining("`x`"),
      expect.stringContaining("`item`"),
      expect.stringContaining("`err`"),
    ]);
  });
});

describe("v0.3.3 Second Adversarial Code Review Regressions (H1-H3, M1-M4)", () => {
  it("H1: expands RAILS_CALLBACK_DSL_METHODS so validate :a, :b and lifecycle callbacks resolve and rename cleanly", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/models/order.rb": [
        "class Order < ApplicationRecord",
        "  validate :check_credit_limit, :check_stock",
        "  after_update_commit :check_credit_limit",
        "",
        "  private",
        "",
        "  def check_credit_limit",
        "    errors.add(:total, 'limit') if total > 1000",
        "  end",
        "",
        "  def check_stock",
        "    true",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const abs = path.join(repo, "app/models/order.rb");
    const uri = pathToFileURL(abs).href;
    const text = readFileSync(abs, "utf8");
    const mgr = new WorkspaceManager();
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    // Go-to-Definition on 2nd symbol `:check_stock` in `validate :check_credit_limit, :check_stock`
    const stockDef = await mgr.getDefinition(
      uri,
      { line: 1, character: 35 },
      { version: 1, text }
    );
    expect(stockDef).toHaveLength(1);
    expect(stockDef![0]!.targetRange.start.line).toBe(10);

    // F2 Rename on `private def check_credit_limit` renames `validate`, `after_update_commit`, AND `def`
    const renameEdit = await mgr.rename(
      uri,
      { line: 6, character: 8 },
      "verify_credit_limit",
      { version: 1, text }
    );
    expect(renameEdit?.changes?.[uri]?.map((e) => e.range.start.line)).toEqual([
      6, 2, 1,
    ]);
    expect(
      renameEdit?.changes?.[uri]!.every((e) => e.newText === "verify_credit_limit")
    ).toBe(true);

    mgr.dispose();
  });

  it("H2: rejects prepareRename on protected methods while including untyped peer-receiver calls (`other.tier_rank`) in Find All References", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/models/user.rb": [
        "class User",
        "  def same_tier?(other)",
        "    tier_rank == other.tier_rank",
        "  end",
        "",
        "  protected",
        "",
        "  def tier_rank",
        "    @rank",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/unrelated.rb": [
        "class Unrelated",
        "  def check(obj)",
        "    obj.tier_rank",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const userAbs = path.join(repo, "app/models/user.rb");
    const userUri = pathToFileURL(userAbs).href;
    const userText = readFileSync(userAbs, "utf8");
    const mgr = new WorkspaceManager();
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    // prepareRename MUST reject `protected def tier_rank`
    expect(
      await mgr.prepareRename(
        userUri,
        { line: 7, character: 8 },
        { version: 1, text: userText }
      )
    ).toBeNull();

    // Find All References includes `def tier_rank` (line 7), bare `tier_rank` (line 2 col 4), AND `other.tier_rank` (line 2 col 23),
    // while excluding `obj.tier_rank` inside `class Unrelated`!
    const refs = await mgr.getReferences(
      userUri,
      { line: 7, character: 8 },
      true,
      { version: 1, text: userText }
    );
    expect(refs.every((l) => l.uri === userUri)).toBe(true);
    expect(
      refs.map((l) => `${l.range.start.line}:${l.range.start.character}`)
    ).toEqual(["2:4", "2:23", "7:6"]);

    mgr.dispose();
  });

  it("H3: resolves left-to-right block parameter defaults (`|price, tax = price * 0.1|`) in references and rename while preserving `|x = x|` outer shadowing", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/services/pricer.rb": [
        "class Pricer",
        "  def compute(items)",
        "    items.map do |price, tax = price * 0.1|",
        "      price + tax",
        "    end",
        "  end",
        "",
        "  def shadow_default",
        "    x = 1",
        "    fn { |x = x| x + 1 }",
        "    x",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const abs = path.join(repo, "app/services/pricer.rb");
    const uri = pathToFileURL(abs).href;
    const text = readFileSync(abs, "utf8");
    const mgr = new WorkspaceManager();
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    // References & Rename on `price` (from param, default, or body) hits ALL 3 positions: `|price`, `price * 0.1`, `price + tax`
    const priceRefs = await mgr.getReferences(
      uri,
      { line: 2, character: 33 }, // `price` inside `tax = price * 0.1`
      true,
      { version: 1, text }
    );
    expect(
      priceRefs.map((l) => `${l.range.start.line}:${l.range.start.character}`)
    ).toEqual(["2:18", "2:31", "3:6"]);

    const priceRename = await mgr.rename(
      uri,
      { line: 2, character: 19 },
      "amount",
      { version: 1, text }
    );
    expect(
      priceRename?.changes?.[uri]?.map(
        (e) => `${e.range.start.line}:${e.range.start.character}`
      )
    ).toEqual(["3:6", "2:31", "2:18"]);

    // `x = 1; fn { |x = x| x + 1 }; x` still binds default `= x` to outer `x` and body `x` to inner `x`
    const outerXRefs = await mgr.getReferences(
      uri,
      { line: 8, character: 4 },
      true,
      { version: 1, text }
    );
    expect(
      outerXRefs.map((l) => `${l.range.start.line}:${l.range.start.character}`)
    ).toEqual(["8:4", "9:14", "10:4"]);

    const innerXRefs = await mgr.getReferences(
      uri,
      { line: 9, character: 17 },
      true,
      { version: 1, text }
    );
    expect(
      innerXRefs.map((l) => `${l.range.start.line}:${l.range.start.character}`)
    ).toEqual(["9:10", "9:17"]);

    mgr.dispose();
  });

  it("M1: tracks compound constant writes (`STORE ||= load_store`) in Find All References and Safe Rename", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/services/schema_cache.rb": [
        "class SchemaCache",
        "  STORE = nil",
        "",
        "  def fetch",
        "    STORE ||= load_store",
        "    STORE",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const abs = path.join(repo, "app/services/schema_cache.rb");
    const uri = pathToFileURL(abs).href;
    const text = readFileSync(abs, "utf8");
    const mgr = new WorkspaceManager();
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    const refs = await mgr.getReferences(
      uri,
      { line: 1, character: 4 },
      true,
      { version: 1, text }
    );
    expect(refs.map((l) => l.range.start.line)).toEqual([1, 4, 5]);

    const edit = await mgr.rename(
      uri,
      { line: 4, character: 5 },
      "TABLE_STORE",
      { version: 1, text }
    );
    expect(edit?.changes?.[uri]?.map((e) => e.range.start.line)).toEqual([
      5, 4, 1,
    ]);

    mgr.dispose();
  });

  it("M2: rejects private method rename when same class also defines a public singleton method of the same name", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/services/order_sync.rb": [
        "class OrderSync",
        "  def self.validate_input(raw)",
        "    raw.present?",
        "  end",
        "",
        "  def call",
        "    validate_input",
        "  end",
        "",
        "  private",
        "",
        "  def validate_input",
        "    true",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const abs = path.join(repo, "app/services/order_sync.rb");
    const uri = pathToFileURL(abs).href;
    const text = readFileSync(abs, "utf8");
    const mgr = new WorkspaceManager();
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    // Must return null rather than risking renaming `OrderSync.validate_input`
    expect(
      await mgr.prepareRename(
        uri,
        { line: 11, character: 8 },
        { version: 1, text }
      )
    ).toBeNull();

    mgr.dispose();
  });

  it("M3: isolates unqualified ConstantReadNode references across unrelated sibling namespaces (`Billing::Invoice` vs `Shipping::Invoice`)", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/models/billing/invoice.rb": [
        "module Billing",
        "  class Invoice",
        "  end",
        "",
        "  class Runner",
        "    def run",
        "      Invoice.new",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/shipping/invoice.rb": [
        "module Shipping",
        "  class Invoice",
        "  end",
        "",
        "  class Dispatcher",
        "    def ship",
        "      Invoice.new",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const billingAbs = path.join(repo, "app/models/billing/invoice.rb");
    const billingUri = pathToFileURL(billingAbs).href;
    const billingText = readFileSync(billingAbs, "utf8");
    const shippingUri = pathToFileURL(
      path.join(repo, "app/models/shipping/invoice.rb")
    ).href;

    const mgr = new WorkspaceManager();
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    const refs = await mgr.getReferences(
      billingUri,
      { line: 1, character: 9 },
      true,
      { version: 1, text: billingText }
    );
    expect(refs.every((l) => l.uri === billingUri)).toBe(true);
    expect(refs.some((l) => l.uri === shippingUri)).toBe(false);
    expect(refs.map((l) => l.range.start.line)).toEqual([1, 6]);

    mgr.dispose();
  });

  it("M4: resolves compound column/attribute writes (`user.email ||= ...`) to db/schema.rb and includes them in Find All References", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "db/schema.rb": [
        "ActiveRecord::Schema[7.1].define(version: 1) do",
        '  create_table "users" do |t|',
        '    t.string "email", null: false',
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/user.rb": [
        "class User < ApplicationRecord",
        "  attr_accessor :nickname",
        "end",
        "",
      ].join("\n"),
      "app/services/normalizer.rb": [
        "class Normalizer",
        "  def normalize",
        "    user = User.find(1)",
        '    user.email ||= "fallback@example.com"',
        '    user.nickname ||= "anon"',
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const schemaUri = pathToFileURL(path.join(repo, "db/schema.rb")).href;
    const userAbs = path.join(repo, "app/models/user.rb");
    const userUri = pathToFileURL(userAbs).href;
    const userText = readFileSync(userAbs, "utf8");
    const normAbs = path.join(repo, "app/services/normalizer.rb");
    const normUri = pathToFileURL(normAbs).href;
    const normText = readFileSync(normAbs, "utf8");

    const mgr = new WorkspaceManager();
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    // Go-to-Definition on `user.email ||= ...` jumps directly to `db/schema.rb` line 2
    const emailDef = await mgr.getDefinition(
      normUri,
      { line: 3, character: 10 },
      { version: 1, text: normText }
    );
    expect(emailDef).toHaveLength(1);
    expect(emailDef![0]!.targetUri).toBe(schemaUri);
    expect(emailDef![0]!.targetRange.start.line).toBe(2);

    // Find All References on `attr_accessor :nickname` includes `user.nickname ||= "anon"`
    const nickRefs = await mgr.getReferences(
      userUri,
      { line: 1, character: 17 },
      true,
      { version: 1, text: userText }
    );
    expect(
      nickRefs.some((l) => l.uri === normUri && l.range.start.line === 4)
    ).toBe(true);

    mgr.dispose();
  });
});
