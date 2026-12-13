import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileChangeType,
  MarkupKind,
  SymbolKind,
} from "vscode-languageserver/node";
import { LintEngine } from "../server/src/engine.js";
import {
  getIndexSnapshotPath,
  INDEX_CACHE_PRISMCOP_VERSION,
  INDEX_CACHE_SCHEMA_VERSION,
  loadProjectSnapshot,
  saveProjectSnapshot,
} from "../server/src/navigation/diskCache.js";
import {
  extractFileSymbols,
  extractLeadingDocComment,
  extractSourcePreview,
} from "../server/src/navigation/extractor.js";
import {
  buildDefinitionLinks,
  buildHover,
  formatDocMarkdown,
  sanitizeDocMarkdown,
  searchWorkspaceSymbols,
} from "../server/src/navigation/providers.js";
import { resolveSymbolAtPosition } from "../server/src/navigation/resolver.js";
import {
  isSkippedTestFile,
  ProjectSymbolIndex,
  sortFilesByPriority,
  WorkspaceSymbolIndexManager,
} from "../server/src/navigation/symbolIndex.js";
import { filePathToUri } from "../server/src/navigation/types.js";
import { parseRuby } from "../server/src/parser.js";
import { ALL_RULES } from "../server/src/rules/index.js";
import {
  uriToFilePath,
  WorkspaceManager,
} from "../server/src/workspaceManager.js";

const tempDirs: string[] = [];

function createTempTree(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "prismcop-nav-"));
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

describe("v0.3.2 Section 1: Symbol Extraction (extractor.ts)", () => {
  it("extracts classes, nested/compact modules, superclasses, mixins, methods, visibility, constants, attrs, scopes, delegates, associations & doc comments", async () => {
    const source = [
      "# frozen_string_literal: true",
      "",
      "# Handles order synchronization.",
      "module Orders",
      "  # Syncs orders with the gateway.",
      "  class SyncService < ApplicationService",
      "    include Auditable",
      "    extend ClassHelpers",
      "    prepend TimingWrapper",
      "",
      "    # Max retry count",
      "    MAX_RETRIES = 3",
      "    Orders::STATUSES = %i[pending done]",
      "",
      "    attr_reader :order",
      "    attr_writer :logger",
      "    attr_accessor :force",
      "",
      "    # Active orders only",
      "    scope :active, -> { where(active: true) }",
      "",
      "    belongs_to :company",
      "    has_many :order_items",
      "    has_many :items, class_name: 'LineItem'",
      "",
      "    delegate :email, to: :company",
      "    delegate :name, to: :company, prefix: true",
      "    delegate :code, to: :company, prefix: :org",
      "",
      "    # Run sync for an order.",
      "    def call(order_id, force: false)",
      "      order_id",
      "    end",
      "",
      "    def self.run(id)",
      "      new(id).call(id)",
      "    end",
      "",
      "    class << self",
      "      # Enqueue async job.",
      "      def enqueue(id)",
      "        id",
      "      end",
      "    end",
      "",
      "    private def hidden_inline",
      "      true",
      "    end",
      "",
      "    private",
      "",
      "    def secret_helper",
      "      false",
      "    end",
      "  end",
      "end",
      "",
      "module Billing::V2",
      "  class Invoice; end",
      "end",
      "",
    ].join("\n");

    const parsed = await parseRuby(source, { filepath: "/repo/app/services/sync_service.rb" });
    const { symbols, classMetas } = extractFileSymbols(
      parsed,
      "/repo/app/services/sync_service.rb",
      "/repo"
    );

    const byQn = new Map(symbols.map((s) => [s.qualifiedName, s]));

    // Modules & classes (nested + compact) — `doc` is NOT stored in RAM; extracted lazily on hover
    const ordersSym = byQn.get("Orders")!;
    expect(ordersSym.kind).toBe("module");
    expect("doc" in ordersSym).toBe(false);
    expect(extractLeadingDocComment(source, ordersSym.range.start.line)).toBe(
      "Handles order synchronization."
    );

    const syncCls = byQn.get("Orders::SyncService")!;
    expect(syncCls.kind).toBe("class");
    expect(syncCls.superclass).toBe("ApplicationService");
    expect(syncCls.signature).toBe("class SyncService < ApplicationService");
    expect(extractLeadingDocComment(source, syncCls.range.start.line)).toBe(
      "Syncs orders with the gateway."
    );
    expect(syncCls.mixins).toEqual(["Auditable", "ClassHelpers", "TimingWrapper"]);

    expect(byQn.get("Billing::V2")?.kind).toBe("module");
    expect(byQn.get("Billing::V2::Invoice")?.kind).toBe("class");

    const syncMeta = classMetas.find(
      (m) => m.qualifiedName === "Orders::SyncService"
    )!;
    expect(syncMeta.includes).toEqual(["Auditable"]);
    expect(syncMeta.extends).toEqual(["ClassHelpers"]);
    expect(syncMeta.prepends).toEqual(["TimingWrapper"]);

    // Constants
    const maxRetries = byQn.get("Orders::SyncService::MAX_RETRIES")!;
    expect(maxRetries.kind).toBe("constant");
    expect(extractLeadingDocComment(source, maxRetries.range.start.line)).toBe(
      "Max retry count"
    );
    expect(byQn.get("Orders::SyncService::Orders::STATUSES")?.name).toBe("STATUSES");

    // Attrs
    expect(byQn.get("Orders::SyncService#order")?.kind).toBe("attr");
    expect(byQn.get("Orders::SyncService#logger=")?.kind).toBe("attr");
    expect(byQn.get("Orders::SyncService#force")?.kind).toBe("attr");
    expect(byQn.get("Orders::SyncService#force=")?.kind).toBe("attr");

    // Scope
    const activeScope = byQn.get("Orders::SyncService.active")!;
    expect(activeScope.kind).toBe("scope");
    expect(extractLeadingDocComment(source, activeScope.range.start.line)).toBe(
      "Active orders only"
    );

    // Associations
    expect(byQn.get("Orders::SyncService#company")?.targetClassName).toBe("Company");
    expect(byQn.get("Orders::SyncService#order_items")?.targetClassName).toBe("OrderItem");
    expect(byQn.get("Orders::SyncService#items")?.targetClassName).toBe("LineItem");

    // Delegates (bare, prefix: true, prefix: :org)
    expect(byQn.get("Orders::SyncService#email")?.kind).toBe("method");
    expect(byQn.get("Orders::SyncService#company_name")?.kind).toBe("method");
    expect(byQn.get("Orders::SyncService#org_code")?.kind).toBe("method");

    // Methods & visibility
    const callSym = byQn.get("Orders::SyncService#call")!;
    expect(callSym.kind).toBe("method");
    expect(callSym.visibility).toBe("public");
    expect(callSym.signature).toBe("def call(order_id, force: false)");
    expect(extractLeadingDocComment(source, callSym.range.start.line)).toBe(
      "Run sync for an order."
    );

    expect(byQn.get("Orders::SyncService.run")?.kind).toBe("singleton_method");
    const enqueueSym = byQn.get("Orders::SyncService.enqueue")!;
    expect(enqueueSym.kind).toBe("singleton_method");
    expect(extractLeadingDocComment(source, enqueueSym.range.start.line)).toBe(
      "Enqueue async job."
    );
    expect(byQn.get("Orders::SyncService#hidden_inline")?.visibility).toBe("private");
    expect(byQn.get("Orders::SyncService#secret_helper")?.visibility).toBe("private");
  });
});

describe("v0.3.2 Section 2: Definition Resolution Engine (resolver.ts)", () => {
  it("resolves cross-file constants, nested namespaces, root :: lookup, mixins, super, cycle guards, local/ivar inference, Rails DSLs & ranked fallback", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/models/user.rb": [
        "# Top-level User model.",
        "class User",
        "  scope :active, -> { where(active: true) }",
        "  def activate",
        "    true",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/company.rb": "class Company\n  def title\n    'Acme'\n  end\nend\n",
      "app/models/line_item.rb": "class LineItem; end\n",
      "app/models/concerns/auditable.rb": [
        "module Auditable",
        "  def record_audit",
        "    true",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/services/base_service.rb": [
        "class BaseService",
        "  def execute",
        "    :base",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/services/orders/user.rb": "module Orders\n  class User; end\nend\n",
      "app/services/orders/sync_service.rb": [
        "module Orders",
        "  class SyncService < BaseService",
        "    include Auditable",
        "    def self.call(id)",
        "      new.execute",
        "    end",
        "    def execute",
        "      super",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/controllers/orders_controller.rb": [
        "class OrdersController",
        "  before_action :load_order",
        "  belongs_to :company",
        "  has_many :items, class_name: 'LineItem'",
        "",
        "  def show",
        "    Orders::SyncService.call(1)",
        "    User.active",
        "    user = User.find(1)",
        "    user.activate",
        "    @order = Orders::SyncService.new",
        "    @order.record_audit",
        "    load_order",
        "  end",
        "",
        "  private",
        "",
        "  def load_order",
        "    @order",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/services/orders/v2/runner.rb": [
        "module Orders",
        "  module V2",
        "    class Runner",
        "      def run",
        "        SyncService.call(1)",
        "        User.new",
        "        ::User.new",
        "      end",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/cyclic.rb": [
        "module CycleA",
        "  include CycleB",
        "end",
        "module CycleB",
        "  include CycleA",
        "end",
        "class CyclicClass < CyclicClass",
        "  include CycleA",
        "  def test_cycle",
        "    nonexistent_method",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(repo).href]);

    // Helper to query definition on a file at (line, char)
    const defAt = async (rel: string, line: number, character: number) => {
      const abs = path.join(repo, rel);
      const uri = pathToFileURL(abs).href;
      const text = (await import("node:fs")).readFileSync(abs, "utf8");
      return manager.getDefinition(
        uri,
        { line, character },
        { version: 1, text }
      );
    };

    // 1. Cross-file constant `Orders::SyncService` (line 6, char 14 on `SyncService`)
    const syncDef = await defAt("app/controllers/orders_controller.rb", 6, 14);
    expect(syncDef).toHaveLength(1);
    expect(syncDef![0]!.targetUri).toBe(
      pathToFileURL(path.join(repo, "app/services/orders/sync_service.rb")).href
    );
    expect(syncDef![0]!.targetRange.start.line).toBe(1);

    // 2. Explicit constant receiver singleton method `Orders::SyncService.call` (line 6, char 25)
    const callDef = await defAt("app/controllers/orders_controller.rb", 6, 25);
    expect(callDef).toHaveLength(1);
    expect(callDef![0]!.targetRange.start.line).toBe(3);

    // 3. Scope lookup `User.active` (line 7, char 10)
    const scopeDef = await defAt("app/controllers/orders_controller.rb", 7, 10);
    expect(scopeDef).toHaveLength(1);
    expect(scopeDef![0]!.targetUri).toContain("app/models/user.rb");
    expect(scopeDef![0]!.targetRange.start.line).toBe(2);

    // 4. Local variable inference `user = User.find(1); user.activate` (line 9, char 10)
    const localDef = await defAt("app/controllers/orders_controller.rb", 9, 10);
    expect(localDef).toHaveLength(1);
    expect(localDef![0]!.targetUri).toContain("app/models/user.rb");
    expect(localDef![0]!.targetRange.start.line).toBe(3);

    // 5. Ivar inference + mixin lookup `@order = Orders::SyncService.new; @order.record_audit` (line 11, char 12)
    const ivarDef = await defAt("app/controllers/orders_controller.rb", 11, 12);
    expect(ivarDef).toHaveLength(1);
    expect(ivarDef![0]!.targetUri).toContain("app/models/concerns/auditable.rb");
    expect(ivarDef![0]!.targetRange.start.line).toBe(1);

    // 6. Rails callback `before_action :load_order` (line 1, char 18) -> `def load_order`
    const cbDef = await defAt("app/controllers/orders_controller.rb", 1, 18);
    expect(cbDef).toHaveLength(1);
    expect(cbDef![0]!.targetRange.start.line).toBe(17);

    // 7. Rails association `belongs_to :company` (line 2, char 15) -> `class Company`
    const belongsDef = await defAt("app/controllers/orders_controller.rb", 2, 15);
    expect(belongsDef).toHaveLength(1);
    expect(belongsDef![0]!.targetUri).toContain("app/models/company.rb");

    // 8. Rails association with explicit `class_name:` (`has_many :items, class_name: 'LineItem'`)
    const hasManyDef = await defAt("app/controllers/orders_controller.rb", 3, 13);
    expect(hasManyDef).toHaveLength(1);
    expect(hasManyDef![0]!.targetUri).toContain("app/models/line_item.rb");

    // 9. `super` inside `Orders::SyncService#execute` (line 7, char 8) -> `BaseService#execute`
    const superDef = await defAt("app/services/orders/sync_service.rb", 7, 8);
    expect(superDef).toHaveLength(1);
    expect(superDef![0]!.targetUri).toContain("app/services/base_service.rb");
    expect(superDef![0]!.targetRange.start.line).toBe(1);

    // 10. Lexical namespace resolution inside `Orders::V2::Runner`:
    //     `SyncService` -> `Orders::SyncService`
    const nsSyncDef = await defAt("app/services/orders/v2/runner.rb", 4, 10);
    expect(nsSyncDef![0]!.targetUri).toContain("app/services/orders/sync_service.rb");
    //     `User` -> `Orders::User` (nearest enclosing namespace)
    const nsUserDef = await defAt("app/services/orders/v2/runner.rb", 5, 9);
    expect(nsUserDef![0]!.targetUri).toContain("app/services/orders/user.rb");
    //     `::User` -> root `User` (`app/models/user.rb`)
    const rootUserDef = await defAt("app/services/orders/v2/runner.rb", 6, 11);
    expect(rootUserDef![0]!.targetUri).toContain("app/models/user.rb");

    // 11. Cyclic mixin/superclass guard terminates cleanly without infinite recursion
    const cyclicDef = await defAt("app/models/cyclic.rb", 9, 6);
    expect(cyclicDef).toBeNull();
  });

  it("caps ambiguous workspace fallback results at 20 with deterministic ranking and supports multibyte UTF-8 + CRLF offsets", async () => {
    const files: Record<string, string> = {
      ".ruby-version": "3.3.0\n",
      "app/caller.rb":
        "# 🚀 emoji header\r\ndef run(record)\r\n  # ✨ call\r\n  record.archive!\r\nend\r\n",
    };
    for (let i = 1; i <= 25; i++) {
      const padded = String(i).padStart(2, "0");
      files[`app/models/m_${padded}.rb`] = `class M${padded}\n  def archive!\n    true\n  end\nend\n`;
    }
    const repo = createTempTree(files);

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(repo).href]);

    const callerAbs = path.join(repo, "app/caller.rb");
    const callerUri = pathToFileURL(callerAbs).href;
    const text = (await import("node:fs")).readFileSync(callerAbs, "utf8");

    // Line 3: `  record.archive!` -> char 10 is on `archive!`
    const defs = await manager.getDefinition(
      callerUri,
      { line: 3, character: 10 },
      { version: 1, text }
    );
    expect(defs).not.toBeNull();
    expect(defs!).toHaveLength(20);

    // Hover shows top candidate + up to 5 links + `…and 15 more`
    const hover = await manager.getHover(
      callerUri,
      { line: 3, character: 10 },
      { version: 1, text }
    );
    expect(hover).not.toBeNull();
    const md =
      typeof hover!.contents === "object" && "value" in hover!.contents
        ? hover!.contents.value
        : "";
    expect(md).toContain(
      "```ruby\n#archive! (20 definitions — receiver type unknown)\n```"
    );
    expect(md).toContain(
      "*+15 more — press `F12` to peek all or `Shift+F12` for references · PrismCop*"
    );
  });
});

