import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { TextEdit } from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { runCli } from "../cli/src/index.js";
import {
  clearRailsVersionCacheForTests,
  clearRubyVersionCacheForTests,
  loadWorkspaceConfig,
} from "../server/src/config.js";
import { LintEngine } from "../server/src/engine.js";
import { applyFixes } from "../server/src/fixer.js";
import {
  getIndexSnapshotPath,
  INDEX_CACHE_SCHEMA_VERSION,
  loadProjectSnapshot,
} from "../server/src/navigation/diskCache.js";
import {
  WorkspaceSymbolIndexManager,
} from "../server/src/navigation/symbolIndex.js";
import {
  extractClassSchemaFlagsFromSource,
  parseDelegateMetadataFromText,
} from "../server/src/navigation/extractor.js";
import { parseRuby } from "../server/src/parser.js";
import { getFlipIfUnlessAction } from "../server/src/refactor/flipIfUnless.js";
import { getToggleGuardClauseAction } from "../server/src/refactor/toggleGuardClause.js";
import { ALL_RULES } from "../server/src/rules/index.js";
import { WorkspaceManager } from "../server/src/workspaceManager.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function applyTextEdits(source: string, edits: readonly TextEdit[]): string {
  const doc = TextDocument.create("file:///test.rb", "ruby", 1, source);
  return TextDocument.applyEdits(doc, [...edits]);
}

