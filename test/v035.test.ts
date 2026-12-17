import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { FileChangeType } from "vscode-languageserver/node";
import { runCli } from "../cli/src/index.js";
import {
  clearRailsVersionCacheForTests,
  loadWorkspaceConfig,
  resolveTargetRailsVersionParts,
} from "../server/src/config.js";
import { LintEngine } from "../server/src/engine.js";
import { applyFixes } from "../server/src/fixer.js";
import {
  getIndexSnapshotPath,
  INDEX_CACHE_PRISMCOP_VERSION,
  INDEX_CACHE_SCHEMA_VERSION,
  loadProjectSnapshot,
} from "../server/src/navigation/diskCache.js";
import { extractSourcePreview } from "../server/src/navigation/extractor.js";
import { formatDocMarkdown } from "../server/src/navigation/providers.js";
import { parseProjectRoutes } from "../server/src/navigation/routesParser.js";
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
  const dir = mkdtempSync(path.join(os.tmpdir(), "prismcop-v035-"));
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

describe("v0.3.5 Section 1: Rails config/routes.rb Parsing & Route Helper Navigation", () => {
  it("parses resources, resource, nested resources, member/collection, namespace, scope, HTTP verbs, root, and draw(...) with cycle & traversal guards", async () => {
    const repo = createTempTree({
      "Gemfile": 'gem "rails", "~> 7.1"\n',
      "secret.rb": 'get "/leaked", to: "leaked#index", as: :leaked_secret\n',
      "config/routes.rb": [
        "Rails.application.routes.draw do",
        '  root "home#index"',
        "",
        "  resources :orders, only: [:index, :show, :edit] do",
        "    member do",
        "      post :cancel",
        "    end",
        "    collection do",
        "      get :export",
        "    end",
        "    resources :line_items, only: [:create]",
        "  end",
        "",
        "  resource :profile, except: [:destroy]",
        "",
        "  namespace :admin do",
        "    resources :orders, only: [:index, :edit]",
        "  end",
        "",
        '  scope module: :api, path: "/v5", as: :api_v5 do',
        "    resources :attachments, only: [:show]",
        "  end",
        "",
        '  get "/health" => "health#show", as: :health_check',
        "  match \"/webhook\", to: \"webhooks#receive\", via: [:get, :post], as: :webhook",
        "",
        "  draw(:billing)",
        '  draw("../../secret")',
        "end",
        "",
      ].join("\n"),
      "config/routes/billing.rb": [
        "namespace :billing do",
        "  get :summary, to: 'reports#summary'",
        "end",
        "draw(:billing_cycle_a)",
        "",
      ].join("\n"),
      "config/routes/billing_cycle_a.rb": [
        "draw(:billing_cycle_b)",
        'get "/cycle_a", to: "cycles#a", as: :cycle_a',
        "",
      ].join("\n"),
      "config/routes/billing_cycle_b.rb": [
        "draw(:billing_cycle_a)",
        'get "/cycle_b", to: "cycles#b", as: :cycle_b',
        "",
      ].join("\n"),
    });

    // Symlink outside `config/routes/` must be rejected
    try {
      symlinkSync(
        path.join(repo, "secret.rb"),
        path.join(repo, "config/routes/escape_link.rb")
      );
      const orig = readFileSync(path.join(repo, "config/routes.rb"), "utf8");
      writeFileSync(
        path.join(repo, "config/routes.rb"),
        orig.replace("end\n", "  draw(:escape_link)\nend\n"),
        "utf8"
      );
    } catch {
      // Ignore platforms without symlink permissions
    }

    const parsed = await parseProjectRoutes(repo);
    expect(parsed).not.toBeNull();
    const byHelper = new Map<string, (typeof parsed) extends null ? never : NonNullable<typeof parsed>["routes"][number][]>();
    for (const r of parsed!.routes) {
      const list = byHelper.get(r.helperBase) ?? [];
      list.push(r);
      byHelper.set(r.helperBase, list);
    }

    // root
    expect(byHelper.get("root")?.[0]).toMatchObject({
      verbs: ["GET"],
      pathPattern: "/",
      controller: "home",
      action: "index",
      relativePath: "config/routes.rb",
      line: 1,
    });

    // resources :orders (only: [:index, :show, :edit])
    expect(byHelper.get("orders")?.[0]).toMatchObject({
      verbs: ["GET"],
      pathPattern: "/orders",
      controller: "orders",
      action: "index",
    });
    expect(byHelper.get("order")?.[0]).toMatchObject({
      verbs: ["GET"],
      pathPattern: "/orders/:id",
      controller: "orders",
      action: "show",
    });
    expect(byHelper.get("edit_order")?.[0]).toMatchObject({
      verbs: ["GET"],
      pathPattern: "/orders/:id/edit",
      controller: "orders",
      action: "edit",
    });
    expect(byHelper.has("new_order")).toBe(false);

    // member / collection / nested resource
    expect(byHelper.get("cancel_order")?.[0]).toMatchObject({
      verbs: ["POST"],
      pathPattern: "/orders/:id/cancel",
      controller: "orders",
      action: "cancel",
    });
    expect(byHelper.get("export_orders")?.[0]).toMatchObject({
      verbs: ["GET"],
      pathPattern: "/orders/export",
      controller: "orders",
      action: "export",
    });
    expect(byHelper.get("order_line_items")?.[0]).toMatchObject({
      verbs: ["POST"],
      pathPattern: "/orders/:order_id/line_items",
      controller: "line_items",
      action: "create",
    });

    // singular resource :profile
    expect(byHelper.get("new_profile")?.[0]).toMatchObject({
      verbs: ["GET"],
      pathPattern: "/profile/new",
      controller: "profiles",
      action: "new",
    });
    expect(byHelper.get("profile")?.[0]).toMatchObject({
      pathPattern: "/profile",
      controller: "profiles",
      action: "show",
    });
    expect(byHelper.get("profile")?.[0]?.verbs).not.toContain("DELETE");

    // namespace :admin
    expect(byHelper.get("edit_admin_order")?.[0]).toMatchObject({
      verbs: ["GET"],
      pathPattern: "/admin/orders/:id/edit",
      controller: "admin/orders",
      action: "edit",
    });

    // scope module: :api, path: "/v5", as: :api_v5
    expect(byHelper.get("api_v5_attachment")?.[0]).toMatchObject({
      verbs: ["GET"],
      pathPattern: "/v5/attachments/:id",
      controller: "api/attachments",
      action: "show",
    });

    // hash-rocket & match
    expect(byHelper.get("health_check")?.[0]).toMatchObject({
      verbs: ["GET"],
      pathPattern: "/health",
      controller: "health",
      action: "show",
    });
    expect(byHelper.get("webhook")?.[0]).toMatchObject({
      verbs: ["GET", "POST"],
      pathPattern: "/webhook",
      controller: "webhooks",
      action: "receive",
    });

    // drawn files + cycle guard
    expect(byHelper.get("billing_summary")?.[0]).toMatchObject({
      verbs: ["GET"],
      pathPattern: "/billing/summary",
      controller: "billing/reports",
      action: "summary",
      relativePath: "config/routes/billing.rb",
    });
    expect(byHelper.has("cycle_a")).toBe(true);
    expect(byHelper.has("cycle_b")).toBe(true);

    // traversal / symlink escape rejected
    expect(byHelper.has("leaked_secret")).toBe(false);
  });

  it("supports Go-to-Definition, Hover with clickable controller link, Find All References (*_path + *_url), Rename rejection, local method precedence, schemaVersion 3 cache, and live open-tab/watcher refresh", async () => {
    const repo = createTempTree({
      "Gemfile": 'gem "rails", "~> 7.1"\n',
      ".prismcop.yml": "AllCops:\n  Exclude:\n    - 'config/routes.rb'\n",
      "config/routes.rb": [
        "Rails.application.routes.draw do",
        "  namespace :admin do",
        "    resources :orders, only: [:index, :edit]",
        "  end",
        "  resources :orders, only: [:index, :show]",
        "  get '/custom', to: 'custom#show', as: :custom",
        "end",
        "",
      ].join("\n"),
      "app/controllers/admin/orders_controller.rb": [
        "module Admin",
        "  class OrdersController < ApplicationController",
        "    def index",
        "      redirect_to edit_admin_order_path(1)",
        "    end",
        "",
        "    def edit",
        "      orders_url",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/helpers/orders_helper.rb": [
        "module OrdersHelper",
        "  def link_to_orders",
        "    orders_path",
        "  end",
        "",
        "  def custom_path",
        '    "/override"',
        "  end",
        "",
        "  def call_local_custom",
        "    custom_path",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const storageDir = createTempTree({});
    const mgr = new WorkspaceManager(undefined, {
      symbolIndexOptions: {
        storagePath: storageDir,
        activityPauseMs: 0,
        diskFlushDebounceMs: 25,
        watcherCoalesceMs: 20,
      },
    });
    const routesAbs = path.join(repo, "config/routes.rb");
    const routesUri = pathToFileURL(routesAbs).href;
    const ctrlAbs = path.join(repo, "app/controllers/admin/orders_controller.rb");
    const ctrlUri = pathToFileURL(ctrlAbs).href;
    const ctrlText = readFileSync(ctrlAbs, "utf8");
    const helperAbs = path.join(repo, "app/helpers/orders_helper.rb");
    const helperUri = pathToFileURL(helperAbs).href;
    const helperText = readFileSync(helperAbs, "utf8");

    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);
    await mgr.getSymbolIndexManager().ensureProjectIndexed(repo, undefined, { foreground: true });

    // 1. Go to Definition on `edit_admin_order_path` -> `config/routes.rb:3` (0-based line 2)
    const defs = await mgr.getDefinition(
      ctrlUri,
      { line: 3, character: 22 },
      { version: 1, text: ctrlText }
    );
    expect(defs).toHaveLength(1);
    expect(defs![0]!.targetUri).toBe(routesUri);
    expect(defs![0]!.targetRange.start.line).toBe(2);

    // 2. Hover on `edit_admin_order_path` renders signature, clickable controller action link, route link, and `*PrismCop*`
    const hover = await mgr.getHover(
      ctrlUri,
      { line: 3, character: 22 },
      { version: 1, text: ctrlText }
    );
    expect(hover).not.toBeNull();
    const hoverMd = (hover!.contents as { value: string }).value;
    expect(hoverMd).toContain("edit_admin_order_path # => GET /admin/orders/:id/edit");
    expect(hoverMd).toContain("Admin::OrdersController#edit");
    expect(hoverMd).toContain(`${ctrlUri}#L7`);
    expect(hoverMd).toContain(`${routesUri}#L3`);
    expect(hoverMd).toContain("· *PrismCop*");

    // 3. Find All References on `orders_url` finds both `orders_url` AND `orders_path` (+ route declaration when includeDeclaration=true)
    const refsWithDecl = await mgr.getReferences(
      ctrlUri,
      { line: 7, character: 8 },
      true,
      { version: 1, text: ctrlText }
    );
    expect(refsWithDecl.some((r) => r.uri === ctrlUri && r.range.start.line === 7)).toBe(true);
    expect(refsWithDecl.some((r) => r.uri === helperUri && r.range.start.line === 2)).toBe(true);
    expect(refsWithDecl.some((r) => r.uri === routesUri && r.range.start.line === 4)).toBe(true);

    const refsNoDecl = await mgr.getReferences(
      ctrlUri,
      { line: 7, character: 8 },
      false,
      { version: 1, text: ctrlText }
    );
    expect(refsNoDecl.some((r) => r.uri === routesUri)).toBe(false);
    expect(refsNoDecl).toHaveLength(2);

    // 4. `prepareRename` rejects route helpers
    const prep = await mgr.prepareRename(
      ctrlUri,
      { line: 3, character: 22 },
      { version: 1, text: ctrlText }
    );
    expect(prep).toBeNull();

    // 5. Local Ruby method takes precedence over route helper with the same name (`custom_path`)
    const localDef = await mgr.getDefinition(
      helperUri,
      { line: 10, character: 6 },
      { version: 1, text: helperText }
    );
    expect(localDef).toHaveLength(1);
    expect(localDef![0]!.targetUri).toBe(helperUri);
    expect(localDef![0]!.targetRange.start.line).toBe(5);

    // 6. Persisted disk snapshot uses `schemaVersion: 3` and persists `routes` + `routeFiles`
    await mgr.getSymbolIndexManager().waitForReconciliation(repo);
    await mgr.getSymbolIndexManager().flushDiskCache(repo);
    const snapPath = getIndexSnapshotPath(storageDir, repo);
    expect(existsSync(snapPath)).toBe(true);
    const rawSnap = JSON.parse(readFileSync(snapPath, "utf8")) as {
      schemaVersion: number;
      prismcopVersion: string;
      routes?: Array<{ helperBase: string }>;
      routeFiles?: Array<{ relativePath: string }>;
    };
    expect(rawSnap.schemaVersion).toBe(3);
    expect(rawSnap.schemaVersion).toBe(INDEX_CACHE_SCHEMA_VERSION);
    expect(rawSnap.prismcopVersion).toBe(INDEX_CACHE_PRISMCOP_VERSION);
    expect(rawSnap.routes?.some((r) => r.helperBase === "edit_admin_order")).toBe(true);
    expect(rawSnap.routeFiles?.some((rf) => rf.relativePath === "config/routes.rb")).toBe(true);

    // Warm boot hydrates routes from snapshot
    const hydrated = await loadProjectSnapshot(storageDir, repo);
    expect(
      hydrated?.routesSnapshot?.routes.some((r) => r.helperBase === "edit_admin_order")
    ).toBe(true);

    // 7. Live refresh on open `config/routes.rb` save & watcher change/delete (even when excluded by `.prismcop.yml`)
    mgr.getSymbolIndexManager().markFileOpen(routesAbs);
    const updatedRoutes = [
      "Rails.application.routes.draw do",
      "  resources :invoices, only: [:index]",
      "end",
      "",
    ].join("\n");
    writeFileSync(routesAbs, updatedRoutes, "utf8");
    await mgr.indexSavedDocument(routesUri, { version: 2, text: updatedRoutes });

    const invoiceCallerText = "invoices_path\n";
    const invoiceDef = await mgr.getDefinition(
      helperUri,
      { line: 0, character: 3 },
      { version: 2, text: invoiceCallerText }
    );
    expect(invoiceDef).toHaveLength(1);
    expect(invoiceDef![0]!.targetUri).toBe(routesUri);
    expect(invoiceDef![0]!.targetRange.start.line).toBe(1);

    // Watcher update refreshes routes even while open
    const watcherRoutes = [
      "Rails.application.routes.draw do",
      "  get '/metrics', to: 'metrics#show', as: :metrics_board",
      "end",
      "",
    ].join("\n");
    writeFileSync(routesAbs, watcherRoutes, "utf8");
    mgr.queueWatchedRubyFileChange(routesUri, FileChangeType.Changed);
    await new Promise((r) => setTimeout(r, 80));
    await mgr.getSymbolIndexManager().waitForReconciliation(repo);
    const metricsDef = await mgr.getDefinition(
      helperUri,
      { line: 0, character: 3 },
      { version: 3, text: "metrics_board_path\n" }
    );
    expect(metricsDef).toHaveLength(1);
    expect(metricsDef![0]!.targetUri).toBe(routesUri);

    // Watcher delete clears routes cleanly
    unlinkSync(routesAbs);
    mgr.queueWatchedRubyFileChange(routesUri, FileChangeType.Deleted);
    await new Promise((r) => setTimeout(r, 80));
    await mgr.getSymbolIndexManager().waitForReconciliation(repo);
    const clearedDef = await mgr.getDefinition(
      helperUri,
      { line: 0, character: 3 },
      { version: 4, text: "metrics_board_path\n" }
    );
    expect(clearedDef).toBeNull();

    mgr.dispose();

    // 8. Corrupt `routes` in schemaVersion 3 snapshot is discarded cleanly
    writeFileSync(
      snapPath,
      JSON.stringify({
        schemaVersion: INDEX_CACHE_SCHEMA_VERSION,
        prismcopVersion: INDEX_CACHE_PRISMCOP_VERSION,
        projectRoot: repo,
        files: {},
        routeFiles: [{ relativePath: "config/routes.rb", mtimeMs: 1, size: 10 }],
        routes: [
          {
            helperBase: "orders",
            verbs: ["GET"],
            pathPattern: "/orders",
            controller: "orders",
            action: "index",
            relativePath: "config/routes.rb",
            line: -5,
            character: 0,
            length: 9,
          },
        ],
      }),
      "utf8"
    );
    expect(await loadProjectSnapshot(storageDir, repo)).toBeNull();
    expect(existsSync(snapPath)).toBe(false);
  });
});

describe("v0.3.5 Section 2: ActiveSupport::Concern Indexing & Transitive MRO", () => {
  it("resolves class_methods, module ClassMethods, included DSLs, transitive concern includes, cyclic includes, and Find All References", async () => {
    const repo = createTempTree({
      "Gemfile": 'gem "rails", "~> 7.1"\n',
      "app/models/concerns/auditable.rb": [
        "module Auditable",
        "  extend ActiveSupport::Concern",
        "",
        "  included do",
        "    scope :recently_audited, -> { where.not(audited_at: nil) }",
        "    has_many :audit_logs",
        "    attr_accessor :trace_id",
        "  end",
        "",
        "  class_methods do",
        "    # Runs a bulk audit.",
        "    def bulk_audit(ids)",
        "      ids",
        "    end",
        "  end",
        "",
        "  def record_audit!",
        "    trace_id",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/concerns/searchable.rb": [
        "module Searchable",
        "  extend ::ActiveSupport::Concern",
        "",
        "  included do",
        "    include Auditable",
        "  end",
        "",
        "  module ClassMethods",
        "    def quick_search(term)",
        "      term",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/concerns/cycle_a.rb": [
        "module CycleA",
        "  extend ActiveSupport::Concern",
        "  included do",
        "    include CycleB",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/concerns/cycle_b.rb": [
        "module CycleB",
        "  extend ActiveSupport::Concern",
        "  included do",
        "    include CycleA",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/order.rb": [
        "class Order < ApplicationRecord",
        "  include Searchable",
        "  include CycleA",
        "end",
        "",
      ].join("\n"),
      "app/models/invoice.rb": [
        "class Invoice < ApplicationRecord",
        "  def self.bulk_audit(ids)",
        "    ids",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/services/order_runner.rb": [
        "class OrderRunner",
        "  def run(order)",
        "    Order.bulk_audit([1, 2])",
        "    Order.quick_search('abc')",
        "    Order.recently_audited",
        "    order = Order.new",
        "    order.audit_logs",
        "    order.trace_id",
        "    order.record_audit!",
        "    Invoice.bulk_audit([3])",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const mgr = new WorkspaceManager(undefined, {
      symbolIndexOptions: { activityPauseMs: 0 },
    });
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);
    await mgr.getSymbolIndexManager().ensureProjectIndexed(repo, undefined, { foreground: true });

    const auditableUri = pathToFileURL(path.join(repo, "app/models/concerns/auditable.rb")).href;
    const searchableUri = pathToFileURL(path.join(repo, "app/models/concerns/searchable.rb")).href;
    const runnerAbs = path.join(repo, "app/services/order_runner.rb");
    const runnerUri = pathToFileURL(runnerAbs).href;
    const runnerText = readFileSync(runnerAbs, "utf8");

    // 1. Transitive `class_methods do ... end`: `Order.bulk_audit` -> Auditable#bulk_audit (line 11)
    const bulkDef = await mgr.getDefinition(
      runnerUri,
      { line: 2, character: 12 },
      { version: 1, text: runnerText }
    );
    expect(bulkDef).toHaveLength(1);
    expect(bulkDef![0]!.targetUri).toBe(auditableUri);
    expect(bulkDef![0]!.targetRange.start.line).toBe(11);

    // Hover shows lazy doc comment + `*PrismCop*`
    const bulkHover = await mgr.getHover(
      runnerUri,
      { line: 2, character: 12 },
      { version: 1, text: runnerText }
    );
    const bulkHoverMd = (bulkHover!.contents as { value: string }).value;
    expect(bulkHoverMd).toContain("def self.bulk_audit(ids)");
    expect(bulkHoverMd).toContain("Runs a bulk audit.");
    expect(bulkHoverMd).toContain("· *PrismCop*");

    // 2. Classic `module ClassMethods`: `Order.quick_search` -> Searchable (line 8)
    const searchDef = await mgr.getDefinition(
      runnerUri,
      { line: 3, character: 12 },
      { version: 1, text: runnerText }
    );
    expect(searchDef).toHaveLength(1);
    expect(searchDef![0]!.targetUri).toBe(searchableUri);
    expect(searchDef![0]!.targetRange.start.line).toBe(8);

    // 3. Transitive `included do scope :recently_audited end`: `Order.recently_audited` -> Auditable (line 4)
    const scopeDef = await mgr.getDefinition(
      runnerUri,
      { line: 4, character: 12 },
      { version: 1, text: runnerText }
    );
    expect(scopeDef).toHaveLength(1);
    expect(scopeDef![0]!.targetUri).toBe(auditableUri);
    expect(scopeDef![0]!.targetRange.start.line).toBe(4);

    // 4. Transitive `included do has_many :audit_logs; attr_accessor :trace_id end` + instance method
    const assocDef = await mgr.getDefinition(
      runnerUri,
      { line: 6, character: 12 },
      { version: 1, text: runnerText }
    );
    expect(assocDef).toHaveLength(1);
    expect(assocDef![0]!.targetUri).toBe(auditableUri);
    expect(assocDef![0]!.targetRange.start.line).toBe(5);

    const attrDef = await mgr.getDefinition(
      runnerUri,
      { line: 7, character: 12 },
      { version: 1, text: runnerText }
    );
    expect(attrDef).toHaveLength(1);
    expect(attrDef![0]!.targetUri).toBe(auditableUri);
    expect(attrDef![0]!.targetRange.start.line).toBe(6);

    const instDef = await mgr.getDefinition(
      runnerUri,
      { line: 8, character: 12 },
      { version: 1, text: runnerText }
    );
    expect(instDef).toHaveLength(1);
    expect(instDef![0]!.targetUri).toBe(auditableUri);
    expect(instDef![0]!.targetRange.start.line).toBe(16);

    // 5. Find All References on `Auditable` `def bulk_audit` finds `Order.bulk_audit` and excludes unrelated `Invoice.bulk_audit`
    const auditableText = readFileSync(
      path.join(repo, "app/models/concerns/auditable.rb"),
      "utf8"
    );
    const refs = await mgr.getReferences(
      auditableUri,
      { line: 11, character: 10 },
      true,
      { version: 1, text: auditableText }
    );
    expect(refs.some((r) => r.uri === auditableUri && r.range.start.line === 11)).toBe(true);
    expect(refs.some((r) => r.uri === runnerUri && r.range.start.line === 2)).toBe(true);
    expect(refs.some((r) => r.uri === runnerUri && r.range.start.line === 9)).toBe(false);

    mgr.dispose();
  });
});

describe("v0.3.5 Section 4: Three New Mentorship Cops (65 Total Cops)", () => {
  it("registers 64 AST/layout rules (+ Lint/Syntax = 65 total cops)", () => {
    expect(ALL_RULES).toHaveLength(64);
    const codes = new Set(ALL_RULES.map((r) => r.code));
    expect(codes.has("Rails/WhereNot")).toBe(true);
    expect(codes.has("Rails/DuplicateAssociation")).toBe(true);
    expect(codes.has("Lint/DuplicateBranch")).toBe(true);
  });

  it("Rails/WhereNot flags IS NOT NULL (safe fix) and != / <> (unsafe fix), skips compound SQL and non-Rails files", async () => {
    const engine = new LintEngine(ALL_RULES);
    const railsConfig = makeConfig(7.1);

    const code = [
      "# frozen_string_literal: true",
      "",
      'User.where("deleted_at IS NOT NULL")',
      'User.where("status != ?", "archived")',
      'User.where("role <> ?", 0)',
      'User.where("status != ? AND active = ?", "archived", true)',
      'User.where("LOWER(email) != ?", "a@b.com")',
      "",
    ].join("\n");

    const diags = (await engine.lint(code, "/repo/app/models/user.rb", railsConfig, "/repo")).offenses.filter(
      (d) => d.code === "Rails/WhereNot"
    );
    expect(diags).toHaveLength(3);

    // 1. `IS NOT NULL` -> safe fix
    expect(diags[0]!.fix?.safe).toBe(true);
    expect(diags[0]!.message).toContain(".where.not(deleted_at: nil)");

    // 2. `!= ?` and `<> ?` -> unsafe fix
    expect(diags[1]!.fix?.safe).toBe(false);
    expect(diags[2]!.fix?.safe).toBe(false);

    const fixedSafeOnly = applyFixes(
      code,
      diags.map((d) => d.fix!).filter((f) => f.safe)
    );
    expect(fixedSafeOnly).toContain("User.where.not(deleted_at: nil)");
    expect(fixedSafeOnly).toContain('User.where("status != ?", "archived")');

    const fixedAll = applyFixes(
      code,
      diags.map((d) => d.fix!)
    );
    expect(fixedAll).toContain("User.where.not(deleted_at: nil)");
    expect(fixedAll).toContain('User.where.not(status: "archived")');
    expect(fixedAll).toContain("User.where.not(role: 0)");

    // Non-Rails project without `app/` path -> skipped
    const plainDiags = (
      await engine.lint(code, "/repo/lib/script.rb", makeConfig(null), "/repo")
    ).offenses.filter((d) => d.code === "Rails/WhereNot");
    expect(plainDiags).toHaveLength(0);
  });

  it("Rails/DuplicateAssociation flags duplicate model associations and isolates nested classes", async () => {
    const engine = new LintEngine(ALL_RULES);
    const railsConfig = makeConfig(7.1);

    const code = [
      "# frozen_string_literal: true",
      "",
      "class Order < ApplicationRecord",
      "  has_many :items",
      "  belongs_to :account",
      "  has_many :items, dependent: :destroy",
      "",
      "  class LineSummary < ApplicationRecord",
      "    has_many :items",
      "  end",
      "end",
      "",
    ].join("\n");

    const diags = (await engine.lint(code, "/repo/app/models/order.rb", railsConfig, "/repo")).offenses.filter(
      (d) => d.code === "Rails/DuplicateAssociation"
    );
    expect(diags).toHaveLength(1);
    expect(diags[0]!.message).toContain("`:items`");
    expect(diags[0]!.message).toContain("line 4");
    expect(diags[0]!.fix).toBeUndefined();

    // Non-model controller file without ApplicationRecord superclass -> skipped
    const nonModelDiags = (
      await engine.lint(
        "class Foo\n  has_many :items\n  has_many :items\nend\n",
        "/repo/lib/foo.rb",
        railsConfig,
        "/repo"
      )
    ).offenses.filter((d) => d.code === "Rails/DuplicateAssociation");
    expect(nonModelDiags).toHaveLength(0);
  });

  it("Lint/DuplicateBranch flags duplicate if/elsif/else and case/when branches ignoring comments/whitespace, and skips empty branches & regex backrefs", async () => {
    const engine = new LintEngine(ALL_RULES);
    const config = makeConfig(null);

    const code = [
      "# frozen_string_literal: true",
      "",
      "def decide(x)",
      "  if x == 1",
      "    # first branch",
      "    compute_result(x)",
      "  elsif x == 2",
      "    compute_result(x) # same body with comment",
      "  else",
      "    other_result(x)",
      "  end",
      "end",
      "",
      "def route_case(y)",
      "  case y",
      "  when :a",
      "    handle_common",
      "  when :b",
      "    handle_unique",
      "  when :c",
      "    handle_common",
      "  end",
      "end",
      "",
      "def empty_branches(z)",
      "  if z == 1",
      "  elsif z == 2",
      "  end",
      "end",
      "",
      "def regex_backrefs(str)",
      "  if str =~ /foo(\\d+)/",
      "    $1",
      "  elsif str =~ /bar(\\d+)/",
      "    $1",
      "  end",
      "end",
      "",
    ].join("\n");

    const diags = (await engine.lint(code, "/repo/lib/branches.rb", config, "/repo")).offenses.filter(
      (d) => d.code === "Lint/DuplicateBranch"
    );
    expect(diags).toHaveLength(2);
    expect(diags[0]!.message).toContain("line 6");
    expect(diags[1]!.message).toContain("line 17");
    expect(diags[0]!.fix).toBeUndefined();
  });
});

describe("v0.3.5 Section 5: v0.3.4 Hover Polish Cleanups", () => {
  it("wraps YARD @param *args, **opts, &block, and keyword: names cleanly in backticks", () => {
    const formatted = formatDocMarkdown(
      [
        "Invokes a handler.",
        "@param *args [Array] positional arguments",
        "@param **opts [Hash] keyword options",
        "@param &block [Proc] optional callback",
        "@param force: [Boolean] bypass cache",
        "@param [Array] *rest trailing items",
      ].join("\n")
    );
    expect(formatted).toContain("**@param** `*args` [Array] positional arguments");
    expect(formatted).toContain("**@param** `**opts` [Hash] keyword options");
    expect(formatted).toContain("**@param** `&block` [Proc] optional callback");
    expect(formatted).toContain("**@param** `force:` [Boolean] bypass cache");
    expect(formatted).toContain("**@param** [Array] `*rest` trailing items");
  });

  it("guards single-line snippet truncation against splitting UTF-16 surrogate pairs", () => {
    // budget = 320 - 5 ("# ...") - 1 ("\n") = 314; put "🚀" at indices 313..314 so slice(0, 314) would split it
    const prefix = 'def launch; "'; // length 13
    const longLine = `${prefix}${"a".repeat(313 - prefix.length)}🚀trailing"; end`;
    expect(longLine.charCodeAt(313)).toBeGreaterThanOrEqual(0xd800);
    expect(longLine.charCodeAt(313)).toBeLessThanOrEqual(0xdbff);
    expect(longLine.charCodeAt(314)).toBeGreaterThanOrEqual(0xdc00);
    expect(longLine.charCodeAt(314)).toBeLessThanOrEqual(0xdfff);

    const preview = extractSourcePreview(longLine, {
      start: { line: 0, character: 0 },
      end: { line: 0, character: longLine.length },
    });
    expect(preview).toBeDefined();
    // Ensure no lone high surrogate (0xD800..0xDBFF not followed by 0xDC00..0xDFFF)
    let hasLoneSurrogate = false;
    for (let i = 0; i < preview!.length; i++) {
      const code = preview!.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = preview!.charCodeAt(i + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) {
          hasLoneSurrogate = true;
        }
      }
    }
    expect(hasLoneSurrogate).toBe(false);
    expect(preview!.endsWith("\n# ...")).toBe(true);
  });
});

describe("v0.3.5 Audit Remediation Regressions (H1–H4, M1–M5, L1–L2)", () => {
  it("H1: rejects F2 rename on overridden/shared private concern methods, catches reverse transitive collisions, isolates Admin::Auditable vs Auditable, and keeps @ivars isolated", async () => {
    const repo = createTempTree({
      "Gemfile": 'gem "rails", "~> 7.1"\n',
      "app/models/concerns/trackable.rb": [
        "module Trackable",
        "  extend ActiveSupport::Concern",
        "  def run_track",
        "    sync_flag",
        "  end",
        "  private",
        "  def sync_flag",
        "    true",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/concerns/base_auditable.rb": [
        "module BaseAuditable",
        "  extend ActiveSupport::Concern",
        "  def sync_token",
        "    :base",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/concerns/middle_searchable.rb": [
        "module MiddleSearchable",
        "  extend ActiveSupport::Concern",
        "  included do",
        "    include BaseAuditable",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/order.rb": [
        "class Order < ApplicationRecord",
        "  include Trackable",
        "  include MiddleSearchable",
        "  def init_state",
        "    @shared_ivar = 1",
        "    @shared_ivar",
        "  end",
        "  private",
        "  def sync_token",
        "    :order",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/invoice.rb": [
        "class Invoice < ApplicationRecord",
        "  include Trackable",
        "  def init_state",
        "    @shared_ivar = 2",
        "    @shared_ivar",
        "  end",
        "  private",
        "  def sync_flag",
        "    false",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/auditable.rb": [
        "module Auditable",
        "  def call_internal",
        "    reset_state",
        "  end",
        "  private",
        "  def reset_state",
        "    :root",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/admin/auditable.rb": [
        "module Admin",
        "  class Auditable",
        "    def call_admin",
        "      reset_state",
        "    end",
        "    private",
        "    def reset_state",
        "      :admin",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const mgr = new WorkspaceManager(undefined, {
      symbolIndexOptions: { activityPauseMs: 0 },
    });
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);
    await mgr.getSymbolIndexManager().ensureProjectIndexed(repo, undefined, { foreground: true });

    // 1. Overridden private concern method (`Invoice#sync_flag` vs `Trackable#sync_flag`) -> prepareRename REJECTED
    const invoiceAbs = path.join(repo, "app/models/invoice.rb");
    const invoiceUri = pathToFileURL(invoiceAbs).href;
    const invoiceText = readFileSync(invoiceAbs, "utf8");
    expect(
      await mgr.prepareRename(
        invoiceUri,
        { line: 7, character: 8 },
        { version: 1, text: invoiceText }
      )
    ).toBeNull();

    // 2. Reverse transitive concern collision (`Order` -> `MiddleSearchable` -> `BaseAuditable#sync_token` public)
    const orderAbs = path.join(repo, "app/models/order.rb");
    const orderUri = pathToFileURL(orderAbs).href;
    const orderText = readFileSync(orderAbs, "utf8");
    expect(
      await mgr.prepareRename(
        orderUri,
        { line: 8, character: 8 },
        { version: 1, text: orderText }
      )
    ).toBeNull();

    // 3. Unrelated `Admin::Auditable` vs top-level `Auditable`: `Auditable#reset_state` rename succeeds and NEVER touches `Admin::Auditable`
    const rootAudAbs = path.join(repo, "app/models/auditable.rb");
    const rootAudUri = pathToFileURL(rootAudAbs).href;
    const rootAudText = readFileSync(rootAudAbs, "utf8");
    const adminAudUri = pathToFileURL(path.join(repo, "app/models/admin/auditable.rb")).href;
    const prepRoot = await mgr.prepareRename(
      rootAudUri,
      { line: 5, character: 8 },
      { version: 1, text: rootAudText }
    );
    expect(prepRoot?.placeholder).toBe("reset_state");
    const editRoot = await mgr.rename(
      rootAudUri,
      { line: 5, character: 8 },
      "clear_state",
      { version: 1, text: rootAudText }
    );
    expect(editRoot?.changes?.[rootAudUri]).toHaveLength(2);
    expect(editRoot?.changes?.[adminAudUri]).toBeUndefined();

    // 4. `@shared_ivar` in `Order` never leaks into sibling `Invoice` sharing `Trackable`
    const ivarRefs = await mgr.getReferences(
      orderUri,
      { line: 4, character: 6 },
      true,
      { version: 1, text: orderText }
    );
    expect(ivarRefs).toHaveLength(2);
    expect(ivarRefs.every((r) => r.uri === orderUri)).toBe(true);

    mgr.dispose();
  });

  it("H2: Rails/WhereNot preserves multiline inline comments, avoids unsafe &.where auto-fix, and ignores SQL interpolation", async () => {
    const engine = new LintEngine(ALL_RULES);
    const railsConfig = makeConfig(7.1);

    const code = [
      "# frozen_string_literal: true",
      "",
      "User.where(",
      '  "deleted_at IS NOT NULL" # keep soft-deleted accounts',
      ")",
      'relation&.where("deleted_at IS NOT NULL")',
      'User.where("status != #{archived}")',
      "",
    ].join("\n");

    const hits = (
      await engine.lint(code, "/repo/app/models/user.rb", railsConfig, "/repo")
    ).offenses.filter((o) => o.code === "Rails/WhereNot");

    // 1. Multiline with inline comment -> flagged, NO fix (comment preserved)
    // 2. Safe-navigation `&.where` -> flagged, NO fix (no `NoMethodError` rewrite)
    // 3. Interpolated SQL -> NOT flagged
    expect(hits).toHaveLength(2);
    expect(hits[0]!.fix).toBeUndefined();
    expect(hits[1]!.fix).toBeUndefined();
  });

  it("H3 & M2: detects newly created drawn route file, refreshes same-byte-length edits on save, and keeps open/closed config/routes.rb out of RAM byFile/refsByName", async () => {
    const repo = createTempTree({
      "Gemfile": 'gem "rails", "~> 7.1"\n',
      "config/routes.rb": [
        "Rails.application.routes.draw do",
        '  get "/alpha", to: "items#alpha", as: :alpha',
        "  draw(:admin)",
        "end",
        "",
      ].join("\n"),
      "app/controllers/items_controller.rb": [
        "class ItemsController < ApplicationController",
        "  def alpha",
        "    alpha_path",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const storageDir = createTempTree({});
    const mgr = new WorkspaceManager(undefined, {
      symbolIndexOptions: {
        storagePath: storageDir,
        activityPauseMs: 0,
        diskFlushDebounceMs: 25,
        watcherCoalesceMs: 20,
      },
    });
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);
    await mgr.getSymbolIndexManager().ensureProjectIndexed(repo, undefined, { foreground: true });
    await mgr.getSymbolIndexManager().waitForReconciliation(repo);
    await mgr.getSymbolIndexManager().flushDiskCache(repo);

    const routesAbs = path.join(repo, "config/routes.rb");
    const routesUri = pathToFileURL(routesAbs).href;
    const ctrlAbs = path.join(repo, "app/controllers/items_controller.rb");
    const ctrlUri = pathToFileURL(ctrlAbs).href;

    // 1. Missing `draw(:admin)` target is recorded with (-1, -1) sentinel in persisted cache
    const hydrated = await loadProjectSnapshot(storageDir, repo);
    expect(
      hydrated?.routesSnapshot?.routeFiles.some(
        (rf) => rf.relativePath === "config/routes/admin.rb" && rf.mtimeMs === -1 && rf.size === -1
      )
    ).toBe(true);

    // 2. Creating previously missing `config/routes/admin.rb` and saving refreshes routes immediately
    const adminRoutesAbs = path.join(repo, "config/routes/admin.rb");
    const adminRoutesUri = pathToFileURL(adminRoutesAbs).href;
    const adminRoutesText = 'get "/panel", to: "admin#panel", as: :admin_panel\n';
    mkdirSync(path.dirname(adminRoutesAbs), { recursive: true });
    writeFileSync(adminRoutesAbs, adminRoutesText, "utf8");
    await mgr.indexSavedDocument(adminRoutesUri, { version: 1, text: adminRoutesText });

    const panelDef = await mgr.getDefinition(
      ctrlUri,
      { line: 0, character: 3 },
      { version: 2, text: "admin_panel_path\n" }
    );
    expect(panelDef).toHaveLength(1);
    expect(panelDef![0]!.targetUri).toBe(adminRoutesUri);

    // 3. Same-byte-length edit saved to `config/routes.rb` (`alpha` -> `bravo`) forces re-parse
    const sameSizeRoutes = [
      "Rails.application.routes.draw do",
      '  get "/bravo", to: "items#bravo", as: :bravo',
      "  draw(:admin)",
      "end",
      "",
    ].join("\n");
    expect(Buffer.byteLength(sameSizeRoutes, "utf8")).toBe(
      Buffer.byteLength(readFileSync(routesAbs, "utf8"), "utf8")
    );
    writeFileSync(routesAbs, sameSizeRoutes, "utf8");
    await mgr.indexSavedDocument(routesUri, { version: 2, text: sameSizeRoutes });

    const bravoDef = await mgr.getDefinition(
      ctrlUri,
      { line: 0, character: 3 },
      { version: 3, text: "bravo_path\n" }
    );
    expect(bravoDef).toHaveLength(1);
    expect(bravoDef![0]!.targetUri).toBe(routesUri);

    // 4. M2: Opening dirty `config/routes.rb` updates RAM routes without polluting `byFile`/`refsByName` or disk cache, and closing reverts to disk
    const dirtyRoutes = [
      "Rails.application.routes.draw do",
      '  get "/unsaved", to: "items#unsaved", as: :unsaved_only',
      "end",
      "",
    ].join("\n");
    await mgr.indexOpenDocument(routesUri, { version: 3, text: dirtyRoutes });
    const projIdx = mgr.getSymbolIndexManager().getProjectIndex(repo);
    expect(projIdx.hasFileKey(routesAbs.toLowerCase())).toBe(false);
    expect(projIdx.refsByName.has("draw")).toBe(false);

    const unsavedDef = await mgr.getDefinition(
      ctrlUri,
      { line: 0, character: 3 },
      { version: 4, text: "unsaved_only_path\n" }
    );
    expect(unsavedDef).toHaveLength(1);

    // Close dirty `config/routes.rb` without saving -> reverts cleanly to disk (`bravo_path`, no `unsaved_only_path`)
    mgr.clearDocument(routesUri);
    await new Promise((r) => setTimeout(r, 40));
    expect(
      await mgr.getDefinition(
        ctrlUri,
        { line: 0, character: 3 },
        { version: 5, text: "unsaved_only_path\n" }
      )
    ).toBeNull();
    expect(
      await mgr.getDefinition(
        ctrlUri,
        { line: 0, character: 3 },
        { version: 6, text: "bravo_path\n" }
      )
    ).toHaveLength(1);

    mgr.dispose();
  });

  it("H4 & L1: Lint/DuplicateBranch preserves literal whitespace, skips Regexp.last_match, and checks UnlessNode & CaseMatchNode", async () => {
    const engine = new LintEngine(ALL_RULES);
    const config = makeConfig(null);

    const code = [
      "# frozen_string_literal: true",
      "",
      "def distinct_literals(mode)",
      "  if mode == :double",
      '    format_str("a  b")',
      "  else",
      '    format_str("a b")',
      "  end",
      "end",
      "",
      "def distinct_regex(mode)",
      "  if mode == :wide",
      "    /a  b/",
      "  else",
      "    /a b/",
      "  end",
      "end",
      "",
      "def regexp_last_match(str)",
      "  if str =~ /foo(\\w+)/",
      "    Regexp.last_match(1)",
      "  elsif str =~ /bar(\\w+)/",
      "    Regexp.last_match(1)",
      "  end",
      "end",
      "",
      "def dup_unless(flag)",
      "  unless flag",
      "    do_same_work",
      "  else",
      "    do_same_work",
      "  end",
      "end",
      "",
      "def dup_case_match(val)",
      "  case val",
      "  in Integer",
      "    handle_number",
      "  in Float",
      "    handle_number",
      "  end",
      "end",
      "",
      "def bound_case_match(val)",
      "  case val",
      "  in { a: x }",
      "    use_val(x)",
      "  in { b: x }",
      "    use_val(x)",
      "  end",
      "end",
      "",
    ].join("\n");

    const hits = (
      await engine.lint(code, "/repo/lib/branches.rb", config, "/repo")
    ).offenses.filter((o) => o.code === "Lint/DuplicateBranch");

    // Only `dup_unless` (line 31) and `dup_case_match` (line 40) should fire
    expect(hits).toHaveLength(2);
    expect(hits[0]!.message).toContain("line 29");
    expect(hits[1]!.message).toContain("line 38");
  });

  it("M3: Rails/DuplicateAssociation isolates if/else/case branches, flags :items vs \"items\", and skips Class.new blocks", async () => {
    const engine = new LintEngine(ALL_RULES);
    const railsConfig = makeConfig(7.1);

    const code = [
      "# frozen_string_literal: true",
      "",
      "class Order < ApplicationRecord",
      '  if Rails.version >= "7.1"',
      "    has_many :conditional_items, strict_loading: true",
      "  else",
      "    has_many :conditional_items",
      "  end",
      "",
      "  has_many :items",
      '  has_many "items"',
      "",
      "  FakeOrder = Class.new(ApplicationRecord) do",
      "    has_many :items",
      "  end",
      "end",
      "",
    ].join("\n");

    const hits = (
      await engine.lint(code, "/repo/app/models/order.rb", railsConfig, "/repo")
    ).offenses.filter((o) => o.code === "Rails/DuplicateAssociation");

    expect(hits).toHaveLength(1);
    expect(hits[0]!.message).toContain("`:items`");
    expect(hits[0]!.message).toContain("line 10");
  });

  it("M1: resolves sibling class_methods calls and ClassMethods declared BEFORE extend ActiveSupport::Concern", async () => {
    const repo = createTempTree({
      "Gemfile": 'gem "rails", "~> 7.1"\n',
      "app/models/concerns/order_agnostic.rb": [
        "module OrderAgnostic",
        "  module ClassMethods",
        "    def primary_finder",
        "      helper_finder",
        "    end",
        "    def helper_finder",
        "      []",
        "    end",
        "  end",
        "  extend ActiveSupport::Concern",
        "  class_methods do",
        "    def entry_point",
        "      helper_finder",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/widget.rb": [
        "class Widget < ApplicationRecord",
        "  include OrderAgnostic",
        "end",
        "",
      ].join("\n"),
    });

    const mgr = new WorkspaceManager(undefined, {
      symbolIndexOptions: { activityPauseMs: 0 },
    });
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);
    await mgr.getSymbolIndexManager().ensureProjectIndexed(repo, undefined, { foreground: true });

    const concernAbs = path.join(repo, "app/models/concerns/order_agnostic.rb");
    const concernUri = pathToFileURL(concernAbs).href;
    const concernText = readFileSync(concernAbs, "utf8");

    // 1. Inside `module ClassMethods` (declared BEFORE `extend ActiveSupport::Concern`): `helper_finder` (line 3) -> line 5
    const insideClassMethodsDef = await mgr.getDefinition(
      concernUri,
      { line: 3, character: 8 },
      { version: 1, text: concernText }
    );
    expect(insideClassMethodsDef).toHaveLength(1);
    expect(insideClassMethodsDef![0]!.targetUri).toBe(concernUri);
    expect(insideClassMethodsDef![0]!.targetRange.start.line).toBe(5);

    // 2. Inside `class_methods do ... end`: `helper_finder` (line 12) -> line 5
    const insideBlockDef = await mgr.getDefinition(
      concernUri,
      { line: 12, character: 8 },
      { version: 1, text: concernText }
    );
    expect(insideBlockDef).toHaveLength(1);
    expect(insideBlockDef![0]!.targetUri).toBe(concernUri);
    expect(insideBlockDef![0]!.targetRange.start.line).toBe(5);

    // 3. Find All References on `def helper_finder` includes calls from both `module ClassMethods` and `class_methods do`
    const refs = await mgr.getReferences(
      concernUri,
      { line: 5, character: 10 },
      true,
      { version: 1, text: concernText }
    );
    expect(refs.some((r) => r.range.start.line === 3)).toBe(true);
    expect(refs.some((r) => r.range.start.line === 5)).toBe(true);
    expect(refs.some((r) => r.range.start.line === 12)).toBe(true);

    mgr.dispose();
  });

  it("M5 & L2: honors as: nil, prevents scope.controller leaks, blocks symlinked config/routes dir, validates route paths in cache, and wraps anonymous YARD splats", async () => {
    const repo = createTempTree({
      "Gemfile": 'gem "rails", "~> 7.1"\n',
      "app/models/leaked.rb": 'get "/oops", to: "oops#index", as: :leaked_from_models\n',
      "config/routes.rb": [
        "Rails.application.routes.draw do",
        '  root "home#index", as: nil',
        '  get "/legacy", to: "legacy#show", as: nil',
        "  resources :orders, only: [:index] do",
        '    get "audit_logs/export"',
        "    namespace :admin do",
        "      get :stats, to: 'stats#show'",
        "    end",
        "  end",
        "  draw(:leaked)",
        "end",
        "",
      ].join("\n"),
    });

    // Symlink `config/routes` -> `app/models` (inside repo, outside `config/routes`) must be rejected
    try {
      symlinkSync(
        path.join(repo, "app/models"),
        path.join(repo, "config/routes")
      );
    } catch {
      // Ignore platforms without symlink permissions
    }

    const parsed = await parseProjectRoutes(repo);
    expect(parsed).not.toBeNull();
    const byHelper = new Map(parsed!.routes.map((r) => [r.helperBase, r]));

    // `as: nil` suppressed `root` and `legacy`
    expect(byHelper.has("root")).toBe(false);
    expect(byHelper.has("legacy")).toBe(false);
    // `get "audit_logs/export"` inside `resources :orders` maps to `audit_logs#export` (not `orders`)
    expect(byHelper.get("order_audit_logs_export")).toMatchObject({
      controller: "audit_logs",
      action: "export",
    });
    // `namespace :admin` cleared `resources`'s `orders` controller
    expect(byHelper.get("order_admin_stats")).toMatchObject({
      controller: "admin/stats",
      action: "show",
    });
    // Symlinked `config/routes` -> `app/models` was rejected
    expect(byHelper.has("leaked_from_models")).toBe(false);

    // L2: `validateRoutesSnapshot` rejects non-route relative paths in cache
    const storageDir = createTempTree({});
    const snapPath = getIndexSnapshotPath(storageDir, repo);
    mkdirSync(path.dirname(snapPath), { recursive: true });
    writeFileSync(
      snapPath,
      JSON.stringify({
        schemaVersion: INDEX_CACHE_SCHEMA_VERSION,
        prismcopVersion: INDEX_CACHE_PRISMCOP_VERSION,
        projectRoot: repo,
        files: {},
        routeFiles: [{ relativePath: "app/models/user.rb", mtimeMs: 1, size: 10 }],
        routes: [],
      }),
      "utf8"
    );
    expect(await loadProjectSnapshot(storageDir, repo)).toBeNull();

    // L2: Anonymous YARD `@param *`, `**`, `&` wrap cleanly in backticks
    const formatted = formatDocMarkdown(
      [
        "@param * [Array] forwarded args",
        "@param ** [Hash] forwarded kwargs",
        "@param & [Proc] forwarded block",
      ].join("\n")
    );
    expect(formatted).toContain("**@param** `*` [Array] forwarded args");
    expect(formatted).toContain("**@param** `**` [Hash] forwarded kwargs");
    expect(formatted).toContain("**@param** `&` [Proc] forwarded block");
  });

  it("VH1: Lint/DuplicateBranch distinguishes distinct plain & interpolated heredocs while still flagging identical heredocs", async () => {
    const engine = new LintEngine(ALL_RULES);
    const config = makeConfig(null);

    const code = [
      "# frozen_string_literal: true",
      "",
      "def distinct_plain_heredocs(role)",
      "  if role == :admin",
      "    puts <<~MSG",
      "      Welcome, administrator!",
      "    MSG",
      "  else",
      "    puts <<~MSG",
      "      Access denied!",
      "    MSG",
      "  end",
      "end",
      "",
      "def identical_plain_heredocs(role)",
      "  if role == :admin",
      "    puts <<~MSG",
      "      Same heredoc body",
      "    MSG",
      "  else",
      "    puts <<~MSG",
      "      Same heredoc body",
      "    MSG",
      "  end",
      "end",
      "",
      "def distinct_interp_whitespace(x)",
      "  if x > 0",
      "    puts <<~MSG",
      "      val:  #{x}",
      "    MSG",
      "  else",
      "    puts <<~MSG",
      "      val: #{x}",
      "    MSG",
      "  end",
      "end",
      "",
      "def distinct_interp_expr(x, y)",
      "  if x > 0",
      "    puts <<~MSG",
      "      val: #{x}",
      "    MSG",
      "  else",
      "    puts <<~MSG",
      "      val: #{y}",
      "    MSG",
      "  end",
      "end",
      "",
    ].join("\n");

    const hits = (
      await engine.lint(code, "/repo/lib/heredocs.rb", config, "/repo")
    ).offenses.filter((o) => o.code === "Lint/DuplicateBranch");

    expect(hits).toHaveLength(1);
    expect(hits[0]!.message).toContain("line 17");
  });

  it("VM1: Rails/DuplicateAssociation flags an unconditional declaration after an if/else conditional block", async () => {
    const engine = new LintEngine(ALL_RULES);
    const railsConfig = makeConfig(7.1);

    const code = [
      "# frozen_string_literal: true",
      "",
      "class Order < ApplicationRecord",
      '  if Rails.version >= "7.1"',
      "    has_many :items, strict_loading: true",
      "  else",
      "    has_many :items",
      "  end",
      "",
      "  has_many :items",
      "end",
      "",
    ].join("\n");

    const hits = (
      await engine.lint(code, "/repo/app/models/order.rb", railsConfig, "/repo")
    ).offenses.filter((o) => o.code === "Rails/DuplicateAssociation");

    expect(hits).toHaveLength(1);
    expect(hits[0]!.message).toContain("`:items`");
    expect(hits[0]!.message).toContain("line 5");
  });

  it("VM2: routesParser prioritizes explicit scope controller: over multi-segment path splitting while preserving resource multi-segment heuristic", async () => {
    const repo = createTempTree({
      "Gemfile": 'gem "rails", "~> 7.1"\n',
      "config/routes.rb": [
        "Rails.application.routes.draw do",
        "  scope controller: :sessions do",
        '    get "oauth/callback", action: :callback, as: :oauth_callback',
        "  end",
        "  resources :orders, only: [:index] do",
        '    get "audit_logs/export"',
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const parsed = await parseProjectRoutes(repo);
    expect(parsed).not.toBeNull();
    const byHelper = new Map(parsed!.routes.map((r) => [r.helperBase, r]));

    expect(byHelper.get("oauth_callback")).toMatchObject({
      controller: "sessions",
      action: "callback",
    });
    expect(byHelper.get("order_audit_logs_export")).toMatchObject({
      controller: "audit_logs",
      action: "export",
    });
  });

  it("VL1: skips symlinked config/routes.rb and db/schema.rb inside collectProjectRubyFiles", async () => {
    const repo = createTempTree({
      "Gemfile": 'gem "rails", "~> 7.1"\n',
      "shared/routes_target.rb": [
        "Rails.application.routes.draw do",
        '  get "/ping", to: "health#ping", as: :ping',
        "end",
        "",
      ].join("\n"),
      "shared/schema_target.rb": [
        "ActiveRecord::Schema[7.1].define do",
        '  create_table "users" do |t|',
        '    t.string "email"',
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/user.rb": "class User < ApplicationRecord\nend\n",
    });

    let symlinkCreated = false;
    try {
      mkdirSync(path.join(repo, "config"), { recursive: true });
      mkdirSync(path.join(repo, "db"), { recursive: true });
      symlinkSync(
        path.join(repo, "shared/routes_target.rb"),
        path.join(repo, "config/routes.rb")
      );
      symlinkSync(
        path.join(repo, "shared/schema_target.rb"),
        path.join(repo, "db/schema.rb")
      );
      symlinkCreated = true;
    } catch {
      // Ignore platforms without symlink permissions
    }

    if (!symlinkCreated) return;

    const mgr = new WorkspaceManager(undefined, {
      symbolIndexOptions: { activityPauseMs: 0 },
    });
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);
    await mgr.getSymbolIndexManager().ensureProjectIndexed(repo, undefined, { foreground: true });
    await mgr.getSymbolIndexManager().waitForReconciliation(repo);

    const idx = mgr.getSymbolIndexManager().getProjectIndex(repo);
    const routesAbs = path.join(repo, "config/routes.rb");
    const schemaAbs = path.join(repo, "db/schema.rb");
    expect(idx.hasFileKey(routesAbs.toLowerCase())).toBe(false);
    expect(idx.hasFileKey(schemaAbs.toLowerCase())).toBe(false);

    mgr.dispose();
  });

  it("VL2: resolves unqualified receiverHint lexically within module Billing when top-level Order also exists, while isolating Auditable vs Admin::Auditable", async () => {
    const repo = createTempTree({
      "Gemfile": 'gem "rails", "~> 7.1"\n',
      "app/models/order.rb": [
        "class Order",
        "  def bill",
        "    :top_level",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/billing/order.rb": [
        "module Billing",
        "  class Order",
        "    def bill",
        "      :billing",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/services/billing/runner.rb": [
        "module Billing",
        "  class Runner",
        "    def run",
        "      o = Order.new",
        "      o.bill",
        "      top = ::Order.new",
        "      top.bill",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/auditable.rb": [
        "module Auditable",
        "  def check",
        "    ping_audit",
        "  end",
        "  private",
        "  def ping_audit",
        "    :root",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/admin/auditable.rb": [
        "module Admin",
        "  class Auditable",
        "    def check",
        "      ping_audit",
        "    end",
        "    private",
        "    def ping_audit",
        "      :admin",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const mgr = new WorkspaceManager(undefined, {
      symbolIndexOptions: { activityPauseMs: 0 },
    });
    mgr.setWorkspaceFolders([pathToFileURL(repo).href]);
    await mgr.getSymbolIndexManager().ensureProjectIndexed(repo, undefined, { foreground: true });

    const billingOrderAbs = path.join(repo, "app/models/billing/order.rb");
    const billingOrderUri = pathToFileURL(billingOrderAbs).href;
    const billingOrderText = readFileSync(billingOrderAbs, "utf8");
    const runnerUri = pathToFileURL(path.join(repo, "app/services/billing/runner.rb")).href;

    // 1. References on `Billing::Order#bill` (line 2) include `o.bill` (line 4) and exclude `top.bill` (`::Order.new`, line 6)
    const refs = await mgr.getReferences(
      billingOrderUri,
      { line: 2, character: 9 },
      true,
      { version: 1, text: billingOrderText }
    );
    expect(refs.some((r) => r.uri === runnerUri && r.range.start.line === 4)).toBe(true);
    expect(refs.some((r) => r.uri === runnerUri && r.range.start.line === 6)).toBe(false);

    // 2. `Auditable#ping_audit` remains isolated from `Admin::Auditable#ping_audit`
    const rootAudAbs = path.join(repo, "app/models/auditable.rb");
    const rootAudUri = pathToFileURL(rootAudAbs).href;
    const rootAudText = readFileSync(rootAudAbs, "utf8");
    const adminAudUri = pathToFileURL(path.join(repo, "app/models/admin/auditable.rb")).href;

    const audRefs = await mgr.getReferences(
      rootAudUri,
      { line: 5, character: 8 },
      true,
      { version: 1, text: rootAudText }
    );
    expect(audRefs.some((r) => r.uri === rootAudUri)).toBe(true);
    expect(audRefs.some((r) => r.uri === adminAudUri)).toBe(false);

    mgr.dispose();
  });
});

describe("v0.3.5 Rails Version Gating & Cached Lockfile/Gemfile Detection", () => {
  it("gates Rails/FindBy on Rails >= 4.0 and Rails context (skips 3.2 explicit, Gemfile.lock 3.2, and plain Ruby; fires on 4.0+ and unknown Rails context)", async () => {
    const engine = new LintEngine(ALL_RULES);
    const snippet = 'User.where(email: email).first\nOrder.where("status = ?", "open").take\n';

    // 1. Explicit TargetRailsVersion: 3.2 -> skipped
    const resExplicit32 = await engine.lint(
      snippet,
      "/repo/app/models/user.rb",
      makeConfig(3.2),
      "/repo"
    );
    expect(resExplicit32.offenses.filter((o) => o.code === "Rails/FindBy")).toHaveLength(0);

    // 2. Gemfile.lock pinning rails (3.2.22.5) -> skipped
    const repoRails32 = createTempTree({
      "Gemfile.lock": "GEM\n  specs:\n    rails (3.2.22.5)\n",
      "app/models/user.rb": snippet,
    });
    const cfgRails32 = loadWorkspaceConfig(repoRails32, null);
    expect(cfgRails32.targetRailsVersionParts).toEqual({ major: 3, minor: 2 });
    const resLock32 = await engine.lint(
      snippet,
      path.join(repoRails32, "app/models/user.rb"),
      cfgRails32,
      repoRails32
    );
    expect(resLock32.offenses.filter((o) => o.code === "Rails/FindBy")).toHaveLength(0);

    // 3. Gemfile.lock pinning activerecord (3.2.22.5) without `rails` -> skipped
    const repoAr32 = createTempTree({
      "Gemfile.lock": "GEM\n  specs:\n    activerecord (3.2.22.5)\n",
      "app/models/user.rb": snippet,
    });
    const cfgAr32 = loadWorkspaceConfig(repoAr32, null);
    expect(cfgAr32.targetRailsVersionParts).toEqual({ major: 3, minor: 2 });
    const resAr32 = await engine.lint(
      snippet,
      path.join(repoAr32, "app/models/user.rb"),
      cfgAr32,
      repoAr32
    );
    expect(resAr32.offenses.filter((o) => o.code === "Rails/FindBy")).toHaveLength(0);

    // 4. Plain non-Rails Ruby library (e.g., Sequel under lib/, targetRailsVersion: null) -> skipped
    const resPlain = await engine.lint(
      snippet,
      "/repo/lib/sequel_repo.rb",
      makeConfig(null),
      "/repo"
    );
    expect(resPlain.offenses.filter((o) => o.code === "Rails/FindBy")).toHaveLength(0);

    // 5. Rails 4.0+ -> fires
    const res40 = await engine.lint(
      snippet,
      "/repo/app/models/user.rb",
      makeConfig(4.0),
      "/repo"
    );
    expect(res40.offenses.filter((o) => o.code === "Rails/FindBy")).toHaveLength(2);

    // 6. Rails context (`app/...`) with unknown version (`null`) -> fires
    const resUnknownRails = await engine.lint(
      snippet,
      "/repo/app/models/user.rb",
      makeConfig(null),
      "/repo"
    );
    expect(resUnknownRails.offenses.filter((o) => o.code === "Rails/FindBy")).toHaveLength(2);
  });

  it("gates Rails/WhereNot on Rails >= 4.0 (explicit 3.2 & Gemfile.lock 3.2 skipped; 4.0+ fires)", async () => {
    const engine = new LintEngine(ALL_RULES);
    const snippet = 'User.where("deleted_at IS NOT NULL")\nUser.where("status != ?", "archived")\n';

    const resExplicit32 = await engine.lint(
      snippet,
      "/repo/app/models/user.rb",
      makeConfig(3.2),
      "/repo"
    );
    expect(resExplicit32.offenses.filter((o) => o.code === "Rails/WhereNot")).toHaveLength(0);

    const repo32 = createTempTree({
      "Gemfile.lock": "GEM\n  specs:\n    rails (3.2.22.5)\n",
      "app/models/user.rb": snippet,
    });
    const cfg32 = loadWorkspaceConfig(repo32, null);
    const resLock32 = await engine.lint(
      snippet,
      path.join(repo32, "app/models/user.rb"),
      cfg32,
      repo32
    );
    expect(resLock32.offenses.filter((o) => o.code === "Rails/WhereNot")).toHaveLength(0);

    const res40 = await engine.lint(
      snippet,
      "/repo/app/models/user.rb",
      makeConfig(4.0),
      "/repo"
    );
    expect(res40.offenses.filter((o) => o.code === "Rails/WhereNot")).toHaveLength(2);
  });

  it("gates Rails/NegateInclude on Rails >= 3.1, Rails/Pluck on >= 3.2, and Rails/SaveBang .update! on >= 4.0", async () => {
    const engine = new LintEngine(ALL_RULES);

    const negCode = "return if !roles.include?(user.role)\n";
    expect(
      (await engine.lint(negCode, "/repo/app/models/user.rb", makeConfig(3.0), "/repo"))
        .offenses.filter((o) => o.code === "Rails/NegateInclude")
    ).toHaveLength(0);
    expect(
      (await engine.lint(negCode, "/repo/app/models/user.rb", makeConfig(3.1), "/repo"))
        .offenses.filter((o) => o.code === "Rails/NegateInclude")
    ).toHaveLength(1);

    const pluckCode = "User.where(active: true).map(&:email)\n";
    expect(
      (await engine.lint(pluckCode, "/repo/app/models/user.rb", makeConfig(3.1), "/repo"))
        .offenses.filter((o) => o.code === "Rails/Pluck")
    ).toHaveLength(0);
    expect(
      (await engine.lint(pluckCode, "/repo/app/models/user.rb", makeConfig(3.2), "/repo"))
        .offenses.filter((o) => o.code === "Rails/Pluck")
    ).toHaveLength(1);

    const saveBangCode = [
      "def perform(user)",
      "  user.save",
      "  user.update(active: true)",
      "  :ok",
      "end",
      "",
    ].join("\n");
    const sb32 = (
      await engine.lint(saveBangCode, "/repo/app/services/sync.rb", makeConfig(3.2), "/repo")
    ).offenses.filter((o) => o.code === "Rails/SaveBang");
    expect(sb32).toHaveLength(1);
    expect(sb32[0]!.message).toContain("save!");

    const sb40 = (
      await engine.lint(saveBangCode, "/repo/app/services/sync.rb", makeConfig(4.0), "/repo")
    ).offenses.filter((o) => o.code === "Rails/SaveBang");
    expect(sb40).toHaveLength(2);
  });

  it("parses exact 4-space Gemfile.lock specs (ignoring 6-space deps and unrelated gems), honors TargetRailsVersion override, and invalidates cache on (mtimeMs, size) change", () => {
    clearRailsVersionCacheForTests();

    const repo = createTempTree({
      "Gemfile.lock": [
        "GEM",
        "  remote: https://rubygems.org/",
        "  specs:",
        "    actionpack (5.2.8)",
        "      rails (~> 3.2)",
        "    rails-html-sanitizer (1.6.0)",
        "    railties (6.0.1)",
        "    activerecord (5.2.8)",
        "",
        "DEPENDENCIES",
        "  rails (~> 3.2)",
        "",
      ].join("\n"),
    });

    // Ignores 6-space `      rails (~> 3.2)` and `rails-html-sanitizer`; prefers `activerecord` (5.2) over `railties` (6.0)
    expect(resolveTargetRailsVersionParts(repo)).toEqual({ major: 5, minor: 2 });

    // Explicit `.prismcop.yml` `TargetRailsVersion` (string or numeric) overrides `Gemfile.lock`
    writeFileSync(
      path.join(repo, ".prismcop.yml"),
      'AllCops:\n  TargetRailsVersion: "3.2"\n',
      "utf8"
    );
    expect(loadWorkspaceConfig(repo, null).targetRailsVersionParts).toEqual({
      major: 3,
      minor: 2,
    });
    unlinkSync(path.join(repo, ".prismcop.yml"));

    // Updating `Gemfile.lock` (changing content/size/mtime) invalidates the `(mtimeMs, size)` cache immediately
    const lockPath = path.join(repo, "Gemfile.lock");
    writeFileSync(
      lockPath,
      "GEM\n  specs:\n    rails (3.2.22.5)\n    activerecord (3.2.22.5)\n",
      "utf8"
    );
    const future = new Date(Date.now() + 5000);
    utimesSync(lockPath, future, future);
    expect(resolveTargetRailsVersionParts(repo)).toEqual({ major: 3, minor: 2 });
  });

  it("falls back to Gemfile pinned constraints while ignoring commented lines and open-ended ranges", () => {
    clearRailsVersionCacheForTests();

    const repoPinned = createTempTree({
      Gemfile: [
        "# gem 'rails', '7.1.0'",
        "gem 'rails', '~> 3.2.0'",
        "",
      ].join("\n"),
    });
    expect(resolveTargetRailsVersionParts(repoPinned)).toEqual({
      major: 3,
      minor: 2,
    });

    const repoExactEq = createTempTree({
      Gemfile: 'gem "rails", "= 4.2.11"\n',
    });
    expect(resolveTargetRailsVersionParts(repoExactEq)).toEqual({
      major: 4,
      minor: 2,
    });

    const repoOpenEnded = createTempTree({
      Gemfile: [
        "# gem 'rails', '3.2.0'",
        "gem 'rails', '>= 3.0'",
        "gem 'activerecord', '< 5'",
        "",
      ].join("\n"),
    });
    expect(resolveTargetRailsVersionParts(repoOpenEnded)).toBeNull();
  });

  it("CLI JSON smoke test on a Rails 3.2 fixture reports 0 Rails/FindBy and 0 Rails/WhereNot offenses", async () => {
    const repo = createTempTree({
      "Gemfile.lock": [
        "GEM",
        "  remote: https://rubygems.org/",
        "  specs:",
        "    rails (3.2.22.5)",
        "    activerecord (3.2.22.5)",
        "",
      ].join("\n"),
      "app/models/legacy_user.rb": [
        "# frozen_string_literal: true",
        "",
        "# Legacy Rails 3.2 model.",
        "class LegacyUser < ActiveRecord::Base",
        "  def self.find_active(email)",
        '    where("deleted_at IS NOT NULL").where(email: email).first',
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    let out = "";
    let err = "";
    await runCli(["--no-cache", "--format", "json", "."], {
      cwd: repo,
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        err += s;
      },
    });

    expect(err).toBe("");
    const parsed = JSON.parse(out) as {
      files: Array<{ offenses: Array<{ cop_name: string }> }>;
    };
    const allCops = parsed.files.flatMap((f) => f.offenses.map((o) => o.cop_name));
    expect(allCops).not.toContain("Rails/FindBy");
    expect(allCops).not.toContain("Rails/WhereNot");
  });
});