describe("v0.3.2 Section 3: Hover Markdown, Clickable File Links & Windows URI Safety", () => {
  it("formats single-match hover with Ruby signature, doc comment, and clickable Windows file:///C:/...#L<line> links (including percent-encoded file:///c%3A/...)", async () => {
    const source = [
      "# Syncs order status with the upstream fulfillment gateway.",
      "module Orders",
      "  class SyncService",
      "    # Syncs order status with the upstream fulfillment gateway.",
      "    def call(order_id, force: false)",
      "      order_id",
      "    end",
      "  end",
      "end",
      "",
    ].join("\n");

    const winRoot = "C:\\windows\\project1";
    const encodedWinUri =
      "file:///c%3A/windows/project1/app/services/order_sync_service.rb";
    const winFilePath = uriToFilePath(encodedWinUri);

    expect(filePathToUri(winFilePath)).toBe(
      "file:///C:/windows/project1/app/services/order_sync_service.rb"
    );

    const parsed = await parseRuby(source, { filepath: winFilePath });
    const { symbols, classMetas } = extractFileSymbols(
      parsed,
      winFilePath,
      winRoot
    );
    const index = new ProjectSymbolIndex(winRoot);
    index.updateFile(winFilePath, symbols, classMetas);

    // Cursor on `def call` (line 4, char 9)
    const resolved = resolveSymbolAtPosition(
      parsed,
      winFilePath,
      winRoot,
      { line: 4, character: 9 },
      index
    );
    expect(resolved).not.toBeNull();

    const lazyDoc = extractLeadingDocComment(
      source,
      resolved!.matches[0]!.range.start.line
    );
    const hover = buildHover(resolved!.originRange, resolved!.matches, lazyDoc)!;
    expect(hover.contents).toMatchObject({ kind: MarkupKind.Markdown });
    const md = (hover.contents as { value: string }).value;
    expect(md).toContain("```ruby\ndef call(order_id, force: false)\n```");
    expect(md).toContain("_Instance Method_ in `Orders::SyncService`");
    expect(md).toContain(
      "Syncs order status with the upstream fulfillment gateway."
    );
    expect(md).toContain(
      "Defined in [app/services/order_sync_service.rb:5](file:///C:/windows/project1/app/services/order_sync_service.rb#L5)"
    );
  });
});

describe("v0.3.2 Section 1 & 4: Multi-Project Isolation, Incremental Updates & Settings Toggles", () => {
  it("isolates symbol indexes strictly per projectRoot in a single-window multi-project workspace", async () => {
    const parent = createTempTree({
      "windows/project1/.ruby-version": "2.6.3\n",
      "windows/project1/app/models/user.rb": [
        "# Project 1 User",
        "class User",
        "  def project_one_method",
        "    1",
        "  end",
        "end",
        "",
      ].join("\n"),
      "windows/project1/app/services/caller.rb": "User.new\n",
      "windows/project2/.ruby-version": "3.3.0\n",
      "windows/project2/app/models/user.rb": [
        "# Project 2 User",
        "class User",
        "  def project_two_method",
        "    2",
        "  end",
        "end",
        "",
      ].join("\n"),
      "windows/project2/app/services/caller.rb": "User.new\n",
    });

    const windowsDir = path.join(parent, "windows");
    const p1Caller = path.join(windowsDir, "project1/app/services/caller.rb");
    const p2Caller = path.join(windowsDir, "project2/app/services/caller.rb");
    const p1UserUri = pathToFileURL(
      path.join(windowsDir, "project1/app/models/user.rb")
    ).href;
    const p2UserUri = pathToFileURL(
      path.join(windowsDir, "project2/app/models/user.rb")
    ).href;

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(windowsDir).href]);

    const p1Defs = await manager.getDefinition(
      pathToFileURL(p1Caller).href,
      { line: 0, character: 1 },
      { version: 1, text: "User.new\n" }
    );
    expect(p1Defs).toHaveLength(1);
    expect(p1Defs![0]!.targetUri).toBe(p1UserUri);

    const p1Hover = await manager.getHover(
      pathToFileURL(p1Caller).href,
      { line: 0, character: 1 },
      { version: 1, text: "User.new\n" }
    );
    const p1Md = (p1Hover!.contents as { value: string }).value;
    expect(p1Md).toContain("Project 1 User");
    expect(p1Md).not.toContain("Project 2 User");

    const p2Defs = await manager.getDefinition(
      pathToFileURL(p2Caller).href,
      { line: 0, character: 1 },
      { version: 1, text: "User.new\n" }
    );
    expect(p2Defs).toHaveLength(1);
    expect(p2Defs![0]!.targetUri).toBe(p2UserUri);
  });

  it("updates line numbers incrementally on edit/watch, purges deleted files, and respects navigation settings toggles", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/models/account.rb": "class Account\n  def charge\n    true\n  end\nend\n",
      "app/services/billing.rb": "a = Account.new\na.charge\n",
    });

    const accountAbs = path.join(repo, "app/models/account.rb");
    const billingAbs = path.join(repo, "app/services/billing.rb");
    const accountUri = pathToFileURL(accountAbs).href;
    const billingUri = pathToFileURL(billingAbs).href;
    const billingText = "a = Account.new\na.charge\n";

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(repo).href]);

    // Initial line of `def charge` is 1 (0-based) -> `#L2` in hover
    const def1 = await manager.getDefinition(
      billingUri,
      { line: 1, character: 3 },
      { version: 1, text: billingText }
    );
    expect(def1![0]!.targetRange.start.line).toBe(1);

    // Edit account.rb shifting `def charge` down by 3 lines and re-index
    const shiftedAccount = "\n\n\nclass Account\n  def charge\n    true\n  end\nend\n";
    writeFileSync(accountAbs, shiftedAccount, "utf8");
    await manager.handleWatchedRubyFileChange(accountUri, FileChangeType.Changed);

    const def2 = await manager.getDefinition(
      billingUri,
      { line: 1, character: 3 },
      { version: 1, text: billingText }
    );
    expect(def2![0]!.targetRange.start.line).toBe(4);

    const hover2 = await manager.getHover(
      billingUri,
      { line: 1, character: 3 },
      { version: 1, text: billingText }
    );
    expect((hover2!.contents as { value: string }).value).toContain("#L5)");

    // Workspace symbol search finds Account and charge (substring + camelCase)
    const wsSyms = await manager.getWorkspaceSymbols("Acc");
    expect(wsSyms.some((s) => s.name === "Account" && s.kind === SymbolKind.Class)).toBe(
      true
    );

    // Hover toggle disables hover while keeping Go-to-Definition active
    manager.updateSettings({ navigationHoverEnabled: false });
    expect(
      await manager.getHover(
        billingUri,
        { line: 1, character: 3 },
        { version: 1, text: billingText }
      )
    ).toBeNull();
    expect(
      await manager.getDefinition(
        billingUri,
        { line: 1, character: 3 },
        { version: 1, text: billingText }
      )
    ).toHaveLength(1);

    // Master `navigationEnabled = false` disables definition, hover, and workspace symbols
    manager.updateSettings({
      navigationEnabled: false,
      navigationHoverEnabled: true,
    });
    expect(
      await manager.getDefinition(
        billingUri,
        { line: 1, character: 3 },
        { version: 1, text: billingText }
      )
    ).toBeNull();
    expect(
      await manager.getHover(
        billingUri,
        { line: 1, character: 3 },
        { version: 1, text: billingText }
      )
    ).toBeNull();
    expect(await manager.getWorkspaceSymbols("Acc")).toEqual([]);

    // Re-enable and simulate file deletion -> symbols purged cleanly
    manager.updateSettings({ navigationEnabled: true });
    unlinkSync(accountAbs);
    await manager.handleWatchedRubyFileChange(accountUri, FileChangeType.Deleted);
    expect(
      await manager.getDefinition(
        billingUri,
        { line: 1, character: 3 },
        { version: 1, text: billingText }
      )
    ).toBeNull();
    expect(
      searchWorkspaceSymbols("Account", manager.getSymbolIndexManager().getAllProjectIndexes())
    ).toHaveLength(0);
  });
});