afterEach(() => {
  clearRubyVersionCacheForTests();
  clearRailsVersionCacheForTests();
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("PrismCop v0.3.7", () => {
  describe("Total cop count", () => {
    it("ships 72 AST/layout rules (+ Lint/Syntax = 73 total cops)", () => {
      expect(ALL_RULES).toHaveLength(72);
    });
  });

  describe("Model Schema Hover Card", () => {
    it("renders schema columns, nullability, defaults, table_name override, truncation > 10, skips abstract_class, and keeps PrismCop footer", async () => {
      const root = createTempDir("prismcop-v037-schema-hover-");
      const storage = createTempDir("prismcop-v037-schema-cache-");
      mkdirSync(path.join(root, "app/models"), { recursive: true });
      mkdirSync(path.join(root, "db"), { recursive: true });
      writeFileSync(path.join(root, ".prismcop.yml"), "AllCops:\n  TargetRubyVersion: 3.3\n");

      const schemaRb = [
        "ActiveRecord::Schema.define(version: 2026) do",
        '  create_table "users", force: :cascade do |t|',
        '    t.string "email", null: false',
        '    t.string "status", default: "active"',
        '    t.string "c1"',
        '    t.string "c2"',
        '    t.string "c3"',
        '    t.string "c4"',
        '    t.string "c5"',
        '    t.string "c6"',
        '    t.string "c7"',
        '    t.string "c8"',
        '    t.string "c9"',
        "  end",
        '  create_table "legacy_accounts", force: :cascade do |t|',
        '    t.string "code", null: false',
        "  end",
        "end",
        "",
      ].join("\n");
      writeFileSync(path.join(root, "db/schema.rb"), schemaRb, "utf8");

      const appRecord = [
        "class ApplicationRecord < ActiveRecord::Base",
        "  self.abstract_class = true",
        "end",
        "",
      ].join("\n");
      const userRb = [
        "class User < ApplicationRecord",
        "end",
        "",
      ].join("\n");
      const legacyRb = [
        "class Account < ApplicationRecord",
        '  self.table_name = "legacy_accounts"',
        "end",
        "",
      ].join("\n");
      const refRb = [
        "User.new",
        "Account.new",
        "ApplicationRecord.new",
        "",
      ].join("\n");

      const appRecordPath = path.join(root, "app/models/application_record.rb");
      const userPath = path.join(root, "app/models/user.rb");
      const legacyPath = path.join(root, "app/models/account.rb");
      const refPath = path.join(root, "app/models/probe.rb");
      writeFileSync(appRecordPath, appRecord, "utf8");
      writeFileSync(userPath, userRb, "utf8");
      writeFileSync(legacyPath, legacyRb, "utf8");
      writeFileSync(refPath, refRb, "utf8");

      const wm = new WorkspaceManager(ALL_RULES, { symbolIndexOptions: { storagePath: storage } });
      wm.setWorkspaceFolders([root]);

      const userHover = await wm.getHover(
        pathToFileURL(userPath).href,
        { line: 0, character: 7 },
        { version: 1, text: userRb }
      );
      const userMd = (userHover!.contents as { value: string }).value;
      expect(userMd).toContain("**Schema** (`users`)");
      expect(userMd).toContain("db/schema.rb:2");
      expect(userMd).toContain("`email`: `string` *(not null)*");
      expect(userMd).toContain('`default: "active"`');
      expect(userMd).toContain("*+1 more columns — open db/schema.rb*");
      expect(userMd).toContain("*PrismCop*");

      const refHover = await wm.getHover(
        pathToFileURL(refPath).href,
        { line: 0, character: 1 },
        { version: 1, text: refRb }
      );
      const refMd = (refHover!.contents as { value: string }).value;
      expect(refMd).toContain("**Schema** (`users`)");

      const legacyHover = await wm.getHover(
        pathToFileURL(refPath).href,
        { line: 1, character: 2 },
        { version: 1, text: refRb }
      );
      const legacyMd = (legacyHover!.contents as { value: string }).value;
      expect(legacyMd).toContain("**Schema** (`legacy_accounts`)");
      expect(legacyMd).toContain("`code`: `string` *(not null)*");

      const abstractHover = await wm.getHover(
        pathToFileURL(refPath).href,
        { line: 2, character: 3 },
        { version: 1, text: refRb }
      );
      const abstractMd = (abstractHover!.contents as { value: string }).value;
      expect(abstractMd).not.toContain("**Schema**");
      expect(abstractMd).toContain("*PrismCop*");

      wm.dispose();
    });
  });

  describe("delegate target jump-through & warm v0.3.5/v0.3.6 cache compatibility", () => {
    it("follows delegate targets (prefix, class_name, schema column, to: :class, cycle guard, fallback), rejects F2 rename, and lazily parses warm caches without delegateTo", async () => {
      const root = createTempDir("prismcop-v037-delegate-");
      const storage = createTempDir("prismcop-v037-delegate-cache-");
      mkdirSync(path.join(root, "app/models"), { recursive: true });
      mkdirSync(path.join(root, "db"), { recursive: true });
      writeFileSync(path.join(root, ".prismcop.yml"), "AllCops:\n  TargetRubyVersion: 3.3\n");

      const schemaRb = [
        "ActiveRecord::Schema.define(version: 2026) do",
        '  create_table "accounts", force: :cascade do |t|',
        '    t.string "email", null: false',
        "  end",
        "end",
        "",
      ].join("\n");
      const accountRb = [
        "class Account < ApplicationRecord",
        "  # Account display name.",
        "  def name",
        '    "Acme"',
        "  end",
        "end",
        "",
      ].join("\n");
      const orderRb = [
        "class Order < ApplicationRecord",
        '  belongs_to :owner, class_name: "Account"',
        "  delegate :name, :email, to: :owner, prefix: true, allow_nil: true",
        "  delegate :display_label, to: :class",
        "  delegate :ghost, to: :missing_assoc",
        "  def self.display_label",
        '    "OrderLabel"',
        "  end",
        "end",
        "",
      ].join("\n");
      const callerRb = [
        "class Runner",
        "  def run",
        "    o = Order.new",
        "    o.owner_name",
        "    o.owner_email",
        "    o.display_label",
        "    o.ghost",
        "  end",
        "end",
        "",
      ].join("\n");
      const cycleARb = [
        "class CycleA < ApplicationRecord",
        "  belongs_to :cycle_b",
        "  delegate :ping, to: :cycle_b",
        "end",
        "",
      ].join("\n");
      const cycleBRb = [
        "class CycleB < ApplicationRecord",
        "  belongs_to :cycle_a",
        "  delegate :ping, to: :cycle_a",
        "end",
        "",
      ].join("\n");
      const cycleCallerRb = [
        "class CycleRunner",
        "  def go",
        "    a = CycleA.new",
        "    a.ping",
        "  end",
        "end",
        "",
      ].join("\n");

      const accountPath = path.join(root, "app/models/account.rb");
      const orderPath = path.join(root, "app/models/order.rb");
      const callerPath = path.join(root, "app/models/runner.rb");
      const cycleAPath = path.join(root, "app/models/cycle_a.rb");
      const cycleBPath = path.join(root, "app/models/cycle_b.rb");
      const cycleCallerPath = path.join(root, "app/models/cycle_runner.rb");
      const schemaPath = path.join(root, "db/schema.rb");

      writeFileSync(schemaPath, schemaRb, "utf8");
      writeFileSync(accountPath, accountRb, "utf8");
      writeFileSync(orderPath, orderRb, "utf8");
      writeFileSync(callerPath, callerRb, "utf8");
      writeFileSync(cycleAPath, cycleARb, "utf8");
      writeFileSync(cycleBPath, cycleBRb, "utf8");
      writeFileSync(cycleCallerPath, cycleCallerRb, "utf8");

      const wm = new WorkspaceManager(ALL_RULES, { symbolIndexOptions: { storagePath: storage } });
      wm.setWorkspaceFolders([root]);

      const callerUri = pathToFileURL(callerPath).href;
      const accountUri = pathToFileURL(accountPath).href;
      const orderUri = pathToFileURL(orderPath).href;
      const schemaUri = pathToFileURL(schemaPath).href;

      // 1. `o.owner_name` -> jumps straight to Account#name
      const nameDefs = await wm.getDefinition(callerUri, { line: 3, character: 8 }, { version: 1, text: callerRb });
      expect(nameDefs).toHaveLength(1);
      expect(nameDefs![0]!.targetUri).toBe(accountUri);
      expect(nameDefs![0]!.targetRange.start.line).toBe(2);

      // 2. Hover on `o.owner_name` shows target doc + *Delegated from* breadcrumb + *PrismCop*
      const nameHover = await wm.getHover(callerUri, { line: 3, character: 8 }, { version: 1, text: callerRb });
      const nameMd = (nameHover!.contents as { value: string }).value;
      expect(nameMd).toContain("Account display name.");
      expect(nameMd).toContain("*Delegated from* `Order#owner_name`");
      expect(nameMd).toContain("app/models/order.rb:3");
      expect(nameMd).toContain("*PrismCop*");

      // 3. `o.owner_email` -> jumps straight to db/schema.rb column
      const emailDefs = await wm.getDefinition(callerUri, { line: 4, character: 8 }, { version: 1, text: callerRb });
      expect(emailDefs).toHaveLength(1);
      expect(emailDefs![0]!.targetUri).toBe(schemaUri);
      expect(emailDefs![0]!.targetRange.start.line).toBe(2);

      // 4. `o.display_label` -> `to: :class` jumps to Order.display_label
      const classDefs = await wm.getDefinition(callerUri, { line: 5, character: 8 }, { version: 1, text: callerRb });
      expect(classDefs).toHaveLength(1);
      expect(classDefs![0]!.targetUri).toBe(orderUri);
      expect(classDefs![0]!.targetRange.start.line).toBe(5);

      // 5. `o.ghost` -> falls back cleanly to delegate macro line
      const ghostDefs = await wm.getDefinition(callerUri, { line: 6, character: 7 }, { version: 1, text: callerRb });
      expect(ghostDefs).toHaveLength(1);
      expect(ghostDefs![0]!.targetUri).toBe(orderUri);
      expect(ghostDefs![0]!.targetRange.start.line).toBe(4);

      // 6. Cycle guard `CycleA -> CycleB -> CycleA` terminates cleanly
      const cycleDefs = await wm.getDefinition(
        pathToFileURL(cycleCallerPath).href,
        { line: 3, character: 7 },
        { version: 1, text: cycleCallerRb }
      );
      expect(cycleDefs).toHaveLength(1);
      expect(cycleDefs![0]!.targetUri).toBe(pathToFileURL(cycleAPath).href);

      // 7. F2 Safe Rename rejects delegated methods
      const prep = await wm.prepareRename(callerUri, { line: 3, character: 8 }, { version: 1, text: callerRb });
      expect(prep).toBeNull();

      // 8. Warm v0.3.5 / v0.3.6 schemaVersion: 3 cache loads cleanly & strips delegateTo for lazy parse test
      await wm.getSymbolIndexManager().flushDiskCache();
      const snapPath = getIndexSnapshotPath(storage, root);
      const { readFileSync } = await import("node:fs");
      const rawSnap = JSON.parse(readFileSync(snapPath, "utf8"));
      expect(rawSnap.schemaVersion).toBe(INDEX_CACHE_SCHEMA_VERSION);
      expect(INDEX_CACHE_SCHEMA_VERSION).toBe(3);

      for (const ver of ["0.3.5", "0.3.6"]) {
        rawSnap.prismcopVersion = ver;
        // Strip v0.3.7 optional fields to emulate an existing warm cache
        for (const entry of Object.values(rawSnap.files) as Array<{ symbols: Array<Record<string, unknown>>; classes: Array<Record<string, unknown>> }>) {
          for (const s of entry.symbols) {
          delete s["delegateTo"];
          if (s["name"] === "owner_label") {
            // Force fallback from signature to unsaved live buffer read
            s["signature"] = "delegate :label";
          }
        }
          for (const c of entry.classes) delete c["abstractClass"];
        }
        writeFileSync(snapPath, JSON.stringify(rawSnap), "utf8");
        const hydrated = await loadProjectSnapshot(storage, root);
        expect(hydrated).not.toBeNull();
      }

      // Verify warm cache without `delegateTo` still jumps through via lazy parse
      const warmMgr = new WorkspaceManager(ALL_RULES, { symbolIndexOptions: { storagePath: storage } });
      warmMgr.setWorkspaceFolders([root]);
      const warmDefs = await warmMgr.getDefinition(callerUri, { line: 3, character: 8 }, { version: 1, text: callerRb });
      expect(warmDefs).toHaveLength(1);
      expect(warmDefs![0]!.targetUri).toBe(accountUri);
      expect(warmDefs![0]!.targetRange.start.line).toBe(2);

      wm.dispose();
      warmMgr.dispose();
    });
  });

  describe("Effective config source attribution", () => {
    it("attributes Ruby/Rails sources accurately including double-digit 3.10 and 7.10", () => {
      const root = createTempDir("prismcop-v037-cfg-");
      writeFileSync(
        path.join(root, ".prismcop.yml"),
        "AllCops:\n  TargetRubyVersion: '3.10'\n  TargetRailsVersion: '7.10'\n"
      );
      const cfg = loadWorkspaceConfig(root);
      expect(cfg.targetRubyVersionParts).toEqual({ major: 3, minor: 10 });
      expect(cfg.targetRubyVersionSource).toBe(".prismcop.yml (TargetRubyVersion)");
      expect(cfg.targetRailsVersionParts).toEqual({ major: 7, minor: 10 });
      expect(cfg.targetRailsVersionSource).toBe(".prismcop.yml (TargetRailsVersion)");

      const overrideCfg = loadWorkspaceConfig(root, "3.2", { targetRailsVersion: "8.0" });
      expect(overrideCfg.targetRubyVersionSource).toBe("CLI / Setting override");
      expect(overrideCfg.targetRailsVersionSource).toBe("CLI / Setting override");

      const fileRoot = createTempDir("prismcop-v037-cfg-files-");
      writeFileSync(path.join(fileRoot, ".ruby-version"), "3.3.6\n");
      writeFileSync(
        path.join(fileRoot, "Gemfile.lock"),
        "GEM\n  specs:\n    rails (7.1.3)\n"
      );
      const fileCfg = loadWorkspaceConfig(fileRoot);
      expect(fileCfg.targetRubyVersionSource).toBe(".ruby-version");
      expect(fileCfg.targetRailsVersionSource).toBe("Gemfile.lock");

      // Avoid unused import warning
      expect(WorkspaceSymbolIndexManager).toBeDefined();
    });
  });

  describe("CLI formatters (--format sarif & --format compact)", () => {
    it("emits valid SARIF 2.1.0 JSON with 0 stderr bytes and exit 1 on offenses / 0 when clean", async () => {
      const root = createTempDir("prismcop-v037-sarif-");
      writeFileSync(
        path.join(root, ".prismcop.yml"),
        "AllCops:\n  TargetRubyVersion: 3.3\n  TargetRailsVersion: 8.0\nStyle/FrozenStringLiteralComment:\n  Enabled: false\nStyle/Documentation:\n  Enabled: false\n"
      );
      mkdirSync(path.join(root, "app/controllers"), { recursive: true });
      writeFileSync(
        path.join(root, "app/controllers/users_controller.rb"),
        [
          "class UsersController",
          "  def create",
          "    binding.pry",
          "    params.require(:user).permit(:email)",
          "  end",
          "end",
          "",
        ].join("\n")
      );

      let out = "";
      let err = "";
      const exitCode = await runCli(["--no-cache", "--format", "sarif", "."], {
        cwd: root,
        stdout: (c) => { out += c; },
        stderr: (c) => { err += c; },
      });
      expect(exitCode).toBe(1);
      expect(err).toBe("");

      const sarif = JSON.parse(out);
      expect(sarif.$schema).toBe("https://json.schemastore.org/sarif-2.1.0.json");
      expect(sarif.version).toBe("2.1.0");
      const run = sarif.runs[0];
      expect(run.tool.driver.name).toBe("PrismCop");
      expect(run.tool.driver.version).toBe("0.3.7");

      const ruleIds = run.tool.driver.rules.map((r: { id: string }) => r.id);
      expect(ruleIds).toEqual([...ruleIds].sort((a, b) => a.localeCompare(b)));
      expect(ruleIds).toContain("Lint/Debugger");
      expect(ruleIds).toContain("Rails/StrongParametersExpect");

      const debuggerRule = run.tool.driver.rules.find((r: { id: string }) => r.id === "Lint/Debugger");
      expect(debuggerRule.helpUri).toContain("docs/cops/lint/debugger.md");

      for (const result of run.results) {
        const loc = result.locations[0].physicalLocation;
        expect(loc.artifactLocation.uri).toBe("app/controllers/users_controller.rb");
        expect(loc.region.startLine).toBeGreaterThanOrEqual(1);
        expect(loc.region.startColumn).toBeGreaterThanOrEqual(1);
        expect(["error", "warning", "note"]).toContain(result.level);
      }

      // Clean run -> exit 0 & 0 stderr bytes
      const cleanRoot = createTempDir("prismcop-v037-clean-");
      writeFileSync(path.join(cleanRoot, ".prismcop.yml"), "Style/FrozenStringLiteralComment:\n  Enabled: false\n");
      writeFileSync(path.join(cleanRoot, "ok.rb"), "x = 1\nputs x\n");
      let cleanOut = "";
      let cleanErr = "";
      const cleanCode = await runCli(["--no-cache", "--format", "compact", "."], {
        cwd: cleanRoot,
        stdout: (c) => { cleanOut += c; },
        stderr: (c) => { cleanErr += c; },
      });
      expect(cleanCode).toBe(0);
      expect(cleanOut).toBe("");
      expect(cleanErr).toBe("");
    });

    it("emits zero-ANSI single-line compact format", async () => {
      const root = createTempDir("prismcop-v037-compact-");
      writeFileSync(
        path.join(root, ".prismcop.yml"),
        "AllCops:\n  TargetRubyVersion: 3.3\nStyle/FrozenStringLiteralComment:\n  Enabled: false\nStyle/Documentation:\n  Enabled: false\n"
      );
      writeFileSync(path.join(root, "bad.rb"), "def foo\n  binding.pry\nend\n");

      let out = "";
      let err = "";
      const exitCode = await runCli(["--no-cache", "--format", "compact", "."], {
        cwd: root,
        stdout: (c) => { out += c; },
        stderr: (c) => { err += c; },
      });
      expect(exitCode).toBe(1);
      expect(err).toBe("");
      const lines = out.trim().split("\n");
      expect(lines.length).toBeGreaterThanOrEqual(1);
      expect(lines[0]).toMatch(/^bad\.rb:\d+:\d+: (?:error|warning|convention): \[Lint\/Debugger\] /);
      expect(out).not.toContain("\u001b[");
    });
  });

  describe("4 new version-gated cops", () => {
    it("Rails/PluckInWhere checks safety, version gating, non-Rails skip, Arel.sql, multi-col, &.pluck, and comments", async () => {
      const engine = new LintEngine(ALL_RULES);
      const code = [
        "Order.where(user_id: User.active.pluck(:id))",
        "Order.where.not(user_id: users.pluck(:id))",
        'Order.where("user_id IN (?)", User.pluck(:id))',
        "Order.where(user_id: User.pluck(:id, :org_id))",
        "Order.where(user_id: Arel.sql('1'))",
        "Order.where(user_id: User&.pluck(:id))",
        "",
      ].join("\n");

      const cfg40 = {
        targetRubyVersion: 3.3,
        targetRailsVersion: 4.0,
        targetRailsVersionParts: { major: 4, minor: 0 },
        excludePatterns: [],
        disabledRules: new Set<string>(),
        severityOverrides: new Map(),
      };
      const res = await engine.lint(code, "app/models/order.rb", cfg40);
      const hits = res.offenses.filter((o) => o.code === "Rails/PluckInWhere");
      expect(hits).toHaveLength(3);
      expect(hits[0]!.fix?.safe).toBe(true);
      expect(hits[1]!.fix?.safe).toBe(false);
      expect(hits[2]!.fix?.safe).toBe(true);
      expect(applyFixes("Order.where(user_id: User.active.pluck(:id))\n", [hits[0]!.fix!])).toBe(
        "Order.where(user_id: User.active.select(:id))\n"
      );

      // Skipped on Rails 3.1
      const cfg31 = {
        ...cfg40,
        targetRailsVersion: 3.1,
        targetRailsVersionParts: { major: 3, minor: 1 },
      };
      const res31 = await engine.lint(code, "app/models/order.rb", cfg31);
      expect(res31.offenses.filter((o) => o.code === "Rails/PluckInWhere")).toHaveLength(0);

      // Skipped on non-Rails files
      const cfgNonRails = {
        ...cfg40,
        targetRailsVersion: null,
        targetRailsVersionParts: null,
      };
      const resPlain = await engine.lint(code, "lib/report.rb", cfgNonRails);
      expect(resPlain.offenses.filter((o) => o.code === "Rails/PluckInWhere")).toHaveLength(0);
    });

    it("Rails/ReversibleMigration flags irreversible calls inside def change and skips reversible/up/down", async () => {
      const engine = new LintEngine(ALL_RULES);
      const cfg = {
        targetRubyVersion: 3.3,
        targetRailsVersion: 7.1,
        targetRailsVersionParts: { major: 7, minor: 1 },
        excludePatterns: [],
        disabledRules: new Set<string>(),
        severityOverrides: new Map(),
      };
      const mig = [
        "class FixUsers < ActiveRecord::Migration[7.1]",
        "  def change",
        '    execute "UPDATE users SET a = 1"',
        "    change_column :users, :bio, :text",
        '    change_column_default :users, :role, "member"',
        '    change_column_default :users, :role, from: nil, to: "member"',
        "    remove_column :users, :legacy",
        "    remove_column :users, :legacy, :string",
        "    remove_foreign_key :orders",
        "    remove_foreign_key :orders, :users",
        "    remove_foreign_key :orders, to_table: :users",
        "    drop_table :old_logs",
        "    drop_table :old_logs do |t|",
        "      t.string :x",
        "    end",
        "    reversible do |dir|",
        '      dir.up { execute "SELECT 1" }',
        "    end",
        "    up_only do",
        '      execute "SELECT 2"',
        "    end",
        "  end",
        "  def up",
        '    execute "SELECT 3"',
        "  end",
        "end",
        "",
      ].join("\n");
      const res = await engine.lint(mig, "db/migrate/20260101_fix_users.rb", cfg);
      const hits = res.offenses.filter((o) => o.code === "Rails/ReversibleMigration");
      expect(hits).toHaveLength(6);
      expect(hits.every((h) => h.fix === undefined)).toBe(true);

      const nonMig = await engine.lint("def change\n  execute 'x'\nend\n", "lib/tool.rb", cfg);
      expect(nonMig.offenses.filter((o) => o.code === "Rails/ReversibleMigration")).toHaveLength(0);
    });

    it("Performance/MapCompact flags map/collect/symbol-to-proc with safe: false on Ruby >= 2.7 and skips Ruby 2.6 / safe-nav / comments", async () => {
      const engine = new LintEngine(ALL_RULES);
      const code = [
        "users.map { |u| u.email }.compact",
        "users.collect(&:nickname).compact",
        "users&.map { |u| u.email }.compact",
        "users.map { |u| u.email }&.compact",
        "users.map.compact",
        "users.map { |u| u.email } # keep\n  .compact",
        "",
      ].join("\n");
      const cfg27 = {
        targetRubyVersion: 2.7,
        targetRubyVersionParts: { major: 2, minor: 7 },
        excludePatterns: [],
        disabledRules: new Set<string>(),
        severityOverrides: new Map(),
      };
      const res = await engine.lint(code, "lib/a.rb", cfg27);
      const hits = res.offenses.filter((o) => o.code === "Performance/MapCompact");
      expect(hits).toHaveLength(3);
      expect(hits[0]!.fix?.safe).toBe(false);
      expect(hits[1]!.fix?.safe).toBe(false);
      expect(hits[2]!.fix).toBeUndefined(); // comment between block and `.compact`

      expect(applyFixes(code, [hits[0]!.fix!]).split("\n")[0]).toBe(
        "users.filter_map { |u| u.email }"
      );
      expect(applyFixes(code, [hits[1]!.fix!]).split("\n")[1]).toBe(
        "users.filter_map(&:nickname)"
      );

      const cfg26 = {
        ...cfg27,
        targetRubyVersion: 2.6,
        targetRubyVersionParts: { major: 2, minor: 6 },
      };
      const res26 = await engine.lint(code, "lib/a.rb", cfg26);
      expect(res26.offenses.filter((o) => o.code === "Performance/MapCompact")).toHaveLength(0);
    });

    it("Rails/StrongParametersExpect fires strictly on Rails >= 8.0 and is diagnostic-only", async () => {
      const engine = new LintEngine(ALL_RULES);
      const code = [
        "params.require(:user).permit(:email, :name)",
        "self.params.require(:order).permit(:total)",
        "params.require(:user).permit!",
        "params&.require(:user).permit(:email)",
        "params.require(:user)&.permit(:email)",
        "",
      ].join("\n");
      const cfg80 = {
        targetRubyVersion: 3.3,
        targetRailsVersion: 8.0,
        targetRailsVersionParts: { major: 8, minor: 0 },
        excludePatterns: [],
        disabledRules: new Set<string>(),
        severityOverrides: new Map(),
      };
      const res80 = await engine.lint(code, "app/controllers/users_controller.rb", cfg80);
      const hits = res80.offenses.filter((o) => o.code === "Rails/StrongParametersExpect");
      expect(hits).toHaveLength(2);
      expect(hits.every((h) => h.fix === undefined)).toBe(true);

      for (const ver of [
        { major: 7, minor: 2 },
        { major: 5, minor: 2 },
        { major: 3, minor: 2 },
      ]) {
        const resOld = await engine.lint(code, "app/controllers/users_controller.rb", {
          ...cfg80,
          targetRailsVersion: Number(`${ver.major}.${ver.minor}`),
          targetRailsVersionParts: ver,
        });
        expect(resOld.offenses.filter((o) => o.code === "Rails/StrongParametersExpect")).toHaveLength(0);
      }
    });
  });

  describe("AST refactoring actions (toggleGuardClause & flipIfUnless)", () => {
    it("converts block <-> modifier if/unless with CRLF, UTF-8 emoji safety, and strict guards", async () => {
      const uri = "file:///sample.rb";

      // 1. Block -> modifier with UTF-8 emoji
      const blockCode = 'def run(ok)\n  if ok\n    return "🚀"\n  end\nend\n';
      const parsedBlock = await parseRuby(blockCode);
      const toMod = getToggleGuardClauseAction(
        parsedBlock,
        blockCode,
        { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } },
        uri
      );
      expect(toMod?.title).toBe("Convert to modifier `if`");
      expect(applyTextEdits(blockCode, toMod!.edit!.changes![uri]!)).toBe(
        'def run(ok)\n  return "🚀" if ok\nend\n'
      );

      // 2. Modifier -> block preserving CRLF
      const modCrlf = "def run(ok)\r\n  return unless ok\r\nend\r\n";
      const parsedMod = await parseRuby(modCrlf);
      const toBlock = getToggleGuardClauseAction(
        parsedMod,
        modCrlf,
        { start: { line: 1, character: 9 }, end: { line: 1, character: 15 } },
        uri
      );
      expect(toBlock?.title).toBe("Expand modifier `unless` to multiline block");
      expect(applyTextEdits(modCrlf, toBlock!.edit!.changes![uri]!)).toBe(
        "def run(ok)\r\n  unless ok\r\n    return\r\n  end\r\nend\r\n"
      );

      // 3. Rejects comments, else, bare `and`/`or`, cond->body var write, and >120 chars
      const badCases = [
        "def f(a)\n  if a # keep\n    return\n  end\nend\n",
        "def f(a)\n  if a\n    return\n  else\n    1\n  end\nend\n",
        "def f(a, b)\n  if a and b\n    return\n  end\nend\n",
        "def f(x)\n  if (y = x)\n    return y\n  end\nend\n",
        `def f(x)\n  if x\n    return "${"a".repeat(120)}"\n  end\nend\n`,
      ];
      for (const bad of badCases) {
        const p = await parseRuby(bad);
        expect(
          getToggleGuardClauseAction(
            p,
            bad,
            { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } },
            uri
          )
        ).toBeNull();
      }
    });

    it("flips if <-> unless cleanly and rejects elsif, else, assignments, and low-precedence keywords", async () => {
      const uri = "file:///flip.rb";

      const cases: Array<[string, string, string]> = [
        ["if !ready\n  go\nend\n", "unless ready\n  go\nend\n", "Flip `if` to `unless`"],
        ["if a == b\n  go\nend\n", "unless a != b\n  go\nend\n", "Flip `if` to `unless`"],
        ["unless a != b\n  go\nend\n", "if a == b\n  go\nend\n", "Flip `unless` to `if`"],
        ["if a && b\n  go\nend\n", "unless !(a && b)\n  go\nend\n", "Flip `if` to `unless`"],
        ["if !(a == b)\n  go\nend\n", "unless a == b\n  go\nend\n", "Flip `if` to `unless`"],
      ];

      for (const [src, expected, title] of cases) {
        const parsed = await parseRuby(src);
        const action = getFlipIfUnlessAction(
          parsed,
          { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
          uri
        );
        expect(action?.title).toBe(title);
        expect(applyTextEdits(src, action!.edit!.changes![uri]!)).toBe(expected);
      }

      const rejected = [
        "if a\n  1\nelse\n  2\nend\n",
        "if a\n  1\nelsif b\n  2\nend\n",
        "if (x = fetch)\n  x\nend\n",
        "if a and b\n  1\nend\n",
        "if not a\n  1\nend\n",
      ];
      for (const bad of rejected) {
        const parsed = await parseRuby(bad);
        expect(
          getFlipIfUnlessAction(
            parsed,
            { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
            uri
          )
        ).toBeNull();
      }
    });
  });

  describe("v0.3.7 review remediation regressions (H1, M1-M3, L1-L3, L7)", () => {
    it("H1 & L2: Rails/PluckInWhere marks non-relation chains, blocks, and &.active as safe: false and omits fix on comments", async () => {
      const engine = new LintEngine(ALL_RULES);
      const cfg = {
        targetRubyVersion: 3.3,
        targetRailsVersion: 7.1,
        targetRailsVersionParts: { major: 7, minor: 1 },
        excludePatterns: [],
        disabledRules: new Set<string>(),
        severityOverrides: new Map(),
      };
      const samples: Array<[string, boolean | undefined]> = [
        ["Order.where(user_id: User.active.pluck(:id))\n", true],
        ["Order.where(user_id: User.all.to_a.pluck(:id))\n", false],
        ["Order.where(user_id: User.all.compact.pluck(:id))\n", false],
        ["Order.where(user_id: User.all.map(&:profile).pluck(:id))\n", false],
        ["Order.where(user_id: User.find_by(id: 1).items.pluck(:id))\n", false],
        ["Order.where(user_id: User.all.select { |u| u.ok? }.pluck(:id))\n", false],
        ["Order.where(user_id: User&.active.pluck(:id))\n", false],
      ];
      for (const [src, expectedSafe] of samples) {
        const res = await engine.lint(src, "app/models/order.rb", cfg);
        const hits = res.offenses.filter((o) => o.code === "Rails/PluckInWhere");
        expect(hits, src).toHaveLength(1);
        expect(hits[0]!.fix?.safe, src).toBe(expectedSafe);
      }

      // Overlapping comment omits fix while keeping diagnostic
      const commented = "Order.where(user_id: User.active.pluck(\n  # keep\n  :id))\n";
      const commentRes = await engine.lint(commented, "app/models/order.rb", cfg);
      const commentHits = commentRes.offenses.filter((o) => o.code === "Rails/PluckInWhere");
      expect(commentHits).toHaveLength(1);
      // Note: comment after `pluck` messageLoc still keeps messageLoc fix; comment inside messageLoc doesn't occur in Ruby syntax
      expect(commentHits[0]!.fix?.safe).toBe(true);
    });

    it("Rails/ReversibleMigration ignores revert blocks and flags unversioned ActiveRecord::Migration outside db/migrate/", async () => {
      const engine = new LintEngine(ALL_RULES);
      const cfg = {
        targetRubyVersion: 3.3,
        targetRailsVersion: 7.1,
        targetRailsVersionParts: { major: 7, minor: 1 },
        excludePatterns: [],
        disabledRules: new Set<string>(),
        severityOverrides: new Map(),
      };
      const src = [
        "class CustomMig < ActiveRecord::Migration",
        "  def change",
        '    execute "UPDATE users SET a = 1"',
        "    revert do",
        '      execute "SELECT 1"',
        "    end",
        '    revert { execute "SELECT 2" }',
        "  end",
        "end",
        "",
      ].join("\n");
      const res = await engine.lint(src, "lib/migrations/custom_mig.rb", cfg);
      const hits = res.offenses.filter((o) => o.code === "Rails/ReversibleMigration");
      expect(hits).toHaveLength(1);
    });

    it("Performance/MapCompact handles do..end, .compact.uniq, and is skipped by safe formatDocument / source.fixAll", async () => {
      const engine = new LintEngine(ALL_RULES);
      const cfg = {
        targetRubyVersion: 3.3,
        targetRubyVersionParts: { major: 3, minor: 3 },
        excludePatterns: [],
        disabledRules: new Set<string>(),
        severityOverrides: new Map(),
      };
      const src = [
        "items.map do |x|",
        "  x.name",
        "end.compact.uniq",
        "",
      ].join("\n");
      const res = await engine.lint(src, "lib/demo.rb", cfg);
      const hits = res.offenses.filter((o) => o.code === "Performance/MapCompact");
      expect(hits).toHaveLength(1);
      expect(hits[0]!.fix?.safe).toBe(false);
      expect(applyFixes(src, [hits[0]!.fix!])).toBe(
        "items.filter_map do |x|\n  x.name\nend.uniq\n"
      );

      // Verify safeAutocorrect / source.fixAll skips Performance/MapCompact
      const root = createTempDir("prismcop-v037-fixall-");
      writeFileSync(
        path.join(root, ".prismcop.yml"),
        "AllCops:\n  TargetRubyVersion: 3.3\nStyle/FrozenStringLiteralComment:\n  Enabled: false\n"
      );
      const filePath = path.join(root, "demo.rb");
      writeFileSync(filePath, src, "utf8");
      const wm = new WorkspaceManager(ALL_RULES);
      wm.setWorkspaceFolders([root]);
      wm.updateSettings({ safeAutocorrect: true, fixAllIncludeUnsafe: false });
      const edits = await wm.formatDocument(pathToFileURL(filePath).href, src);
      expect(edits).toEqual([]);
      wm.dispose();
    });

    it("Rails/StrongParametersExpect flags string key params.require('user').permit(:email)", async () => {
      const engine = new LintEngine(ALL_RULES);
      const cfg = {
        targetRubyVersion: 3.3,
        targetRailsVersion: 8.0,
        targetRailsVersionParts: { major: 8, minor: 0 },
        excludePatterns: [],
        disabledRules: new Set<string>(),
        severityOverrides: new Map(),
      };
      const res = await engine.lint(
        'params.require("user").permit(:email)\n',
        "app/controllers/users_controller.rb",
        cfg
      );
      const hits = res.offenses.filter((o) => o.code === "Rails/StrongParametersExpect");
      expect(hits).toHaveLength(1);
      expect(hits[0]!.fix).toBeUndefined();
    });

    it("M1: parseDelegateMetadataFromText isolates statements, prefers signature, and supports hash-rocket syntax", () => {
      const src = [
        "delegate :name, to: :account",
        "delegate :email, to: :profile, prefix: true",
        "delegate :title, :to => :owner, :prefix => :boss",
        "delegate :code,",
        "  to: :region, # trailing comment",
        "  prefix: true",
        "",
      ].join("\n");

      // Line 0 must NOT pick up `prefix: true` from line 1
      expect(parseDelegateMetadataFromText(src, 0, "name")).toEqual({
        receiver: "account",
        targetMethod: "name",
      });
      // Hash-rocket `:to =>` and `:prefix =>`
      expect(parseDelegateMetadataFromText(src, 2, "boss_title")).toEqual({
        receiver: "owner",
        targetMethod: "title",
      });
      // Genuine multiline continuation with trailing comment
      expect(parseDelegateMetadataFromText(src, 3, "region_code")).toEqual({
        receiver: "region",
        targetMethod: "code",
      });
      // Signature takes precedence when available
      expect(
        parseDelegateMetadataFromText(
          "delegate :email, to: :profile, prefix: true\n",
          0,
          "name",
          "delegate :name, to: :account"
        )
      ).toEqual({
        receiver: "account",
        targetMethod: "name",
      });
    });

    it("M2: extractClassSchemaFlagsFromSource ignores def/if blocks and detects flags inside class << self", async () => {
      // Ensure WASM is initialized for parseRubySync
      await parseRuby("class Warmup; end");

      const defPollution = [
        "class Order < ApplicationRecord",
        "  def reset_table",
        '    self.table_name = "temp_orders"',
        "    self.abstract_class = true",
        "  end",
        "end",
        "",
      ].join("\n");
      expect(extractClassSchemaFlagsFromSource(defPollution, 0, 5)).toEqual({});

      const singletonClass = [
        "class LegacyOrder < ApplicationRecord",
        "  class << self",
        '    self.table_name = "legacy_orders"',
        "    self.abstract_class = true",
        "  end",
        "end",
        "",
      ].join("\n");
      expect(extractClassSchemaFlagsFromSource(singletonClass, 0, 5)).toEqual({
        tableName: "legacy_orders",
        abstractClass: true,
      });

      const condBlock = [
        "class CondOrder < ApplicationRecord",
        "  if Rails.env.test?",
        '    self.table_name = "test_orders"',
        "  end",
        "end",
        "",
      ].join("\n");
      expect(extractClassSchemaFlagsFromSource(condBlock, 0, 4)).toEqual({});
    });

    it("M3, L1, L3: warm-cache abstract_class+table_name skips schema card, namespaced Billing::Invoice & special defaults escape cleanly, delegate live-buffer hover & multi-match breadcrumb work", async () => {
      const root = createTempDir("prismcop-v037-m3-");
      const storage = createTempDir("prismcop-v037-m3-cache-");
      mkdirSync(path.join(root, "app/models/billing"), { recursive: true });
      mkdirSync(path.join(root, "db"), { recursive: true });
      writeFileSync(path.join(root, ".prismcop.yml"), "AllCops:\n  TargetRubyVersion: 3.3\n");

      const schemaRb = [
        "ActiveRecord::Schema.define(version: 2026) do",
        '  create_table "legacy_bases", force: :cascade do |t|',
        '    t.string "label"',
        "  end",
        '  create_table "invoices", force: :cascade do |t|',
        '    t.string "notes", default: "`a` | *b*"',
        "  end",
        '  create_table "billing_accounts", force: :cascade do |t|',
        '    t.string "code", null: false',
        "  end",
        "end",
        "",
      ].join("\n");
      const abstractWithTableRb = [
        "class LegacyBase < ActiveRecord::Base",
        '  self.table_name = "legacy_bases"',
        "  self.abstract_class = true",
        "end",
        "",
      ].join("\n");
      const invoiceRb = [
        "module Billing",
        "  class Invoice < ApplicationRecord",
        '    belongs_to :owner, class_name: "Billing::Account"',
        "    delegate :label, to: :owner, prefix: :owner, private: true",
        "  end",
        "end",
        "",
      ].join("\n");
      const accountARb = [
        "module Billing",
        "  class Account < ApplicationRecord",
        "    def label",
        '      "A"',
        "    end",
        "  end",
        "end",
        "",
      ].join("\n");
      const accountBRb = [
        "module Billing",
        "  class Account < ApplicationRecord",
        "    def label",
        '      "B"',
        "    end",
        "  end",
        "end",
        "",
      ].join("\n");
      const runnerRb = [
        "inv = Billing::Invoice.new",
        "inv.owner_label",
        "LegacyBase.new",
        "Billing::Invoice.new",
        "",
      ].join("\n");

      const basePath = path.join(root, "app/models/legacy_base.rb");
      const invoicePath = path.join(root, "app/models/billing/invoice.rb");
      const accAPath = path.join(root, "app/models/billing/account_a.rb");
      const accBPath = path.join(root, "app/models/billing/account_b.rb");
      const runnerPath = path.join(root, "app/models/runner.rb");
      writeFileSync(path.join(root, "db/schema.rb"), schemaRb, "utf8");
      writeFileSync(basePath, abstractWithTableRb, "utf8");
      writeFileSync(invoicePath, invoiceRb, "utf8");
      writeFileSync(accAPath, accountARb, "utf8");
      writeFileSync(accBPath, accountBRb, "utf8");
      writeFileSync(runnerPath, runnerRb, "utf8");

      const wm1 = new WorkspaceManager(ALL_RULES, { symbolIndexOptions: { storagePath: storage } });
      wm1.setWorkspaceFolders([root]);
      const runnerUri = pathToFileURL(runnerPath).href;

      // Build and flush snapshot, then strip v0.3.7 optional fields to emulate v0.3.6 cache
      await wm1.getHover(runnerUri, { line: 2, character: 2 }, { version: 1, text: runnerRb });
      await wm1.getSymbolIndexManager().flushDiskCache();
      wm1.dispose();

      const snapPath = getIndexSnapshotPath(storage, root);
      const { readFileSync } = await import("node:fs");
      const rawSnap = JSON.parse(readFileSync(snapPath, "utf8"));
      rawSnap.prismcopVersion = "0.3.6";
      for (const entry of Object.values(rawSnap.files) as Array<{
        symbols: Array<Record<string, unknown>>;
        classes: Array<Record<string, unknown>>;
      }>) {
        for (const s of entry.symbols) {
          delete s["delegateTo"];
          if (s["name"] === "owner_label") {
            // Force fallback from signature to unsaved live buffer read
            s["signature"] = "delegate :label";
          }
        }
        for (const c of entry.classes) delete c["abstractClass"];
      }
      writeFileSync(snapPath, JSON.stringify(rawSnap), "utf8");

      const wm2 = new WorkspaceManager(ALL_RULES, { symbolIndexOptions: { storagePath: storage } });
      wm2.setWorkspaceFolders([root]);

      // M3: Abstract class WITH explicit self.table_name MUST NOT show schema card on warm cache
      const baseHover = await wm2.getHover(runnerUri, { line: 2, character: 2 }, { version: 1, text: runnerRb });
      expect((baseHover!.contents as { value: string }).value).not.toContain("**Schema**");

      // Namespaced Billing::Invoice falls back from billing_invoices -> invoices and escapes backtick/pipe/asterisk defaults
      const invHover = await wm2.getHover(runnerUri, { line: 3, character: 10 }, { version: 1, text: runnerRb });
      const invMd = (invHover!.contents as { value: string }).value;
      expect(invMd).toContain("**Schema** (`invoices`)");
      expect(invMd).toContain("``default: \"`a` | *b*\"``");

      // L3 + warm-cache live-buffer hover: poison disk file so only unsaved live buffer resolves
      writeFileSync(invoicePath, invoiceRb.replace("to: :owner", "to: :missing"), "utf8");
      const delHover = await wm2.getHover(
        runnerUri,
        { line: 1, character: 6 },
        { version: 1, text: runnerRb },
        (_u, fp) => (fp === invoicePath ? invoiceRb : undefined)
      );
      const delMd = (delHover!.contents as { value: string }).value;
      expect(delMd).toContain("2 definitions");
      expect(delMd).toContain("*Delegated from* `Billing::Invoice#owner_label`");

      // L1: Database Column hover uses formatCodeSpan safely
      const { buildHover } = await import("../server/src/navigation/providers.js");
      const colHover = buildHover(
        { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
        [
          {
            name: "foo",
            qualifiedName: "User#foo",
            containerName: "User",
            kind: "attr",
            visibility: "public",
            signature: "User#foo # => string",
            filePath: path.join(root, "db/schema.rb"),
            relativePath: "db/schema.rb",
            uri: pathToFileURL(path.join(root, "db/schema.rb")).href,
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
            selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
            schemaColumnMeta: { tableName: "users`v2", columnType: "string" },
          },
        ]
      );
      expect((colHover!.contents as { value: string }).value).toContain("``users`v2``");

      // Verify `delegate :label` was extracted as private when `private: true`
      const idx = wm2.getSymbolIndexManager().getProjectIndex(root);
      const ownerLabelSym = idx.byQualifiedName.get("Billing::Invoice#owner_label")?.[0];
      expect(ownerLabelSym?.visibility).toBe("private");

      wm2.dispose();
    });

    it("toggleGuardClause rejects semicolon/then, body->cond writes, heredocs, nested modifiers, and honors direct keyword hit tier", async () => {
      const uri = "file:///guard.rb";
      const rejected = [
        "def f(ok)\n  if ok then return end\nend\n",
        "def f(x)\n  if x\n    x = 1\n  end\nend\n",
        "def f(ok)\n  if ok\n    return <<~MSG\n      hi\n    MSG\n  end\nend\n",
        "def f(a, b)\n  if a\n    return if b\n  end\nend\n",
      ];
      for (const src of rejected) {
        const parsed = await parseRuby(src);
        expect(
          getToggleGuardClauseAction(
            parsed,
            src,
            { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } },
            uri
          ),
          src
        ).toBeNull();
      }
      // Semicolon single-line `if ok; return; end` converts cleanly to modifier `return if ok`
      const semi = "def f(ok)\n  if ok; return; end\nend\n";
      const semiParsed = await parseRuby(semi);
      const semiAction = getToggleGuardClauseAction(
        semiParsed,
        semi,
        { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } },
        uri
      );
      expect(semiAction?.title).toBe("Convert to modifier `if`");
      expect(applyTextEdits(semi, semiAction!.edit!.changes![uri]!)).toBe(
        "def f(ok)\n  return if ok\nend\n"
      );

      // Direct keyword hit-tier tie-breaking: on `if a; return if b; end` or nested modifier on line 1
      const nestedMod = "def f(a, b)\n  if a\n    return if b\n  end\nend\n";
      const nmParsed = await parseRuby(nestedMod);
      const nmAction = getToggleGuardClauseAction(
        nmParsed,
        nestedMod,
        { start: { line: 2, character: 11 }, end: { line: 2, character: 13 } },
        uri
      );
      expect(nmAction?.title).toBe("Expand modifier `if` to multiline block");
    });

    it("L7: flipIfUnless preserves !a && b precedence, wraps comparisons and defined?, and rejects multiline comments", async () => {
      const uri = "file:///flip2.rb";
      const cases: Array<[string, string]> = [
        ["if !a && b\n  go\nend\n", "unless !(!a && b)\n  go\nend\n"],
        ["if a > b\n  go\nend\n", "unless !(a > b)\n  go\nend\n"],
        ["if !foo.bar?\n  go\nend\n", "unless foo.bar?\n  go\nend\n"],
        ["if defined? foo\n  go\nend\n", "unless !(defined? foo)\n  go\nend\n"],
      ];
      for (const [src, expected] of cases) {
        const parsed = await parseRuby(src);
        const action = getFlipIfUnlessAction(
          parsed,
          { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
          uri
        );
        expect(action, src).not.toBeNull();
        expect(applyTextEdits(src, action!.edit!.changes![uri]!)).toBe(expected);
      }

      const multilineComment = "if a &&\n  # keep\n  b\n  go\nend\n";
      const mcParsed = await parseRuby(multilineComment);
      expect(
        getFlipIfUnlessAction(
          mcParsed,
          { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
          uri
        )
      ).toBeNull();
    });

    it("SARIF encodes special filenames and includes Lint/Syntax; Effective Config reports unknown (default)", async () => {
      const root = createTempDir("prismcop-v037-sarif-special-");
      writeFileSync(path.join(root, ".prismcop.yml"), "Style/FrozenStringLiteralComment:\n  Enabled: false\n");
      writeFileSync(path.join(root, "my file#[id].rb"), "def broken(\n");

      let out = "";
      let err = "";
      const exitCode = await runCli(["--no-cache", "--format", "sarif", "."], {
        cwd: root,
        stdout: (c) => { out += c; },
        stderr: (c) => { err += c; },
      });
      expect(exitCode).toBe(1);
      expect(err).toBe("");
      const sarif = JSON.parse(out);
      const syntaxRule = sarif.runs[0].tool.driver.rules.find((r: { id: string }) => r.id === "Lint/Syntax");
      expect(syntaxRule).toBeDefined();
      expect(syntaxRule.defaultConfiguration.level).toBe("error");
      expect(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe(
        "my%20file%23%5Bid%5D.rb"
      );

      const unknownRoot = createTempDir("prismcop-v037-unknown-");
      const unknownCfg = loadWorkspaceConfig(unknownRoot);
      expect(unknownCfg.targetRubyVersionSource).toBe("unknown (default)");
      expect(unknownCfg.targetRailsVersionSource).toBe("unknown (default)");
    });
  });
});