describe("v0.3.2 Audit Hardening (H1–H4, M1–M4, L1–L2)", () => {
  it("H1: prevents stale disk reads and file watchers from overwriting open dirty buffers, respects generation cancellation, and re-syncs on close", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/models/order.rb": [
        "class Order",
        "  def disk_only_method",
        "    :disk",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const orderAbs = path.join(repo, "app/models/order.rb");
    const orderUri = pathToFileURL(orderAbs).href;

    // 1. Direct indexFileFromDisk race vs open dirty buffer + stale generation
    const indexManager = new WorkspaceSymbolIndexManager();
    const dirtySource = [
      "class Order",
      "  def unsaved_live_method",
      "    :live",
      "  end",
      "end",
      "",
    ].join("\n");
    const parsedDirty = await parseRuby(dirtySource, { filepath: orderAbs });

    // Launch disk read with skipIfOpen while simultaneously marking open + indexing dirty buffer
    const diskPromise = indexManager.indexFileFromDisk(repo, orderAbs, undefined, {
      skipIfOpen: true,
    });
    indexManager.markFileOpen(orderAbs);
    indexManager.indexParsedDocument(repo, orderAbs, parsedDirty);
    await diskPromise;

    const projectIdx = indexManager.getProjectIndex(repo);
    expect(projectIdx.byName.get("unsaved_live_method") ?? []).toHaveLength(1);
    expect(projectIdx.byName.get("disk_only_method") ?? []).toHaveLength(0);

    // Stale expectedGeneration cannot overwrite after rebuildProject bumps generation
    indexManager.markFileClosed(orderAbs);
    await indexManager.rebuildProject(repo);
    indexManager.indexParsedDocument(repo, orderAbs, parsedDirty);
    await indexManager.indexFileFromDisk(repo, orderAbs, undefined, {
      expectedGeneration: 0,
    });
    expect(
      indexManager.getProjectIndex(repo).byName.get("unsaved_live_method") ?? []
    ).toHaveLength(1);

    // 2. WorkspaceManager: watched disk change does NOT clobber open dirty buffer
    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(repo).href]);
    await manager.indexOpenDocument(orderUri, { version: 2, text: dirtySource });

    writeFileSync(
      orderAbs,
      "class Order\n  def disk_updated_method\n    :disk2\n  end\nend\n",
      "utf8"
    );
    await manager.handleWatchedRubyFileChange(orderUri, FileChangeType.Changed, true);

    const openSyms = manager.getSymbolIndexManager().getProjectIndex(repo);
    expect(openSyms.byName.get("unsaved_live_method") ?? []).toHaveLength(1);
    expect(openSyms.byName.get("disk_updated_method") ?? []).toHaveLength(0);

    // 3. Closing unsaved dirty buffer re-syncs from disk and purges ghost symbols
    manager.clearDocument(orderUri);
    await vi.waitFor(() => {
      expect(openSyms.byName.get("unsaved_live_method") ?? []).toHaveLength(0);
      expect(openSyms.byName.get("disk_updated_method") ?? []).toHaveLength(1);
    });

    // 4. Closing a buffer whose file no longer exists on disk purges all its symbols
    const ghostAbs = path.join(repo, "app/models/ghost.rb");
    const ghostUri = pathToFileURL(ghostAbs).href;
    await manager.indexOpenDocument(ghostUri, {
      version: 1,
      text: "class GhostModel\n  def boo; end\nend\n",
    });
    expect(openSyms.byName.get("GhostModel") ?? []).toHaveLength(1);
    manager.clearDocument(ghostUri);
    expect(openSyms.byName.get("GhostModel") ?? []).toHaveLength(0);
  });

  it("H2 & L1: returns null past EOL/EOF and aligns UTF-16 surrogate pairs without crashing or drifting offsets", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/models/user.rb": "class User; end\n",
      "app/services/emoji.rb": 'msg = "🚀"; User.new\n',
    });

    const emojiAbs = path.join(repo, "app/services/emoji.rb");
    const emojiText = 'msg = "🚀"; User.new\n';
    const parsed = await parseRuby(emojiText, { filepath: emojiAbs });

    // Strict offset returns null past EOL and past EOF
    expect(parsed.mapper.positionToByteOffsetStrict({ line: 0, character: 80 })).toBeNull();
    expect(parsed.mapper.positionToByteOffsetStrict({ line: 99, character: 0 })).toBeNull();
    expect(parsed.mapper.positionToByteOffsetStrict({ line: -1, character: 0 })).toBeNull();

    // Odd UTF-16 character offset splitting the surrogate pair `"🚀"` (index 7 is high surrogate, 8 is low surrogate)
    const atHigh = parsed.mapper.positionToByteOffsetStrict({ line: 0, character: 7 });
    const atMidSurrogate = parsed.mapper.positionToByteOffsetStrict({ line: 0, character: 8 });
    expect(atHigh).toBe(7);
    expect(atMidSurrogate).toBe(7);
    expect(parsed.mapper.positionToByteOffset({ line: 0, character: 8 })).toBe(7);

    // Clicking past EOL or past EOF does NOT leak to trailing `new` token
    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(repo).href]);
    const emojiUri = pathToFileURL(emojiAbs).href;

    expect(
      await manager.getDefinition(emojiUri, { line: 0, character: 80 }, { version: 1, text: emojiText })
    ).toBeNull();
    expect(
      await manager.getHover(emojiUri, { line: 99, character: 0 }, { version: 1, text: emojiText })
    ).toBeNull();

    // Clicking `User` after `"🚀"` (UTF-16 index 12) resolves `class User`
    const userChar = emojiText.indexOf("User");
    const defs = await manager.getDefinition(
      emojiUri,
      { line: 0, character: userChar + 1 },
      { version: 1, text: emojiText }
    );
    expect(defs).toHaveLength(1);
    expect(defs![0]!.targetUri).toContain("app/models/user.rb");
  });

  it("H3: escapes special characters in Markdown hover links and closes unclosed doc fences / backtick signatures", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/orders (legacy)/[v2]/sync.rb": [
        "class SpecialSync",
        "  # Example usage:",
        "  # ```ruby",
        "  # SpecialSync.run",
        "  def self.run",
        "    true",
        "  end",
        "  TEMPLATE = '```ruby```'",
        "end",
        "",
      ].join("\n"),
    });

    const specialAbs = path.join(repo, "app/orders (legacy)/[v2]/sync.rb");
    const source = (await import("node:fs")).readFileSync(specialAbs, "utf8");
    const parsed = await parseRuby(source, { filepath: specialAbs });
    const { symbols, classMetas } = extractFileSymbols(parsed, specialAbs, repo);
    const idx = new ProjectSymbolIndex(repo);
    idx.updateFile(specialAbs, symbols, classMetas);

    // 1. Unclosed ```ruby fence in doc comment is closed before `Defined in [...]`
    const runSym = idx.byQualifiedName.get("SpecialSync.run")![0]!;
    expect(sanitizeDocMarkdown("Example:\n```ruby\nSpecialSync.run")).toBe(
      "Example:\n```ruby\nSpecialSync.run\n```"
    );

    const runDoc = extractLeadingDocComment(source, runSym.range.start.line);
    const runHover = buildHover(runSym.selectionRange, [runSym], runDoc)!;
    const runMd = (runHover.contents as { value: string }).value;
    // Label escapes `[` and `]`, URI encodes `(` -> %28 and `)` -> %29
    expect(runMd).toContain("[app/orders (legacy)/\\[v2\\]/sync.rb:5](");
    expect(runMd).toContain("%28legacy%29");
    expect(runMd).not.toMatch(/\]\([^)]*\(legacy\)[^)]*\)/);
    // Doc fence closed prior to `---` and Defined in link + PrismCop footer
    expect(runMd).toMatch(/SpecialSync\.run\n```\n\n---\n\nDefined in \[/);
    expect(runMd).toContain("· *PrismCop*");

    // LocationLink targetUri keeps standard pathToFileURL format
    const links = buildDefinitionLinks(runSym.selectionRange, [runSym])!;
    expect(links[0]!.targetUri).toBe(pathToFileURL(specialAbs).href);

    // 2. Signature containing triple backticks widens outer fence to 4 backticks
    const tplSym = idx.byQualifiedName.get("SpecialSync::TEMPLATE")![0]!;
    const tplHover = buildHover(tplSym.selectionRange, [tplSym])!;
    const tplMd = (tplHover.contents as { value: string }).value;
    expect(tplMd).toContain("````ruby\nTEMPLATE = '```ruby```'\n````");
    expect(tplMd).toContain("Defined in [app/orders (legacy)/\\[v2\\]/sync.rb:8](");
  });

  it("H4, M2, M4: handles class << self mixins, nested prepends, private_class_method, segmented constants, multi-symbol callbacks, &:proc, call non-leaks & strict superclass scoping", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/concerns/class_helpers.rb": [
        "module ClassHelpers",
        "  def singleton_helper",
        "    :from_singleton_include",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/services/orders/sync_service.rb": [
        "module Orders",
        "  class SyncService",
        "    module InnerConcern",
        "      def wrapped_work",
        "        :inner",
        "      end",
        "    end",
        "    prepend InnerConcern",
        "",
        "    class << self",
        "      include ClassHelpers",
        "      def visible_class_op; end",
        "      def secret_class_op; end",
        "      private :secret_class_op",
        "    end",
        "",
        "    def self.retro_private; end",
        "    private_class_method :retro_private",
        "",
        "    private_class_method def self.inline_private",
        "      :hidden",
        "    end",
        "",
        "    def self.reopened_public; end",
        "    private_class_method :reopened_public",
        "    public_class_method :reopened_public",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/user.rb": [
        "class User",
        "  def activate",
        "    true",
        "  end",
        "  def update!(attrs)",
        "    attrs",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/controllers/orders_controller.rb": [
        "class OrdersController",
        "  before_action :load_order, :authorize_order",
        "",
        "  def index",
        "    Orders::SyncService.singleton_helper",
        "    svc = Orders::SyncService.new",
        "    svc.wrapped_work",
        "    users.each(&:activate)",
        "    user = User.new",
        '    user.update!(name: "Ada")',
        "    items.each do |item|",
        "      item",
        "    end",
        "  end",
        "",
        "  private",
        "  def load_order; end",
        "  def authorize_order; end",
        "end",
        "",
      ].join("\n"),
      "spec/support/application_controller.rb": [
        "module Specs",
        "  class ApplicationController",
        "    def spec_only_helper",
        "      :spec",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/controllers/admin/users_controller.rb": [
        "module Admin",
        "  class UsersController < ApplicationController",
        "    def show",
        "      spec_only_helper",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(repo).href]);

    const defAt = async (rel: string, line: number, character: number) => {
      const abs = path.join(repo, rel);
      const uri = pathToFileURL(abs).href;
      const text = (await import("node:fs")).readFileSync(abs, "utf8");
      return manager.getDefinition(uri, { line, character }, { version: 1, text });
    };

    // 1. `class << self; include ClassHelpers; end` -> singleton lookup resolves `ClassHelpers#singleton_helper`
    const singletonDef = await defAt("app/controllers/orders_controller.rb", 4, 26);
    expect(singletonDef).toHaveLength(1);
    expect(singletonDef![0]!.targetUri).toContain("app/concerns/class_helpers.rb");

    // 2. `prepend InnerConcern` inside `Orders::SyncService` resolves lexical nested `Orders::SyncService::InnerConcern`
    const prependDef = await defAt("app/controllers/orders_controller.rb", 6, 10);
    expect(prependDef).toHaveLength(1);
    expect(prependDef![0]!.targetUri).toContain("app/services/orders/sync_service.rb");
    expect(prependDef![0]!.targetRange.start.line).toBe(3);

    // 3. Segmented `Orders::SyncService`: clicking `Orders` -> `module Orders`, clicking `SyncService` -> `Orders::SyncService`
    const ordersSegDef = await defAt("app/controllers/orders_controller.rb", 4, 6);
    expect(ordersSegDef).toHaveLength(1);
    expect(ordersSegDef![0]!.targetRange.start.line).toBe(0);

    const syncSegDef = await defAt("app/controllers/orders_controller.rb", 4, 14);
    expect(syncSegDef).toHaveLength(1);
    expect(syncSegDef![0]!.targetRange.start.line).toBe(1);

    // 4. Multi-symbol `before_action :load_order, :authorize_order`: clicking 2nd symbol resolves `def authorize_order`
    const secondCbDef = await defAt("app/controllers/orders_controller.rb", 1, 32);
    expect(secondCbDef).toHaveLength(1);
    expect(secondCbDef![0]!.targetRange.start.line).toBe(17);

    // 5. `&:activate` block-pass resolves `User#activate`
    const symProcDef = await defAt("app/controllers/orders_controller.rb", 7, 18);
    expect(symProcDef).toHaveLength(1);
    expect(symProcDef![0]!.targetUri).toContain("app/models/user.rb");
    expect(symProcDef![0]!.targetRange.start.line).toBe(1);

    // 6. Call argument & block non-leaks: cursor inside `(name: "Ada")` or `do |item|` returns null
    const inArgsDef = await defAt("app/controllers/orders_controller.rb", 9, 25);
    expect(inArgsDef).toBeNull();
    const inBlockDef = await defAt("app/controllers/orders_controller.rb", 10, 17);
    expect(inBlockDef).toBeNull();

    // 7. Visibility checks for `private` inside `class << self`, `private_class_method`, `public_class_method`
    const idx = manager.getSymbolIndexManager().getProjectIndex(repo);
    expect(idx.byQualifiedName.get("Orders::SyncService.visible_class_op")?.[0]?.visibility).toBe("public");
    expect(idx.byQualifiedName.get("Orders::SyncService.secret_class_op")?.[0]?.visibility).toBe("private");
    expect(idx.byQualifiedName.get("Orders::SyncService.retro_private")?.[0]?.visibility).toBe("private");
    expect(idx.byQualifiedName.get("Orders::SyncService.inline_private")?.[0]?.visibility).toBe("private");
    expect(idx.byQualifiedName.get("Orders::SyncService.reopened_public")?.[0]?.visibility).toBe("public");

    // 8. Cross-namespace superclass non-leak: Admin::UsersController < ApplicationController
    //    must NOT inherit from Specs::ApplicationController via class hierarchy.
    const adminAbs = path.join(repo, "app/controllers/admin/users_controller.rb");
    const adminText = "module Admin\n  class UsersController < ApplicationController\n  end\nend\nctl = Admin::UsersController.new\nctl.spec_only_helper\n";
    const parsedAdmin = await parseRuby(adminText, { filepath: adminAbs });
    const crossNsResolved = resolveSymbolAtPosition(
      parsedAdmin,
      adminAbs,
      repo,
      { line: 5, character: 6 },
      idx
    );
    const adminMeta = idx.classesByQualifiedName.get("Admin::UsersController") ?? [];
    expect(adminMeta[0]?.superclass).toBe("ApplicationController");
    const specsClass = idx.byQualifiedName.get("Specs::ApplicationController") ?? [];
    expect(specsClass).toHaveLength(1);
    // Add a second class with `spec_only_helper` so if superclass wrongly resolved `Specs::ApplicationController`,
    // typed hierarchy lookup would return ONLY 1 match (`Specs::ApplicationController#spec_only_helper`) instead of 2 fallback matches.
    const otherAbs = path.join(repo, "app/models/other.rb");
    const otherParsed = await parseRuby("class Other\n  def spec_only_helper; end\nend\n", { filepath: otherAbs });
    manager.getSymbolIndexManager().indexParsedDocument(repo, otherAbs, otherParsed);
    const resolvedAfterOther = resolveSymbolAtPosition(
      parsedAdmin,
      adminAbs,
      repo,
      { line: 5, character: 6 },
      idx
    );
    expect(resolvedAfterOther?.matches).toHaveLength(2);
    expect(crossNsResolved?.matches).toHaveLength(1);
  });

  it("M1 & M3: prunes newly excluded files via AllCops.Exclude, honors per-folder navigationEnabled in workspace/symbol, and indexes symlinks safely without cycles", async () => {
    const parent = createTempTree({
      "proj_a/.prismcop.yml": "AllCops:\n  TargetRubyVersion: 3.3\n",
      "proj_a/app/models/keep.rb": "class KeepModel; end\n",
      "proj_a/app/generated/skip.rb": "class SkipModel; end\n",
      "proj_a/fixtures/linked_helper.rb.src": "class LinkedHelper; end\n",
      "proj_b/.ruby-version": "3.3.0\n",
      "proj_b/app/models/beta.rb": "class BetaModel; end\n",
    });

    const projA = path.join(parent, "proj_a");
    const projB = path.join(parent, "proj_b");

    // Add: (1) symlinked .rb file to non-.rb target, (2) duplicate alias symlink,
    // (3) broken symlink, and (4) circular symlink directory inside proj_a
    symlinkSync(
      path.join(projA, "fixtures/linked_helper.rb.src"),
      path.join(projA, "app/models/linked_helper.rb")
    );
    symlinkSync(
      path.join(projA, "app/models/keep.rb"),
      path.join(projA, "app/models/keep_alias.rb")
    );
    symlinkSync(
      path.join(projA, "does_not_exist.rb"),
      path.join(projA, "app/models/broken.rb")
    );
    symlinkSync(projA, path.join(projA, "app/loop_back"));

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([
      pathToFileURL(projA).href,
      pathToFileURL(projB).href,
    ]);

    // Trigger indexing by querying a file in proj_a and proj_b
    const keepUri = pathToFileURL(path.join(projA, "app/models/keep.rb")).href;
    const betaUri = pathToFileURL(path.join(projB, "app/models/beta.rb")).href;
    await manager.getDefinition(keepUri, { line: 0, character: 7 }, { version: 1, text: "class KeepModel; end\n" });
    await manager.getDefinition(betaUri, { line: 0, character: 7 }, { version: 1, text: "class BetaModel; end\n" });

    // Circular symlink terminated cleanly and valid symlinked .rb file was indexed once
    const idxA = manager.getSymbolIndexManager().getProjectIndex(projA);
    expect(idxA.byName.get("KeepModel") ?? []).toHaveLength(1);
    expect(idxA.byName.get("LinkedHelper") ?? []).toHaveLength(1);
    expect(idxA.byName.get("SkipModel") ?? []).toHaveLength(1);

    // Update .prismcop.yml to exclude app/generated/** and prune indexed files
    writeFileSync(
      path.join(projA, ".prismcop.yml"),
      "AllCops:\n  TargetRubyVersion: 3.3\n  Exclude:\n    - 'app/generated/**/*'\n",
      "utf8"
    );
    manager.invalidateConfigForUri();
    manager.pruneExcludedIndexedFiles();

    expect(idxA.byName.get("SkipModel") ?? []).toHaveLength(0);
    expect(idxA.byName.get("KeepModel") ?? []).toHaveLength(1);

    // Per-folder navigationEnabled: global false, proj_b enabled -> workspace/symbol returns BetaModel only
    manager.updateSettings({ navigationEnabled: false });
    manager.setFolderSettings(pathToFileURL(projB).href, { navigationEnabled: true });

    const syms = await manager.getWorkspaceSymbols("Model");
    expect(syms.some((s) => s.name === "BetaModel")).toBe(true);
    expect(syms.some((s) => s.name === "KeepModel")).toBe(false);
  });
});

describe("v0.3.2 Featherweight Persistent Indexer & Low-Spec Scheduler", () => {
  it("persists compact JSON snapshots, hydrates warm boot with stat-only reconciliation, never leaks dirty buffers, handles corrupt/mismatched cache, and clears on rebuildIndex", async () => {
    const storageDir = createTempTree({});
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/models/user.rb": [
        "# Primary user model.",
        "class User",
        "  def greet",
        "    'hi'",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/legacy.rb": "class LegacyModel; end\n",
      "lib/math_helper.rb": "module MathHelper\n  def self.add(a, b); a + b; end\nend\n",
    });

    const userAbs = path.join(repo, "app/models/user.rb");
    const legacyAbs = path.join(repo, "app/models/legacy.rb");
    const userUri = pathToFileURL(userAbs).href;

    // Session 1: Cold boot scan + dirty unsaved edit must NOT poison disk snapshot
    const mgr1 = new WorkspaceManager(undefined, {
      symbolIndexOptions: { storagePath: storageDir, diskFlushDebounceMs: 10 },
    });
    mgr1.setWorkspaceFolders([pathToFileURL(repo).href]);

    await mgr1.getSymbolIndexManager().ensureProjectIndexed(repo, undefined, {
      foreground: true,
    });
    await mgr1.getSymbolIndexManager().waitForReconciliation(repo);

    // Open dirty buffer with unsaved ghost method
    await mgr1.indexOpenDocument(userUri, {
      version: 2,
      text: "class User\n  def unsaved_phantom_method; end\nend\n",
    });
    await mgr1.getSymbolIndexManager().flushDiskCache(repo);

    const snapshotPath = getIndexSnapshotPath(storageDir, repo);
    expect(existsSync(snapshotPath)).toBe(true);
    const snapJson = JSON.parse(readFileSync(snapshotPath, "utf8")) as {
      schemaVersion: number;
      prismcopVersion: string;
      projectRoot: string;
      files: Record<string, { mtimeMs: number; size: number; symbols: Record<string, unknown>[]; classes: Record<string, unknown>[] }>;
    };
    expect(snapJson.schemaVersion).toBe(INDEX_CACHE_SCHEMA_VERSION);
    expect(snapJson.prismcopVersion).toBe(INDEX_CACHE_PRISMCOP_VERSION);
    expect(snapJson.files["app/models/user.rb"]).toBeDefined();

    // Compact format: NO repeated filePath, relativePath, uri, or doc stored on disk
    const userDiskSyms = snapJson.files["app/models/user.rb"]!.symbols;
    expect(userDiskSyms.some((s) => s["name"] === "greet")).toBe(true);
    expect(userDiskSyms.some((s) => s["name"] === "unsaved_phantom_method")).toBe(false);
    for (const s of userDiskSyms) {
      expect("filePath" in s).toBe(false);
      expect("relativePath" in s).toBe(false);
      expect("uri" in s).toBe(false);
      expect("doc" in s).toBe(false);
    }

    // Saving a file DOES persist its updated symbols to disk snapshot
    const savedText = "# Saved user model.\nclass User\n  def saved_method; end\nend\n";
    writeFileSync(userAbs, savedText, "utf8");
    await mgr1.indexSavedDocument(userUri, { version: 3, text: savedText });
    await mgr1.getSymbolIndexManager().flushDiskCache(repo);
    const snapAfterSave = JSON.parse(readFileSync(snapshotPath, "utf8")) as typeof snapJson;
    expect(
      snapAfterSave.files["app/models/user.rb"]!.symbols.some(
        (s) => s["name"] === "saved_method"
      )
    ).toBe(true);
    mgr1.dispose();

    // Session 2: Warm boot with 0 disk changes -> hydrates immediately & skips WASM parse for all 3 files
    const mgr2 = new WorkspaceManager(undefined, {
      symbolIndexOptions: { storagePath: storageDir, diskFlushDebounceMs: 10 },
    });
    mgr2.setWorkspaceFolders([pathToFileURL(repo).href]);
    await mgr2.getSymbolIndexManager().ensureProjectIndexed(repo, undefined, {
      foreground: true,
    });
    // Hydrated immediately before reconciliation even needs to parse anything
    expect(
      mgr2.getSymbolIndexManager().getProjectIndex(repo).byName.get("saved_method") ?? []
    ).toHaveLength(1);
    await mgr2.getSymbolIndexManager().waitForReconciliation(repo);
    const warmStats = mgr2.getSymbolIndexManager().getLastReconcileStats(repo)!;
    expect(warmStats.hydratedFromDisk).toBe(true);
    expect(warmStats.skippedUnchanged).toBe(3);
    expect(warmStats.parsedFiles).toBe(0);
    expect(warmStats.evictedFiles).toBe(0);
    mgr2.dispose();

    // Session 3: Modify user.rb (with bumped mtime) & delete legacy.rb between sessions -> incremental reconciliation
    const modifiedText = "class User\n  def reconciled_v2; end\nend\n";
    writeFileSync(userAbs, modifiedText, "utf8");
    const futureTime = new Date(Date.now() + 5000);
    utimesSync(userAbs, futureTime, futureTime);
    unlinkSync(legacyAbs);

    const mgr3 = new WorkspaceManager(undefined, {
      symbolIndexOptions: { storagePath: storageDir, diskFlushDebounceMs: 10 },
    });
    mgr3.setWorkspaceFolders([pathToFileURL(repo).href]);
    await mgr3.getSymbolIndexManager().ensureProjectIndexed(repo, undefined, {
      foreground: true,
    });
    await mgr3.getSymbolIndexManager().waitForReconciliation(repo);

    const diffStats = mgr3.getSymbolIndexManager().getLastReconcileStats(repo)!;
    expect(diffStats.hydratedFromDisk).toBe(true);
    expect(diffStats.skippedUnchanged).toBe(1); // lib/math_helper.rb untouched
    expect(diffStats.parsedFiles).toBe(1); // app/models/user.rb re-parsed
    expect(diffStats.evictedFiles).toBe(1); // app/models/legacy.rb evicted
    const idx3 = mgr3.getSymbolIndexManager().getProjectIndex(repo);
    expect(idx3.byName.get("reconciled_v2") ?? []).toHaveLength(1);
    expect(idx3.byName.get("LegacyModel") ?? []).toHaveLength(0);

    // rebuildSymbolIndex deletes old cache, bumps generation, and re-scans from scratch
    await mgr3.rebuildSymbolIndex();
    await mgr3.getSymbolIndexManager().flushDiskCache(repo);
    const rebuildStats = mgr3.getSymbolIndexManager().getLastReconcileStats(repo)!;
    expect(rebuildStats.hydratedFromDisk).toBe(false);
    expect(rebuildStats.parsedFiles).toBe(2);
    mgr3.dispose();

    // Session 4: Corrupt JSON and schema/version mismatch discard cleanly and re-scan
    writeFileSync(snapshotPath, "{ not valid json !!!", "utf8");
    const mgr4 = new WorkspaceManager(undefined, {
      symbolIndexOptions: { storagePath: storageDir },
    });
    await mgr4.getSymbolIndexManager().ensureProjectIndexed(repo, undefined, {
      foreground: true,
    });
    await mgr4.getSymbolIndexManager().waitForReconciliation(repo);
    expect(mgr4.getSymbolIndexManager().getLastReconcileStats(repo)?.hydratedFromDisk).toBe(false);
    expect(mgr4.getSymbolIndexManager().getProjectIndex(repo).byName.get("reconciled_v2") ?? []).toHaveLength(1);
    mgr4.dispose();

    writeFileSync(
      snapshotPath,
      JSON.stringify({
        schemaVersion: 999,
        prismcopVersion: "0.0.1",
        projectRoot: repo,
        files: {},
      }),
      "utf8"
    );
    const mgr5 = new WorkspaceManager(undefined, {
      symbolIndexOptions: { storagePath: storageDir },
    });
    await mgr5.getSymbolIndexManager().ensureProjectIndexed(repo, undefined, {
      foreground: true,
    });
    await mgr5.getSymbolIndexManager().waitForReconciliation(repo);
    expect(mgr5.getSymbolIndexManager().getLastReconcileStats(repo)?.hydratedFromDisk).toBe(false);
    mgr5.dispose();
  });

  it("loads hover doc comments lazily from open dirty buffers first and falls back to disk for closed files", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/models/invoice.rb": [
        "# frozen_string_literal: true",
        "",
        "# Disk doc for Invoice.",
        "# ```ruby",
        "# Invoice.issue",
        "class Invoice",
        "  def self.issue",
        "    true",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/services/runner.rb": "Invoice.issue\n",
    });

    const invoiceAbs = path.join(repo, "app/models/invoice.rb");
    const runnerAbs = path.join(repo, "app/services/runner.rb");
    const invoiceUri = pathToFileURL(invoiceAbs).href;
    const runnerUri = pathToFileURL(runnerAbs).href;

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(repo).href]);

    // 1. Hover on closed file reads disk lazily & auto-closes unclosed ```ruby fence
    const diskHover = await manager.getHover(
      runnerUri,
      { line: 0, character: 2 },
      { version: 1, text: "Invoice.issue\n" }
    );
    const diskMd = (diskHover!.contents as { value: string }).value;
    expect(diskMd).toContain("Disk doc for Invoice.");
    expect(diskMd).toMatch(/Invoice\.issue\n```\n\n---\n\nDefined in \[/);
    expect(diskMd).toContain("· *PrismCop*");

    // 2. Open dirty edit on invoice.rb -> hover reads live unsaved doc comment without saving
    const dirtyInvoice = [
      "# Unsaved live doc comment!",
      "class Invoice",
      "  def self.issue",
      "    true",
      "  end",
      "end",
      "",
    ].join("\n");
    await manager.indexOpenDocument(invoiceUri, { version: 2, text: dirtyInvoice });

    const liveHover = await manager.getHover(
      runnerUri,
      { line: 0, character: 2 },
      { version: 1, text: "Invoice.issue\n" },
      (u) => (u === invoiceUri ? dirtyInvoice : undefined)
    );
    const liveMd = (liveHover!.contents as { value: string }).value;
    expect(liveMd).toContain("Unsaved live doc comment!");
    expect(liveMd).not.toContain("Disk doc for Invoice.");
  });

  it("skips *_spec.rb and *_test.rb by default (indexTests: false) while keeping spec/support & test/support helpers indexed and open specs navigable", async () => {
    expect(isSkippedTestFile("spec/models/user_spec.rb", false)).toBe(true);
    expect(isSkippedTestFile("test/models/user_test.rb", false)).toBe(true);
    expect(isSkippedTestFile("spec/support/auth_helper.rb", false)).toBe(false);
    expect(isSkippedTestFile("test/support/factory_helper.rb", false)).toBe(false);
    expect(isSkippedTestFile("spec/spec_helper.rb", false)).toBe(false);
    expect(isSkippedTestFile("spec/rails_helper.rb", false)).toBe(false);
    expect(isSkippedTestFile("test/test_helper.rb", false)).toBe(false);
    expect(isSkippedTestFile("spec/models/user_spec.rb", true)).toBe(false);

    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/models/account.rb": "class Account\n  def active?; true; end\nend\n",
      "spec/spec_helper.rb": "module SpecBootHelper; end\n",
      "spec/support/auth_helper.rb": "module AuthTestHelper; end\n",
      "test/test_helper.rb": "module TestBootHelper; end\n",
      "spec/models/account_spec.rb": [
        "class AccountSpecHelper",
        "  def check",
        "    Account.new.active?",
        "  end",
        "end",
        "",
      ].join("\n"),
      "test/models/account_test.rb": "class AccountUnitTest; end\n",
    });

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(repo).href]);

    const accountUri = pathToFileURL(path.join(repo, "app/models/account.rb")).href;
    await manager.getDefinition(
      accountUri,
      { line: 0, character: 7 },
      { version: 1, text: "class Account\n  def active?; true; end\nend\n" }
    );

    const idx = manager.getSymbolIndexManager().getProjectIndex(repo);
    expect(idx.byName.get("Account") ?? []).toHaveLength(1);
    expect(idx.byName.get("SpecBootHelper") ?? []).toHaveLength(1);
    expect(idx.byName.get("AuthTestHelper") ?? []).toHaveLength(1);
    expect(idx.byName.get("TestBootHelper") ?? []).toHaveLength(1);
    expect(idx.byName.get("AccountSpecHelper") ?? []).toHaveLength(0);
    expect(idx.byName.get("AccountUnitTest") ?? []).toHaveLength(0);

    // Open spec tab STILL jumps cleanly into app/models/account.rb
    const specAbs = path.join(repo, "spec/models/account_spec.rb");
    const specText = readFileSync(specAbs, "utf8");
    const defFromSpec = await manager.getDefinition(
      pathToFileURL(specAbs).href,
      { line: 2, character: 6 },
      { version: 1, text: specText }
    );
    expect(defFromSpec).toHaveLength(1);
    expect(defFromSpec![0]!.targetUri).toContain("app/models/account.rb");

    // Opt in via navigationIndexTests: true -> spec/test files get indexed
    manager.updateSettings({ navigationIndexTests: true });
    await manager.getSymbolIndexManager().ensureProjectIndexed(repo, undefined, {
      indexTests: true,
      foreground: true,
    });
    await manager.getSymbolIndexManager().waitForReconciliation(repo);
    expect(idx.byName.get("AccountSpecHelper") ?? []).toHaveLength(1);
    expect(idx.byName.get("AccountUnitTest") ?? []).toHaveLength(1);

    // Flipping back to false + pruning evicts closed test files cleanly
    manager.updateSettings({ navigationIndexTests: false });
    manager.pruneExcludedIndexedFiles();
    expect(idx.byName.get("AccountUnitTest") ?? []).toHaveLength(0);
    expect(idx.byName.get("AuthTestHelper") ?? []).toHaveLength(1);
  });

  it("prioritizes app/ and lib/, coalesces watcher bursts, pauses background slices on typing, and enforces 3-project LRU + 15-min idle RAM eviction with disk re-hydration", async () => {
    // 1. Priority ordering: app/ and lib/ before config/ and db/ before misc
    const sorted = sortFilesByPriority([
      { filePath: "/r/spec/support/a.rb", relativePath: "spec/support/a.rb" },
      { filePath: "/r/db/seeds.rb", relativePath: "db/seeds.rb" },
      { filePath: "/r/lib/util.rb", relativePath: "lib/util.rb" },
      { filePath: "/r/config/routes.rb", relativePath: "config/routes.rb" },
      { filePath: "/r/app/models/a.rb", relativePath: "app/models/a.rb" },
    ]);
    expect(sorted.map((f) => f.relativePath)).toEqual([
      "app/models/a.rb",
      "lib/util.rb",
      "config/routes.rb",
      "db/seeds.rb",
      "spec/support/a.rb",
    ]);

    // 2. Watcher burst coalescing (10 rapid changes collapse cleanly)
    const storageDir = createTempTree({});
    const parent = createTempTree({
      "p1/.ruby-version": "3.3.0\n",
      "p1/app/models/m1.rb": "class M1; end\n",
      "p2/.ruby-version": "3.3.0\n",
      "p2/app/models/m2.rb": "class M2; end\n",
      "p3/.ruby-version": "3.3.0\n",
      "p3/app/models/m3.rb": "class M3; end\n",
      "p4/.ruby-version": "3.3.0\n",
      "p4/app/models/m4.rb": "class M4; end\n",
    });

    const p1 = path.join(parent, "p1");
    const p2 = path.join(parent, "p2");
    const p3 = path.join(parent, "p3");
    const p4 = path.join(parent, "p4");

    let fakeNow = 1_000_000;
    const manager = new WorkspaceManager(undefined, {
      symbolIndexOptions: {
        storagePath: storageDir,
        watcherCoalesceMs: 25,
        diskFlushDebounceMs: 10,
        maxHotProjects: 3,
        idleEvictMs: 15 * 60 * 1000,
        now: () => fakeNow,
      },
    });
    manager.setWorkspaceFolders([
      pathToFileURL(p1).href,
      pathToFileURL(p2).href,
      pathToFileURL(p3).href,
      pathToFileURL(p4).href,
    ]);

    const idxMgr = manager.getSymbolIndexManager();

    // Index p1, then burst 10 rapid watcher events for m1.rb
    await idxMgr.ensureProjectIndexed(p1, undefined, { foreground: true });
    await idxMgr.waitForReconciliation(p1);
    const m1Abs = path.join(p1, "app/models/m1.rb");
    const m1Uri = pathToFileURL(m1Abs).href;
    for (let i = 1; i <= 10; i++) {
      writeFileSync(m1Abs, `class M1\n  def rev_${i}; end\nend\n`, "utf8");
      manager.queueWatchedRubyFileChange(m1Uri, FileChangeType.Changed, false);
    }
    await idxMgr.flushWatchedChanges(p1);
    expect(idxMgr.getProjectIndex(p1).byName.get("rev_10") ?? []).toHaveLength(1);
    expect(idxMgr.getProjectIndex(p1).byName.get("rev_1") ?? []).toHaveLength(0);

    // 3. LRU RAM cap (max 3 hot projects): index p2, p3, then p4 -> p1 evicted to disk
    fakeNow += 1000;
    await idxMgr.ensureProjectIndexed(p2, undefined, { foreground: true });
    await idxMgr.waitForReconciliation(p2);

    fakeNow += 1000;
    await idxMgr.ensureProjectIndexed(p3, undefined, { foreground: true });
    await idxMgr.waitForReconciliation(p3);

    fakeNow += 1000;
    await idxMgr.ensureProjectIndexed(p4, undefined, { foreground: true });
    await idxMgr.waitForReconciliation(p4);

    // Automatic LRU eviction triggers as soon as project 4 exceeds maxHotProjects (3)
    await idxMgr.evictIdleProjects(p4);
    await vi.waitFor(() => {
      expect(idxMgr.hasProjectInMemory(p1)).toBe(false);
    });
    expect(idxMgr.getAllProjectIndexes().length).toBeLessThanOrEqual(3);

    // Re-accessing evicted p1 re-hydrates instantaneously from disk snapshot!
    fakeNow += 1000;
    await idxMgr.ensureProjectIndexed(p1, undefined, { foreground: true });
    expect(idxMgr.hasProjectInMemory(p1)).toBe(true);
    expect(idxMgr.getProjectIndex(p1).byName.get("rev_10") ?? []).toHaveLength(1);
    await idxMgr.waitForReconciliation(p1);
    expect(idxMgr.getLastReconcileStats(p1)?.hydratedFromDisk).toBe(true);

    // 4. 15-minute idle TTL eviction: advance clock 16 minutes and evict idle projects
    fakeNow += 16 * 60 * 1000;
    const ttlEvicted = await idxMgr.evictIdleProjects(p1);
    expect(ttlEvicted.length).toBeGreaterThanOrEqual(2);
    expect(idxMgr.hasProjectInMemory(p1)).toBe(true);
    expect(idxMgr.hasProjectInMemory(p2)).toBe(false);

    manager.dispose();

    // 5. Typing activity pause defers background scan slice cleanly
    const pauseMgr = new WorkspaceSymbolIndexManager({
      sliceBudgetMs: 0,
      sliceSleepMs: 0,
      activityPauseMs: 60,
    });
    pauseMgr.notifyUserActivity();
    const start = Date.now();
    await pauseMgr.ensureProjectIndexed(p1, undefined, { foreground: false });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(45);
    pauseMgr.dispose();
  });

  it("C1 & H1: prevents partial 1-file snapshot overwrites on clearDocument, retries transient Windows EPERM renames, and preserves diskDirty on persistent write failure", async () => {
    const storageDir = createTempTree({});
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/models/first.rb": "class FirstModel; end\n",
      "app/models/second.rb": "class SecondModel; end\n",
    });

    // 1. C1: Evict a hydrated 2-file project, then invoke clearDocument on 1 closed file -> full 2-file snapshot stays intact
    let fakeNow = 1_000_000;
    const mgr = new WorkspaceManager(undefined, {
      symbolIndexOptions: {
        storagePath: storageDir,
        diskFlushDebounceMs: 10,
        idleEvictMs: 1000,
        now: () => fakeNow,
      },
    });
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);
    const idxMgr = mgr.getSymbolIndexManager();

    await idxMgr.ensureProjectIndexed(repo, undefined, { foreground: true });
    await idxMgr.waitForReconciliation(repo);
    await idxMgr.flushDiskCache(repo);

    const snapshotPath = getIndexSnapshotPath(storageDir, repo);
    const snapBefore = JSON.parse(readFileSync(snapshotPath, "utf8")) as {
      files: Record<string, unknown>;
    };
    expect(Object.keys(snapBefore.files).sort()).toEqual([
      "app/models/first.rb",
      "app/models/second.rb",
    ]);

    // Idle-evict repo from RAM
    fakeNow += 5000;
    const evicted = await idxMgr.evictIdleProjects();
    expect(evicted).toHaveLength(1);
    expect(idxMgr.hasProjectInMemory(repo)).toBe(false);

    // Calling clearDocument on a closed file of the evicted project must NOT re-instantiate or clobber disk snapshot
    const firstAbs = path.join(repo, "app/models/first.rb");
    mgr.clearDocument(pathToFileURL(firstAbs).href);
    expect(idxMgr.hasProjectInMemory(repo)).toBe(false);

    // Even direct ad-hoc indexFileFromDisk + flushDiskCache (no scanTask) must NOT overwrite the full snapshot
    await idxMgr.indexFileFromDisk(repo, firstAbs, undefined, {
      skipIfUnchanged: false,
    });
    await idxMgr.flushDiskCache(repo);

    const snapAfter = JSON.parse(readFileSync(snapshotPath, "utf8")) as {
      files: Record<string, unknown>;
    };
    expect(Object.keys(snapAfter.files).sort()).toEqual([
      "app/models/first.rb",
      "app/models/second.rb",
    ]);
    mgr.dispose();

    // 2. H1a: Transient Windows EPERM on rename retries and succeeds
    let transientCalls = 0;
    const transientOk = await saveProjectSnapshot(
      storageDir,
      repo,
      {},
      {
        retryDelaysMs: [1, 1, 1],
        renameFn: async (oldPath, newPath) => {
          transientCalls++;
          if (transientCalls <= 2) {
            const err = Object.assign(new Error("EPERM lock"), {
              code: "EPERM",
            });
            throw err;
          }
          await rename(oldPath, newPath);
        },
      }
    );
    expect(transientOk).toBe(true);
    expect(transientCalls).toBe(3);

    // 3. H1b: Persistent EPERM failure returns false, cleans up .tmp, and restores diskDirty on WorkspaceSymbolIndexManager
    let failWrites = true;
    const failStorage = createTempTree({});
    const failMgr = new WorkspaceSymbolIndexManager({
      storagePath: failStorage,
      diskFlushDebounceMs: 5000,
      saveSnapshotOptions: {
        retryDelaysMs: [1, 1, 1],
        renameFn: async (oldPath, newPath) => {
          if (failWrites) {
            throw Object.assign(new Error("EBUSY lock"), { code: "EBUSY" });
          }
          await rename(oldPath, newPath);
        },
      },
    });
    await failMgr.ensureProjectIndexed(repo, undefined, { foreground: true });
    await failMgr.waitForReconciliation(repo);
    await failMgr.flushDiskCache(repo);

    // Failed flush must restore diskDirty so retry on shutdown/next flush succeeds, and leave zero .tmp files
    expect(failMgr.getProjectIndex(repo).isDiskDirty).toBe(true);
    const indexDir = path.join(failStorage, "index");
    const leftovers = existsSync(indexDir)
      ? readdirSync(indexDir).filter((f) => f.endsWith(".tmp"))
      : [];
    expect(leftovers).toEqual([]);

    failWrites = false;
    await failMgr.flushDiskCache(repo);
    expect(failMgr.getProjectIndex(repo).isDiskDirty).toBe(false);
    expect(existsSync(getIndexSnapshotPath(failStorage, repo))).toBe(true);
    failMgr.dispose();
  });

  it("H2, H3 & H4: pins all 4 projects in getWorkspaceSymbols, re-hydrates single-window subprojects after TTL eviction, re-reconciles on Exclude/maxFiles changes, and wakes idle sleep on foreground promotion", async () => {
    const storageDir = createTempTree({});
    const parent = createTempTree({
      "windows/p1/.prismcop.yml":
        "AllCops:\n  TargetRubyVersion: 3.3\n  Exclude:\n    - 'app/legacy/**/*'\n",
      "windows/p1/app/models/alpha.rb": "class AlphaModel; end\n",
      "windows/p1/app/legacy/hidden.rb": "class LegacyHidden; end\n",
      "windows/p2/.ruby-version": "3.3.0\n",
      "windows/p2/app/models/beta.rb": "class BetaModel; end\n",
      "windows/p3/.ruby-version": "3.3.0\n",
      "windows/p3/app/models/gamma.rb": "class GammaModel; end\n",
      "windows/p4/.ruby-version": "3.3.0\n",
      "windows/p4/app/models/delta.rb": "class DeltaModel; end\n",
    });

    const windowsDir = path.join(parent, "windows");
    const p1 = path.join(windowsDir, "p1");
    const p2 = path.join(windowsDir, "p2");
    const p3 = path.join(windowsDir, "p3");
    const p4 = path.join(windowsDir, "p4");

    // 1. H2a: 4-folder multi-root workspace (> maxHotProjects = 3) returns all 4 symbols in workspace/symbol without self-evicting p1
    let fakeNow = 2_000_000;
    const multiMgr = new WorkspaceManager(undefined, {
      symbolIndexOptions: {
        storagePath: storageDir,
        maxHotProjects: 3,
        idleEvictMs: 15 * 60 * 1000,
        diskFlushDebounceMs: 10,
        now: () => fakeNow,
      },
    });
    multiMgr.setWorkspaceFolders([
      pathToFileURL(p1).href,
      pathToFileURL(p2).href,
      pathToFileURL(p3).href,
      pathToFileURL(p4).href,
    ]);

    const allFour = await multiMgr.getWorkspaceSymbols("Model");
    const names = allFour.map((s) => s.name);
    expect(names).toContain("AlphaModel");
    expect(names).toContain("BetaModel");
    expect(names).toContain("GammaModel");
    expect(names).toContain("DeltaModel");
    multiMgr.dispose();

    // 2. H2b & H3: Single-window multi-project parent (`windows/`) with no root marker
    const singleWinStorage = createTempTree({});
    const singleMgr = new WorkspaceManager(undefined, {
      symbolIndexOptions: {
        storagePath: singleWinStorage,
        maxHotProjects: 3,
        idleEvictMs: 15 * 60 * 1000,
        diskFlushDebounceMs: 10,
        now: () => fakeNow,
      },
    });
    singleMgr.setWorkspaceFolders([pathToFileURL(windowsDir).href]);

    // Trigger indexing in p1 via a query (LegacyHidden is excluded by .prismcop.yml)
    const alphaAbs = path.join(p1, "app/models/alpha.rb");
    await singleMgr.getDefinition(
      pathToFileURL(alphaAbs).href,
      { line: 0, character: 7 },
      { version: 1, text: "class AlphaModel; end\n" }
    );
    await singleMgr.getSymbolIndexManager().waitForReconciliation(p1);
    expect(
      singleMgr.getSymbolIndexManager().getProjectIndex(p1).byName.get("LegacyHidden") ?? []
    ).toHaveLength(0);

    // Advance 16 minutes -> p1 idle-evicted from RAM; getWorkspaceSymbols STILL finds AlphaModel via knownProjectRoots
    fakeNow += 16 * 60 * 1000;
    await singleMgr.getSymbolIndexManager().evictIdleProjects();
    expect(singleMgr.getSymbolIndexManager().hasProjectInMemory(p1)).toBe(false);

    const postEvictSyms = await singleMgr.getWorkspaceSymbols("Alpha");
    expect(postEvictSyms.some((s) => s.name === "AlphaModel")).toBe(true);

    // H3a: Remove `app/legacy/**/*` from p1/.prismcop.yml -> triggerBackgroundIndexForWorkspaceFolders re-reconciles p1
    writeFileSync(
      path.join(p1, ".prismcop.yml"),
      "AllCops:\n  TargetRubyVersion: 3.3\n",
      "utf8"
    );
    singleMgr.invalidateConfigForUri(pathToFileURL(path.join(p1, ".prismcop.yml")).href);
    singleMgr.triggerBackgroundIndexForWorkspaceFolders();
    await singleMgr.getSymbolIndexManager().waitForReconciliation(p1);
    expect(
      singleMgr.getSymbolIndexManager().getProjectIndex(p1).byName.get("LegacyHidden") ?? []
    ).toHaveLength(1);

    // H3b: Increasing maxFiles from 1 -> 10 re-reconciles previously capped files
    const capMgr = new WorkspaceSymbolIndexManager();
    await capMgr.ensureProjectIndexed(p1, undefined, { maxFiles: 1, foreground: true });
    await capMgr.waitForReconciliation(p1);
    expect(capMgr.getProjectIndex(p1).fileCount).toBe(1);

    await capMgr.ensureProjectIndexed(p1, undefined, { maxFiles: 10, foreground: true });
    await capMgr.waitForReconciliation(p1);
    expect(capMgr.getProjectIndex(p1).fileCount).toBe(2);
    capMgr.dispose();
    singleMgr.dispose();

    // 3. H4: Foreground promotion interrupts an active 5000ms waitForUserIdle sleep immediately
    const wakeMgr = new WorkspaceSymbolIndexManager({
      sliceBudgetMs: 0,
      sliceSleepMs: 0,
      activityPauseMs: 5000,
    });
    wakeMgr.notifyUserActivity();
    const bgPromise = wakeMgr.ensureProjectIndexed(p1, undefined, {
      foreground: false,
    });
    // Allow background scan to enter interruptibleSleep(5000)
    await new Promise((r) => setTimeout(r, 20));
    const fgStart = Date.now();
    await wakeMgr.ensureProjectIndexed(p1, undefined, { foreground: true });
    const fgElapsed = Date.now() - fgStart;
    expect(fgElapsed).toBeLessThan(1000);
    await bgPromise;
    wakeMgr.dispose();
  });

  it("M1, M3, M4 & M6: Windows %3A hover lookup, rapid open->close guard, strict snapshot enum/array validation, watcher Create->Change->Delete / Delete->Create, Windows snapshot hydration, unwritable storagePath & warm-boot exclusion pruning", async () => {
    // 1. M1: Windows percent-encoded `file:///c%3A/...` open buffer lookup on hover
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/models/item.rb": "# Disk item doc.\nclass Item; end\n",
      "app/services/use_item.rb": "Item.new\n",
    });
    const itemAbs = path.join(repo, "app/models/item.rb");
    const useItemAbs = path.join(repo, "app/services/use_item.rb");
    const mgr = new WorkspaceManager();
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    const receivedArgs: Array<{ uri: string; filePath: string }> = [];
    const hoverWin = await mgr.getHover(
      pathToFileURL(useItemAbs).href,
      { line: 0, character: 2 },
      { version: 1, text: "Item.new\n" },
      (targetUri, targetFilePath) => {
        receivedArgs.push({ uri: targetUri, filePath: targetFilePath });
        // Simulate Windows case/encoding mismatch on targetUri while matching by filePath
        if (targetFilePath === itemAbs) {
          return "# Live Windows open-buffer doc!\nclass Item; end\n";
        }
        return undefined;
      }
    );
    expect(receivedArgs).toHaveLength(1);
    expect((hoverWin!.contents as { value: string }).value).toContain(
      "Live Windows open-buffer doc!"
    );

    // 2. M3: Rapid open -> close during indexOpenDocument leaves zero ghost symbols in RAM
    const ephemeralAbs = path.join(repo, "app/models/ephemeral_never_saved.rb");
    const ephemeralUri = pathToFileURL(ephemeralAbs).href;
    const openPromise = mgr.indexOpenDocument(ephemeralUri, {
      version: 1,
      text: "class EphemeralGhost; end\n",
    });
    mgr.clearDocument(ephemeralUri);
    await openPromise;
    expect(
      mgr.getSymbolIndexManager().getProjectIndex(repo).byName.get("EphemeralGhost") ?? []
    ).toHaveLength(0);

    // 3. M4: Corrupt enum values (invalid kind/visibility) or non-string mixins/includes are rejected & deleted
    const m4Storage = createTempTree({});
    const snapPath = getIndexSnapshotPath(m4Storage, repo);
    mkdirSync(path.dirname(snapPath), { recursive: true });

    const baseSymbol = {
      name: "Item",
      qualifiedName: "Item",
      containerName: "",
      kind: "class" as const,
      visibility: "public" as const,
      signature: "class Item",
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
      selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 10 } },
    };

    // 3a. Invalid kind
    writeFileSync(
      snapPath,
      JSON.stringify({
        schemaVersion: INDEX_CACHE_SCHEMA_VERSION,
        prismcopVersion: INDEX_CACHE_PRISMCOP_VERSION,
        projectRoot: repo,
        files: {
          "app/models/item.rb": {
            mtimeMs: 1,
            size: 10,
            symbols: [{ ...baseSymbol, kind: "bogus_kind" }],
            classes: [],
            refs: [],
          },
        },
      }),
      "utf8"
    );
    expect(await loadProjectSnapshot(m4Storage, repo)).toBeNull();
    expect(existsSync(snapPath)).toBe(false);

    // 3b. Invalid visibility
    writeFileSync(
      snapPath,
      JSON.stringify({
        schemaVersion: INDEX_CACHE_SCHEMA_VERSION,
        prismcopVersion: INDEX_CACHE_PRISMCOP_VERSION,
        projectRoot: repo,
        files: {
          "app/models/item.rb": {
            mtimeMs: 1,
            size: 10,
            symbols: [{ ...baseSymbol, visibility: "secret" }],
            classes: [],
            refs: [],
          },
        },
      }),
      "utf8"
    );
    expect(await loadProjectSnapshot(m4Storage, repo)).toBeNull();

    // 3c. Non-string entry in mixins
    writeFileSync(
      snapPath,
      JSON.stringify({
        schemaVersion: INDEX_CACHE_SCHEMA_VERSION,
        prismcopVersion: INDEX_CACHE_PRISMCOP_VERSION,
        projectRoot: repo,
        files: {
          "app/models/item.rb": {
            mtimeMs: 1,
            size: 10,
            symbols: [{ ...baseSymbol, mixins: ["Auditable", 123] }],
            classes: [],
            refs: [],
          },
        },
      }),
      "utf8"
    );
    expect(await loadProjectSnapshot(m4Storage, repo)).toBeNull();

    // 4. M6a: Watcher burst Create -> Change -> Delete (absent) and Delete -> Create (indexed)
    const transientAbs = path.join(repo, "app/models/transient.rb");
    const transientUri = pathToFileURL(transientAbs).href;
    writeFileSync(transientAbs, "class TransientV1; end\n", "utf8");
    mgr.queueWatchedRubyFileChange(transientUri, FileChangeType.Created, false);
    writeFileSync(transientAbs, "class TransientV2; end\n", "utf8");
    mgr.queueWatchedRubyFileChange(transientUri, FileChangeType.Changed, false);
    unlinkSync(transientAbs);
    mgr.queueWatchedRubyFileChange(transientUri, FileChangeType.Deleted, false);
    await mgr.getSymbolIndexManager().flushWatchedChanges(repo);
    expect(
      mgr.getSymbolIndexManager().getProjectIndex(repo).byName.get("TransientV2") ?? []
    ).toHaveLength(0);

    // Delete -> Create sequence resolves to final Created state
    mgr.queueWatchedRubyFileChange(transientUri, FileChangeType.Deleted, false);
    writeFileSync(transientAbs, "class TransientReborn; end\n", "utf8");
    mgr.queueWatchedRubyFileChange(transientUri, FileChangeType.Created, false);
    await mgr.getSymbolIndexManager().flushWatchedChanges(repo);
    expect(
      mgr.getSymbolIndexManager().getProjectIndex(repo).byName.get("TransientReborn") ?? []
    ).toHaveLength(1);
    mgr.dispose();

    // 5. M6b: Windows drive-letter `projectRoot` snapshot save/hydrate round-trip
    const winStorage = createTempTree({});
    const winRoot = "C:\\windows\\project1";
    const savedWin = await saveProjectSnapshot(winStorage, winRoot, {
      "app/models/order.rb": {
        mtimeMs: 12345,
        size: 42,
        symbols: [
          {
            ...baseSymbol,
            name: "Order",
            qualifiedName: "Order",
            signature: "class Order",
          },
        ],
        classes: [
          {
            qualifiedName: "Order",
            name: "Order",
            kind: "class",
            includes: [],
            extends: [],
            prepends: [],
          },
        ],
        refs: [],
      },
    });
    expect(savedWin).toBe(true);
    const hydratedWin = await loadProjectSnapshot(winStorage, winRoot);
    expect(hydratedWin).not.toBeNull();
    expect(hydratedWin!.files).toHaveLength(1);
    expect(hydratedWin!.files[0]!.symbols[0]!.uri).toBe(
      "file:///C:/windows/project1/app/models/order.rb"
    );
    expect(hydratedWin!.files[0]!.relativePath).toBe("app/models/order.rb");

    // 6. M6c: Unwritable storagePath (existing regular file) falls back cleanly to in-memory indexing
    const blockingFileDir = createTempTree({ "not_a_dir": "occupied" });
    const unwritableStorage = path.join(blockingFileDir, "not_a_dir");
    const fallbackMgr = new WorkspaceManager(undefined, {
      symbolIndexOptions: { storagePath: unwritableStorage, diskFlushDebounceMs: 5 },
    });
    fallbackMgr.setWorkspaceFolders([pathToFileURL(repo).href]);
    const defFallback = await fallbackMgr.getDefinition(
      pathToFileURL(useItemAbs).href,
      { line: 0, character: 2 },
      { version: 1, text: "Item.new\n" }
    );
    expect(defFallback).toHaveLength(1);
    await expect(
      fallbackMgr.getSymbolIndexManager().flushDiskCache(repo)
    ).resolves.toBeUndefined();
    fallbackMgr.dispose();

    // 7. M6d: Warm-boot hydration prunes snapshot entries excluded via AllCops.Exclude or indexTests: false while closed
    const pruneStorage = createTempTree({});
    const pruneRepo = createTempTree({
      ".prismcop.yml": "AllCops:\n  TargetRubyVersion: 3.3\n",
      "app/models/keep.rb": "class KeepAlive; end\n",
      "app/generated/gen.rb": "class GeneratedCode; end\n",
      "spec/models/keep_spec.rb": "class KeepSpecHelper; end\n",
    });

    // Session 1: index with indexTests: true and no Exclude
    const s1 = new WorkspaceManager(undefined, {
      symbolIndexOptions: { storagePath: pruneStorage, diskFlushDebounceMs: 5 },
    });
    s1.setWorkspaceFolders([pathToFileURL(pruneRepo).href]);
    s1.updateSettings({ navigationIndexTests: true });
    await s1.getSymbolIndexManager().ensureProjectIndexed(pruneRepo, undefined, {
      indexTests: true,
      foreground: true,
    });
    await s1.getSymbolIndexManager().waitForReconciliation(pruneRepo);
    await s1.getSymbolIndexManager().flushDiskCache(pruneRepo);
    s1.dispose();

    // Between sessions: add AllCops.Exclude for app/generated/** and restore default indexTests: false
    writeFileSync(
      path.join(pruneRepo, ".prismcop.yml"),
      "AllCops:\n  TargetRubyVersion: 3.3\n  Exclude:\n    - 'app/generated/**/*'\n",
      "utf8"
    );

    const s2 = new WorkspaceManager(undefined, {
      symbolIndexOptions: { storagePath: pruneStorage, diskFlushDebounceMs: 5 },
    });
    s2.setWorkspaceFolders([pathToFileURL(pruneRepo).href]);
    const keepUri = pathToFileURL(path.join(pruneRepo, "app/models/keep.rb")).href;
    await s2.getDefinition(
      keepUri,
      { line: 0, character: 7 },
      { version: 1, text: "class KeepAlive; end\n" }
    );
    // Pruned immediately during warm-boot hydration!
    const s2Idx = s2.getSymbolIndexManager().getProjectIndex(pruneRepo);
    expect(s2Idx.byName.get("KeepAlive") ?? []).toHaveLength(1);
    expect(s2Idx.byName.get("GeneratedCode") ?? []).toHaveLength(0);
    expect(s2Idx.byName.get("KeepSpecHelper") ?? []).toHaveLength(0);
    await s2.getSymbolIndexManager().waitForReconciliation(pruneRepo);
    expect(s2.getSymbolIndexManager().getLastReconcileStats(pruneRepo)?.hydratedFromDisk).toBe(true);
    s2.dispose();
  });
});

describe("v0.3.4 Symbol Hover & Diagnostic UI Polish", () => {
  it("renders lazy dedented source body previews for undocumented methods (capped at 6 lines / 320 chars, widened fences, open buffer edits) and omits preview when documented", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "app/services/calculator.rb": [
        "module Billing",
        "  class Calculator",
        "    # Computes the final total.",
        "    # @author Raynald Serenas",
        "    # @param subtotal [Integer] base amount in cents",
        "    # @return [Integer] total with tax",
        "    def total_with_tax(subtotal)",
        "      subtotal + compute_tax(subtotal)",
        "    end",
        "",
        "    private",
        "",
        "    def compute_tax(amount)",
        "      rate = 0.1",
        "      tax = amount * rate",
        "      rounded = tax.round",
        "      adjusted = rounded + 1",
        "      capped = [adjusted, 100].min",
        "      capped",
        "    end",
        "",
        "    def fenced_body",
        '      "```ruby```"',
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/services/caller.rb": [
        "class Caller",
        "  def run",
        "    calc = Billing::Calculator.new",
        "    calc.total_with_tax(100)",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const calcAbs = path.join(repo, "app/services/calculator.rb");
    const calcUri = pathToFileURL(calcAbs).href;
    const calcText = readFileSync(calcAbs, "utf8");
    const callerAbs = path.join(repo, "app/services/caller.rb");
    const callerUri = pathToFileURL(callerAbs).href;
    const callerText = readFileSync(callerAbs, "utf8");

    const mgr = new WorkspaceManager();
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    // 1. Documented method: YARD tags formatted on separate lines with `---` separators, NO source preview, `*PrismCop*` footer
    const docHover = await mgr.getHover(
      callerUri,
      { line: 3, character: 12 },
      { version: 1, text: callerText }
    );
    const docMd = (docHover!.contents as { value: string }).value;
    expect(docMd).toContain("```ruby\ndef total_with_tax(subtotal)\n```");
    expect(docMd).toContain("---\n\nComputes the final total.");
    expect(docMd).toContain("**@author** Raynald Serenas");
    expect(docMd).toContain("**@param** `subtotal` [Integer] base amount in cents");
    expect(docMd).toContain("**@return** [Integer] total with tax");
    expect(docMd).not.toContain("subtotal + compute_tax(subtotal)");
    expect(docMd).toContain(
      "· `F12` Definition · `Shift+F12` References · *PrismCop*"
    );

    // 2. Undocumented private method (>6 lines): visibility badge (`private`), dedented 6-line preview ending with `# ...`, `*PrismCop*` footer
    const privHover = await mgr.getHover(
      calcUri,
      { line: 7, character: 20 }, // `compute_tax` call inside `total_with_tax`
      { version: 1, text: calcText }
    );
    const privMd = (privHover!.contents as { value: string }).value;
    expect(privMd).toContain("_Instance Method_ (`private`) in `Billing::Calculator`");
    expect(privMd).toContain(
      "---\n\n```ruby\ndef compute_tax(amount)\n  rate = 0.1\n  tax = amount * rate\n  rounded = tax.round\n  adjusted = rounded + 1\n# ...\n```"
    );
    expect(privMd).toContain("· *PrismCop*");

    // 3. Undocumented method whose body contains triple backticks widens outer fence to 4 backticks
    const fenceHover = await mgr.getHover(
      calcUri,
      { line: 21, character: 10 }, // `def fenced_body`
      { version: 1, text: calcText }
    );
    const fenceMd = (fenceHover!.contents as { value: string }).value;
    expect(fenceMd).toContain('````ruby\ndef fenced_body\n  "```ruby```"\nend\n````');

    // 4. Open dirty buffer update reflects immediately in lazy source preview
    const dirtyCalcText = calcText.replace("rate = 0.1", "rate = 0.25");
    const dirtyPrivHover = await mgr.getHover(
      calcUri,
      { line: 7, character: 20 },
      { version: 2, text: dirtyCalcText }
    );
    expect((dirtyPrivHover!.contents as { value: string }).value).toContain(
      "rate = 0.25"
    );

    // 5. Direct `extractSourcePreview` 320-char cap check
    const longLine = `    x = "${"a".repeat(400)}"`;
    const longPreview = extractSourcePreview(`  def huge\n${longLine}\n  end\n`, {
      start: { line: 0, character: 0 },
      end: { line: 2, character: 5 },
    });
    expect(longPreview).toBeDefined();
    expect(longPreview!.length).toBeLessThanOrEqual(320);
    expect(longPreview!.endsWith("# ...")).toBe(true);

    // 6. Direct `formatDocMarkdown` check leaves fenced code blocks untouched
    const formatted = formatDocMarkdown(
      "Summary line.\n@param user [User] owner\n@return [Boolean] ok\n```ruby\n@param_not_a_tag = 1\n```"
    );
    expect(formatted).toContain("**@param** `user` [User] owner  \n**@return** [Boolean] ok");
    expect(formatted).toContain("@param_not_a_tag = 1");

    mgr.dispose();
  });

  it("formats multi-definition hover with disambiguation header, deterministic path priority (models -> presenters -> services), clickable qualified links, and PrismCop footer", async () => {
    const repo = createTempTree({
      ".ruby-version": "3.3.0\n",
      "lib/tenant_misc.rb": "class TenantMisc\n  attr_reader :subdomain\nend\n",
      "app/controllers/tenants_controller.rb":
        "class TenantsController\n  def subdomain\n    'ctrl'\n  end\nend\n",
      "app/services/subdomain_service.rb":
        "class SubdomainService\n  def subdomain\n    'svc'\n  end\nend\n",
      "app/presenters/account_presenter.rb":
        "class AccountPresenter\n  attr_reader :subdomain\nend\n",
      "app/models/account.rb":
        "class Account\n  attr_reader :subdomain\nend\n",
      "app/jobs/sync_job.rb":
        "class SyncJob\n  def subdomain\n    'job'\n  end\nend\n",
      "app/helpers/url_helper.rb":
        "module UrlHelper\n  def build(obj)\n    obj.subdomain\n  end\nend\n",
    });

    const helperAbs = path.join(repo, "app/helpers/url_helper.rb");
    const helperUri = pathToFileURL(helperAbs).href;
    const helperText = readFileSync(helperAbs, "utf8");

    const mgr = new WorkspaceManager();
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);

    const hover = await mgr.getHover(
      helperUri,
      { line: 2, character: 10 },
      { version: 1, text: helperText }
    );
    const md = (hover!.contents as { value: string }).value;
    expect(md).toContain(
      "```ruby\n#subdomain (6 definitions — receiver type unknown)\n```"
    );

    // Deterministic priority order: app/models -> app/presenters -> app/services -> app/controllers -> lib
    const modelIdx = md.indexOf("[`Account#subdomain`](");
    const presenterIdx = md.indexOf("[`AccountPresenter#subdomain`](");
    const serviceIdx = md.indexOf("[`SubdomainService#subdomain`](");
    const controllerIdx = md.indexOf("[`TenantsController#subdomain`](");
    const libIdx = md.indexOf("[`TenantMisc#subdomain`](");
    expect(modelIdx).toBeGreaterThan(-1);
    expect(presenterIdx).toBeGreaterThan(modelIdx);
    expect(serviceIdx).toBeGreaterThan(presenterIdx);
    expect(controllerIdx).toBeGreaterThan(serviceIdx);
    expect(libIdx).toBeGreaterThan(controllerIdx);
    expect(md).toContain("— app/presenters/account_presenter.rb:2");
    expect(md).toContain(
      "*+1 more — press `F12` to peek all or `Shift+F12` for references · PrismCop*"
    );

    mgr.dispose();
  });

  it("emits actionable Problem — Fix diagnostic messages for Style/RedundantReturn, Lint/Debugger, Lint/EmptyEnsure, Lint/FloatComparison, and Performance/* cops", async () => {
    const engine = new LintEngine(ALL_RULES);
    const config = {
      targetRubyVersion: 3.3,
      targetRailsVersion: 7.1,
      excludePatterns: [],
      disabledRules: new Set<string>(),
      severityOverrides: new Map(),
    };

    const code = [
      "# frozen_string_literal: true",
      "def sample(items, x)",
      "  binding.pry",
      "  items.select { |i| i > 0 }.first",
      "  items.select { |i| i > 0 }.count",
      "  items.map { |i| [i] }.flatten(1)",
      "  x == 0.1",
      "  begin",
      "    1",
      "  ensure",
      "  end",
      "  return x",
      "end",
      "",
    ].join("\n");

    const res = await engine.lint(code, "/repo/app/services/sample.rb", config, "/repo");
    const byCode = new Map(res.offenses.map((o) => [o.code, o.message]));

    expect(byCode.get("Style/RedundantReturn")).toBe(
      "Redundant `return` — Ruby implicitly returns the last evaluated expression; remove `return`."
    );
    expect(byCode.get("Lint/Debugger")).toBe(
      "Debugger call `binding.pry` — remove debug breakpoints before committing."
    );
    expect(byCode.get("Lint/EmptyEnsure")).toBe(
      "Empty `ensure` block — remove the empty `ensure` clause or add cleanup logic."
    );
    expect(byCode.get("Lint/FloatComparison")).toContain(
      "compare within a tolerance using `(a - b).abs < Float::EPSILON` or `.round`"
    );
    expect(byCode.get("Performance/Detect")).toBe(
      "Use `detect` instead of `select.first` to stop iterating on the first match."
    );
    expect(byCode.get("Performance/Count")).toBe(
      "Use `count` instead of `select.count` to avoid allocating an intermediate array."
    );
    expect(byCode.get("Performance/FlatMap")).toBe(
      "Use `flat_map` instead of `map.flatten(1)` to avoid intermediate array allocation."
    );
  });
});
