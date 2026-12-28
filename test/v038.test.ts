import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../cli/src/index.js";
import { LintEngine } from "../server/src/engine.js";
import { applyFixes } from "../server/src/fixer.js";
import { INDEX_CACHE_SCHEMA_VERSION } from "../server/src/navigation/diskCache.js";
import { ALL_RULES } from "../server/src/rules/index.js";
import { frozenStringLiteralCommentRule } from "../server/src/rules/style/frozenStringLiteralComment.js";
import type { LintContext, WorkspaceConfig } from "../server/src/types.js";
import { WorkspaceManager } from "../server/src/workspaceManager.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(
  major: number,
  minor: number,
  overrides: Partial<WorkspaceConfig> = {}
): WorkspaceConfig {
  return {
    targetRubyVersion: Number(`${major}.${minor}`),
    targetRubyVersionParts: { major, minor },
    excludePatterns: [],
    disabledRules: new Set<string>(),
    severityOverrides: new Map(),
    ...overrides,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("PrismCop v0.3.8", () => {
  it("ships 82 rules (+ Lint/Syntax = 83 total cops) and preserves INDEX_CACHE_SCHEMA_VERSION = 3", () => {
    expect(ALL_RULES).toHaveLength(82);
    expect(INDEX_CACHE_SCHEMA_VERSION).toBe(3);
  });

  describe("SyntaxCompat/AnonymousBlockForwarding", () => {
    it("flags def m(&) and foo(&) on Ruby <= 3.0 and stays silent on Ruby 3.1+ and named blocks", async () => {
      const engine = new LintEngine(ALL_RULES);
      const code = "def m(&)\n  foo(&)\nend\n";

      const res30 = await engine.lint(code, "lib/a.rb", makeConfig(3, 0));
      expect(
        res30.offenses.filter((o) => o.code === "SyntaxCompat/AnonymousBlockForwarding")
      ).toHaveLength(2);

      const res31 = await engine.lint(code, "lib/a.rb", makeConfig(3, 1));
      expect(
        res31.offenses.filter((o) => o.code === "SyntaxCompat/AnonymousBlockForwarding")
      ).toHaveLength(0);

      const named = "def m(&block)\n  foo(&block)\n  items.map(&:name)\nend\n";
      const resNamed = await engine.lint(named, "lib/a.rb", makeConfig(3, 0));
      expect(
        resNamed.offenses.filter((o) => o.code === "SyntaxCompat/AnonymousBlockForwarding")
      ).toHaveLength(0);
    });
  });

  describe("SyntaxCompat/AnonymousRestForwarding", () => {
    it("flags anonymous * and ** inside ArgumentsNode (including foo(a: 1, **)) on Ruby <= 3.1 only", async () => {
      const engine = new LintEngine(ALL_RULES);
      const code = [
        "def f(*)",
        "  g(*)",
        "end",
        "def h(**)",
        "  k(**)",
        "  k(a: 1, **)",
        "end",
        "",
      ].join("\n");

      const res31 = await engine.lint(code, "lib/a.rb", makeConfig(3, 1));
      expect(
        res31.offenses.filter((o) => o.code === "SyntaxCompat/AnonymousRestForwarding")
      ).toHaveLength(3);

      const res32 = await engine.lint(code, "lib/a.rb", makeConfig(3, 2));
      expect(
        res32.offenses.filter((o) => o.code === "SyntaxCompat/AnonymousRestForwarding")
      ).toHaveLength(0);

      // Declarations without forwarding, multi-assignments, destructuring, pattern matching, named forwarding stay silent
      const safe = [
        "def f(*); end",
        "def h(**); end",
        "a, * = arr",
        "arr.each { |a, *| a }",
        "case x; in { a:, ** }; end",
        "def wrap(*args, **kwargs)",
        "  inner(*args, **kwargs)",
        "end",
        "",
      ].join("\n");
      const resSafe = await engine.lint(safe, "lib/a.rb", makeConfig(3, 1));
      expect(
        resSafe.offenses.filter((o) => o.code === "SyntaxCompat/AnonymousRestForwarding")
      ).toHaveLength(0);
    });
  });

  describe("SyntaxCompat/ItBlockParameter", () => {
    it("flags Ruby 3.4 `it` via live Prism version 3.3 CallNode('it') path and stays silent on 3.4+ and guarded scopes", async () => {
      const engine = new LintEngine(ALL_RULES);

      // Positive triggers on Ruby 3.3 (CallNode("it") path)
      const flagged = [
        "items.map { it.name }",
        "fn = -> { it.name }",
        "",
      ].join("\n");
      const res33 = await engine.lint(flagged, "lib/a.rb", makeConfig(3, 3));
      expect(
        res33.offenses.filter((o) => o.code === "SyntaxCompat/ItBlockParameter")
      ).toHaveLength(2);

      // Silent on Ruby 3.4+
      const res34 = await engine.lint(flagged, "lib/a.rb", makeConfig(3, 4));
      expect(
        res34.offenses.filter((o) => o.code === "SyntaxCompat/ItBlockParameter")
      ).toHaveLength(0);

      // Guards: local var `it`, outer block/method param `|it|`, empty pipes `||`, def it, receiver/args/block, nested def, conditional write, RSpec let(:it) after before block
      const guardedCases = [
        "it = 1\n[1].map { it }\n",
        "if false; it = 1; end\nitems.map { it.name }\n",
        "def run(it)\n  [1].map { it }\nend\n",
        "outer.each do |it|\n  [1].map { it }\nend\n",
        "items.map { || it }\n",
        "items.map { |x| it }\n",
        "items.map { obj.it }\n",
        "items.map { it() }\n",
        "class Foo\n  def it; 1; end\n  def bar; [1].map { it }; end\nend\n",
        "Class.new do\n  def foo\n    it\n  end\nend\n",
        'RSpec.describe Foo do\n  it "works" do\n    expect(1).to eq(1)\n  end\nend\n',
        "RSpec.describe Foo do\n  it { expect(1).to eq(1) }\nend\n",
        "RSpec.describe Foo do\n  let(:it) { 1 }\n  it { expect(it).to eq(1) }\nend\n",
        "RSpec.describe Foo do\n  before { setup }\n  let(:it) { 1 }\n  it { expect(it).to eq(1) }\nend\n",
      ];
      for (const src of guardedCases) {
        const res = await engine.lint(src, "spec/foo_spec.rb", makeConfig(3, 3));
        expect(
          res.offenses.filter((o) => o.code === "SyntaxCompat/ItBlockParameter"),
          src
        ).toHaveLength(0);
      }

      // Sibling block assignment and later assignment must NOT suppress `it` (H2 + M1)
      const siblingAndLater = [
        "a.each { it = 1 }\nb.map { it.name }\n",
        "items.map { it.name }\nit = 1\n",
      ];
      for (const src of siblingAndLater) {
        const res = await engine.lint(src, "lib/a.rb", makeConfig(3, 3));
        expect(
          res.offenses.filter((o) => o.code === "SyntaxCompat/ItBlockParameter"),
          src
        ).toHaveLength(1);
      }

      // On the RHS of `it = ...`, Ruby allocates local `it` before evaluating the RHS
      const rhsSelf = "it = items.map { it.name }\n";
      const resRhsSelf = await engine.lint(rhsSelf, "lib/a.rb", makeConfig(3, 3));
      expect(
        resRhsSelf.offenses.filter((o) => o.code === "SyntaxCompat/ItBlockParameter")
      ).toHaveLength(0);
    });
  });

  describe("Security/JSONLoad", () => {
    it("flags JSON.load / ::JSON.load with safe: false 1-arg autofix and diagnostic-only on 2+ args / create_additions", async () => {
      const engine = new LintEngine(ALL_RULES);
      const code = [
        "JSON.load(raw)",
        "::JSON.load(raw)",
        "JSON.load str",
        "JSON.load(raw, nil, create_additions: true)",
        "JSON.load(raw, create_additions: false)",
        "JSON.load(raw, proc_obj)",
        "JSON.parse(raw)",
        "MyJSON.load(raw)",
        "Psych.load(raw)",
        "",
      ].join("\n");

      const res = await engine.lint(code, "lib/json.rb", makeConfig(3, 3));
      const hits = res.offenses.filter((o) => o.code === "Security/JSONLoad");
      expect(hits).toHaveLength(6);
      expect(hits[0]!.fix?.safe).toBe(false);
      expect(hits[1]!.fix?.safe).toBe(false);
      expect(hits[2]!.fix?.safe).toBe(false);
      expect(hits[3]!.fix).toBeUndefined();
      expect(hits[4]!.fix).toBeUndefined();
      expect(hits[5]!.fix).toBeUndefined();
      expect(applyFixes(code, [hits[0]!.fix!]).split("\n")[0]).toBe("JSON.parse(raw)");
      expect(applyFixes(code, [hits[2]!.fix!]).split("\n")[2]).toBe("JSON.parse str");

      // Confirm safeAutocorrect / formatDocument skips unsafe JSON.load autofix
      const root = createTempDir("prismcop-v038-json-");
      writeFileSync(
        path.join(root, ".prismcop.yml"),
        "Style/FrozenStringLiteralComment:\n  Enabled: false\n"
      );
      const fp = path.join(root, "j.rb");
      writeFileSync(fp, "JSON.load(raw)\n", "utf8");
      const wm = new WorkspaceManager(ALL_RULES);
      wm.setWorkspaceFolders([root]);
      wm.updateSettings({ safeAutocorrect: true, fixAllIncludeUnsafe: false });
      expect(await wm.formatDocument(pathToFileURL(fp).href, "JSON.load(raw)\n")).toEqual([]);
      wm.dispose();
    });
  });

  describe("Security/IoMethods", () => {
    it("flags IO.popen (always), dynamic paths, and leading-pipe literals while skipping non-pipe literals, File.*, and IO.sysopen", async () => {
      const engine = new LintEngine(ALL_RULES);
      const code = [
        "IO.read(user_path)",
        "::IO.binread(user_path)",
        "IO.readlines(user_path)",
        "IO.foreach(user_path) { |l| l }",
        "IO.write(user_path, data)",
        "IO.binwrite(user_path, data)",
        'IO.read("|whoami")',
        'IO.write("|cmd", data)',
        'IO.popen("ls")',
        "IO.popen(cmd)",
        'IO.popen(["ls", "-la"])',
        'IO.read("config.yml")',
        'IO.write("out.txt", "ok")',
        "File.read(user_path)",
        "MyModule::IO.read(user_path)",
        "IO.sysopen(user_path)",
        "",
      ].join("\n");

      const res = await engine.lint(code, "lib/io.rb", makeConfig(3, 3));
      const hits = res.offenses.filter((o) => o.code === "Security/IoMethods");
      expect(hits).toHaveLength(10);
    });
  });

  describe("Rails/SqlInjection (PrismCop-native)", () => {
    it("flags interpolated SQL strings including Arel.sql (single report) and skips safe helpers & non-Rails files", async () => {
      const engine = new LintEngine(ALL_RULES);
      const railsCfg = makeConfig(3, 3, {
        targetRailsVersion: 7.1,
        targetRailsVersionParts: { major: 7, minor: 1 },
      });
      const code = [
        'User.where("email = #{email}")',
        'User.where.not("role = #{role}")',
        'User.order("#{sort} DESC")',
        'User.reorder("#{sort} ASC")',
        'User.group("#{col}")',
        'User.having("COUNT(*) > #{min}")',
        'User.select("#{col}")',
        'User.find_by_sql("SELECT * FROM users WHERE id = #{id}")',
        'User.find_by_sql(["SELECT * FROM users WHERE name = \'#{name}\'"])',
        'User.find_by_sql(["SELECT * FROM users WHERE id = ?", id])',
        'User.where("SELECT * FROM #{table_name} WHERE x = \'#{params[:x]}\'")',
        'ActiveRecord::Base.connection.execute("DELETE FROM #{tbl}")',
        'User.order(Arel.sql("COUNT(#{col})"))',
        'User.where("email = ?", email)',
        'User.where("email = #{connection.quote(email)}")',
        'User.where("#{ActiveRecord::Base.sanitize_sql_array([\"id = ?\", id])}")',
        'User.where("#{self.class.table_name}.active = true")',
        'User.where("#{User.quoted_table_name}.active = true")',
        'User.where("#{quote_column_name(col)} = 1")',
        'User.where("#{sanitize_sql_like(term)}")',
        'User.where("#{User.table_name}.active = true")',
        'User.where("#{quoted_table_name}.active = true")',
        "",
      ].join("\n");

      const res = await engine.lint(code, "app/models/user.rb", railsCfg);
      const hits = res.offenses.filter((o) => o.code === "Rails/SqlInjection");
      expect(hits).toHaveLength(12);

      const nonRails = await engine.lint(
        code,
        "lib/tool.rb",
        makeConfig(3, 3, { targetRailsVersion: null, targetRailsVersionParts: null })
      );
      expect(nonRails.offenses.filter((o) => o.code === "Rails/SqlInjection")).toHaveLength(0);
    });
  });

  describe("Lint/SafeNavigationChain", () => {
    it("flags a&.b.c, a&.b + c, a&.b[0], and only first break in a&.b.c.d; respects NilClass/AS allowlist", async () => {
      const engine = new LintEngine(ALL_RULES);
      const code = [
        "a&.b.c",
        "(a&.b).c",
        "a&.b + c",
        "a&.b[0]",
        "a&.b[0] = 1",
        "a&.b.c.d",
        "a&.b&.c.d",
        "a&.b&.c",
        "a&.b = 1",
        "a&.b += 1",
        "a&.b.nil?",
        "a&.b.present?",
        "a&.b.blank?",
        "a&.b.presence",
        "a&.b.try(:c)",
        "a&.b.to_s",
        "a&.b.inspect",
        "a&.b == 1",
        "a&.b != nil",
        "!a&.b",
        "",
      ].join("\n");

      const res = await engine.lint(code, "lib/a.rb", makeConfig(3, 3));
      const hits = res.offenses.filter((o) => o.code === "Lint/SafeNavigationChain");
      expect(hits).toHaveLength(7);
      expect(hits.every((h) => h.fix === undefined)).toBe(true);
    });
  });

  describe("Lint/ReturnInVoidContext", () => {
    it("flags value returns in initialize and setters while honoring bare return and scope boundaries", async () => {
      const engine = new LintEngine(ALL_RULES);
      const code = [
        "class Foo",
        "  def initialize(x)",
        "    return nil unless x",
        "    items.each { return 1 }",
        "    return unless x",
        "    fn = -> { return 2 }",
        "    fn2 = lambda { return 2 }",
        "    fn3 = Kernel.lambda { return 2 }",
        "    fn4 = ::Kernel.lambda { return 2 }",
        "    pr = Proc.new { return 2 }",
        "    def inner; return 3; end",
        "    @x = x",
        "  end",
        "  def name=(val)",
        "    return false unless val",
        "    return unless val",
        "    @name = val",
        "  end",
        "  def []=(k, v)",
        "    return v",
        "  end",
        "  def ==(other)",
        "    return true",
        "  end",
        "  def self.initialize",
        "    return 1",
        "  end",
        "end",
        "",
      ].join("\n");

      const res = await engine.lint(code, "lib/foo.rb", makeConfig(3, 3));
      const hits = res.offenses.filter((o) => o.code === "Lint/ReturnInVoidContext");
      expect(hits).toHaveLength(4);
    });
  });

  describe("Lint/AmbiguousAssignment", () => {
    it("flags asymmetric =-, =+, =*, =! with space before = and skips symmetric compact x=-1, a.b=-1, a[:k]=-1", async () => {
      const engine = new LintEngine(ALL_RULES);
      const flagged = [
        "x =- 1",
        "x =+ 1",
        "x =* y",
        "x =*y",
        "x =! y",
        "x =-1",
        "@a =-1",
        "FOO =!bar",
        "a.b =-1",
        "a.b =- 1",
        "a[:k] =- 1",
        "",
      ].join("\n");
      const res = await engine.lint(flagged, "lib/a.rb", makeConfig(3, 3));
      expect(
        res.offenses.filter((o) => o.code === "Lint/AmbiguousAssignment")
      ).toHaveLength(11);

      const safe = [
        "x=-1",
        "a.b=-1",
        "a[:k]=-1",
        "x = -1",
        "x = *y",
        "x = +1",
        "x = !y",
        "x =-> { 1 }",
        "x =->(a) { a }",
        "a.b =-> { 1 }",
        "a[:k] =-> { 1 }",
        "foo ||= -1",
        "foo -= 1",
        "def foo(a=-1); end",
        "x == -1",
        "x != 1",
        "x -= 1",
        "x += 1",
        "",
      ].join("\n");
      const resSafe = await engine.lint(safe, "lib/a.rb", makeConfig(3, 3));
      expect(
        resSafe.offenses.filter((o) => o.code === "Lint/AmbiguousAssignment")
      ).toHaveLength(0);
    });
  });

  describe("Lint/RedundantCopDisableDirective", () => {
    it("tracks per-instance usage, flags partial/unused/department/all directives, ignores unknown/inactive cops, never loops or self-satisfies", async () => {
      const engine = new LintEngine(ALL_RULES);
      const cfg = makeConfig(3, 3, {
        targetRailsVersion: 7.1,
        targetRailsVersionParts: { major: 7, minor: 1 },
        disabledRules: new Set(["Style/FrozenStringLiteralComment", "Style/Documentation"]),
      });

      const code = [
        "# rubocop:disable Lint/Debugger, Lint/Void -- partial usage",
        "binding.pry",
        "# rubocop:enable Lint/Debugger, Lint/Void",
        "# prismcop:disable Lint/Debugger -- unused duplicate 1",
        "work(1)",
        "# prismcop:enable Lint/Debugger",
        "# prismcop:disable Lint/Debugger -- used duplicate 2",
        "binding.pry",
        "# prismcop:enable Lint/Debugger",
        "# rubocop:disable Rails -- no rails offense",
        "work(2)",
        "# rubocop:enable Rails",
        "# rubocop:disable all -- nothing fires",
        "work(3)",
        "# rubocop:enable all",
        "# rubocop:disable Metrics/AbcSize, RSpec/ExampleLength -- unknown third party",
        "# rubocop:disable Rails/StrongParametersExpect -- inactive on Rails 7.1",
        "# rubocop:disable Security/YAMLLoad -- inactive on Ruby 3.3",
        "# rubocop:disable Style/FrozenStringLiteralComment -- disabled in config",
        "# rubocop:disable Lint/RedundantCopDisableDirective -- must not loop",
        "# rubocop:enable Lint/RedundantCopDisableDirective",
        "work(4) # rubocop:disable Lint/Debugger",
        "",
      ].join("\n");

      const res = await engine.lint(code, "app/models/demo.rb", cfg);
      const hits = res.offenses.filter(
        (o) => o.code === "Lint/RedundantCopDisableDirective"
      );
      expect(hits.every((h) => h.fix === undefined)).toBe(true);

      const messages = hits.map((h) => h.message);
      expect(messages.some((m) => m.includes("`Lint/Void`"))).toBe(true);
      expect(messages.some((m) => m.includes("`Rails`"))).toBe(true);
      expect(messages.some((m) => m.includes("`all`"))).toBe(true);
      // Duplicate #1 unused + inline trailing unused Lint/Debugger on last line = 2
      expect(messages.filter((m) => m.includes("`Lint/Debugger`"))).toHaveLength(2);

      // Unknown & inactive cops MUST be ignored; cop never self-reports/loops
      expect(messages.some((m) => m.includes("Metrics/AbcSize"))).toBe(false);
      expect(messages.some((m) => m.includes("RSpec/ExampleLength"))).toBe(false);
      expect(messages.some((m) => m.includes("Rails/StrongParametersExpect"))).toBe(false);
      expect(messages.some((m) => m.includes("Security/YAMLLoad"))).toBe(false);
      expect(messages.some((m) => m.includes("Style/FrozenStringLiteralComment"))).toBe(false);
      expect(messages.some((m) => m.includes("Lint/RedundantCopDisableDirective"))).toBe(false);
    });

    it("does not flag `# rubocop:disable Rails` when a Rails rule fires, and flags `# rubocop:disable all` when only redundant directive would fire", async () => {
      const engine = new LintEngine(ALL_RULES);
      const cfg = makeConfig(3, 3, {
        targetRailsVersion: 7.1,
        targetRailsVersionParts: { major: 7, minor: 1 },
        disabledRules: new Set(["Style/FrozenStringLiteralComment", "Style/Documentation"]),
      });
      const usedDept = [
        "# rubocop:disable Rails -- intentional",
        "User.where(a: 1).first",
        "# rubocop:enable Rails",
        "",
      ].join("\n");
      const resUsed = await engine.lint(usedDept, "app/models/u.rb", cfg);
      expect(
        resUsed.offenses.filter((o) => o.code === "Lint/RedundantCopDisableDirective")
      ).toHaveLength(0);

      // Disable all on a clean file must NOT self-satisfy from RedundantCopDisableDirective
      const unusedAll = "# rubocop:disable all -- stale\nwork(1)\n# rubocop:enable all\n";
      const resAll = await engine.lint(unusedAll, "app/models/u.rb", cfg);
      expect(
        resAll.offenses.filter((o) => o.code === "Lint/RedundantCopDisableDirective")
      ).toHaveLength(1);
    });

    it("preserves outer disables across nested enable, interleaved enable, and clears all on enable all", async () => {
      const engine = new LintEngine(ALL_RULES);
      const cfg = makeConfig(3, 3, {
        targetRailsVersion: 7.1,
        targetRailsVersionParts: { major: 7, minor: 1 },
        disabledRules: new Set([
          "Style/FrozenStringLiteralComment",
          "Style/Documentation",
        ]),
      });

      // 1. Nested: disable Rails -> disable Rails/PluckInWhere -> inner offense -> enable Rails/PluckInWhere -> outer Rails offense still suppressed
      const nested = [
        "# rubocop:disable Rails -- outer rails block",
        "# rubocop:disable Rails/PluckInWhere -- inner specific block",
        "Order.where(user_id: User.active.pluck(:id))",
        "# rubocop:enable Rails/PluckInWhere",
        "User.where(a: 1).first",
        "# rubocop:enable Rails",
        "",
      ].join("\n");
      const resNested = await engine.lint(nested, "app/models/n.rb", cfg);
      expect(resNested.offenses.filter((o) => o.code === "Rails/PluckInWhere")).toHaveLength(0);
      expect(resNested.offenses.filter((o) => o.code === "Rails/FindBy")).toHaveLength(0);
      expect(
        resNested.offenses.filter((o) => o.code === "Lint/RedundantCopDisableDirective")
      ).toHaveLength(0);

      // 2. Interleaved: disable Rails -> disable Style -> enable Rails -> Style still suppressed, Rails unsuppressed
      const interleaved = [
        "# rubocop:disable Rails -- rails block",
        "# rubocop:disable Style -- style block",
        "# rubocop:enable Rails",
        "User.where(a: 1).first",
        "x = { :foo => 1 }",
        "# rubocop:enable Style",
        "",
      ].join("\n");
      const resInter = await engine.lint(interleaved, "app/models/i.rb", cfg);
      expect(resInter.offenses.filter((o) => o.code === "Rails/FindBy")).toHaveLength(1);
      expect(resInter.offenses.filter((o) => o.code === "Style/HashSyntax")).toHaveLength(0);
      const interRedundant = resInter.offenses.filter(
        (o) => o.code === "Lint/RedundantCopDisableDirective"
      );
      expect(interRedundant).toHaveLength(1);
      expect(interRedundant[0]!.message).toContain("`Rails`");

      // 3. `enable all` clears multiple open entries
      const enableAll = [
        "# rubocop:disable Rails -- rails block",
        "# rubocop:disable Style -- style block",
        "# rubocop:enable all",
        "User.where(a: 1).first",
        "x = { :foo => 1 }",
        "",
      ].join("\n");
      const resEnableAll = await engine.lint(enableAll, "app/models/e.rb", cfg);
      expect(resEnableAll.offenses.filter((o) => o.code === "Rails/FindBy")).toHaveLength(1);
      expect(resEnableAll.offenses.filter((o) => o.code === "Style/HashSyntax")).toHaveLength(1);

      // 4. Re-disabling a carved-out cop inside an outer department disable preserves outer disable after inner enable
      const carvedOut = [
        "# rubocop:disable Rails -- outer rails block",
        "# rubocop:enable Rails/PluckInWhere",
        "# rubocop:disable Rails/PluckInWhere -- inner specific block",
        "Order.where(user_id: User.active.pluck(:id))",
        "# rubocop:enable Rails/PluckInWhere",
        "User.where(a: 1).first",
        "# rubocop:enable Rails",
        "",
      ].join("\n");
      const resCarved = await engine.lint(carvedOut, "app/models/c.rb", cfg);
      expect(resCarved.offenses.filter((o) => o.code === "Rails/PluckInWhere")).toHaveLength(0);
      expect(resCarved.offenses.filter((o) => o.code === "Rails/FindBy")).toHaveLength(0);
      expect(
        resCarved.offenses.filter((o) => o.code === "Lint/RedundantCopDisableDirective")
      ).toHaveLength(0);

      // 5. Duplicate `disable Rails` -> `disable Rails` -> `enable Rails` closes both entries
      const dupDisable = [
        "# rubocop:disable Rails -- outer duplicate",
        "# rubocop:disable Rails -- inner duplicate",
        "# rubocop:enable Rails",
        "User.where(a: 1).first",
        "",
      ].join("\n");
      const resDup = await engine.lint(dupDisable, "app/models/d.rb", cfg);
      expect(resDup.offenses.filter((o) => o.code === "Rails/FindBy")).toHaveLength(1);
      expect(
        resDup.offenses
          .filter((o) => o.code === "Lint/RedundantCopDisableDirective")
          .filter((o) => o.message.includes("`Rails`"))
      ).toHaveLength(2);

      // 6. `disable all` -> `enable Style`: Style fires, Rails stays suppressed and marks `all` used
      const allMinusStyle = [
        "# rubocop:disable all -- broad disable",
        "# rubocop:enable Style",
        "x = { :foo => 1 }",
        "User.where(a: 1).first",
        "# rubocop:enable all",
        "",
      ].join("\n");
      const resAllMinusStyle = await engine.lint(allMinusStyle, "app/models/a.rb", cfg);
      expect(resAllMinusStyle.offenses.filter((o) => o.code === "Style/HashSyntax")).toHaveLength(1);
      expect(resAllMinusStyle.offenses.filter((o) => o.code === "Rails/FindBy")).toHaveLength(0);
      expect(
        resAllMinusStyle.offenses.filter((o) => o.code === "Lint/RedundantCopDisableDirective")
      ).toHaveLength(0);

      // 7. `Lint/Syntax` cannot be suppressed by directives, so both directives are reported redundant
      const syntaxDisable = [
        "# rubocop:disable Lint/Syntax -- syntax disable",
        "# rubocop:disable all -- all disable",
        "def broken(",
        "",
      ].join("\n");
      const resSyntax = await engine.lint(syntaxDisable, "app/models/s.rb", cfg);
      expect(resSyntax.offenses.some((o) => o.code === "Lint/Syntax")).toBe(true);
      const syntaxRedundant = resSyntax.offenses.filter(
        (o) => o.code === "Lint/RedundantCopDisableDirective"
      );
      expect(syntaxRedundant.some((o) => o.message.includes("`Lint/Syntax`"))).toBe(true);
      expect(syntaxRedundant.some((o) => o.message.includes("`all`"))).toBe(true);

      // 8. Respects `Lint/RedundantCopDisableDirective: Enabled: false`
      const disabledCfg = makeConfig(3, 3, {
        targetRailsVersion: 7.1,
        targetRailsVersionParts: { major: 7, minor: 1 },
        disabledRules: new Set([
          "Style/FrozenStringLiteralComment",
          "Style/Documentation",
          "Lint/RedundantCopDisableDirective",
        ]),
      });
      const resDisabled = await engine.lint(
        "# rubocop:disable Lint/Debugger -- stale\nwork(1)\n",
        "app/models/x.rb",
        disabledCfg
      );
      expect(
        resDisabled.offenses.filter((o) => o.code === "Lint/RedundantCopDisableDirective")
      ).toHaveLength(0);
    });
  });

  describe("ERB template exclusion", () => {
    it("skips .html.erb, .text.erb, and .turbo_stream.erb across LintEngine, LSP handlers, CLI, and Style/FrozenStringLiteralComment while preserving view navigation and .rb checks", async () => {
      const root = createTempDir("prismcop-v038-erb-");
      mkdirSync(path.join(root, "app/controllers"), { recursive: true });
      mkdirSync(path.join(root, "app/models"), { recursive: true });
      mkdirSync(path.join(root, "app/views/orders"), { recursive: true });
      writeFileSync(path.join(root, ".ruby-version"), "3.3.6\n", "utf8");
      writeFileSync(
        path.join(root, "Gemfile.lock"),
        "GEM\n  specs:\n    rails (7.1.3)\n",
        "utf8"
      );

      // Deliberately contains trailing spaces, missing final newline, ERB syntax, and no frozen comment
      const erbContent = "<h1><%= @order.name %></h1>   \n<p>hi</p>";
      const erbPaths = [
        path.join(root, "app/views/orders/index.html.erb"),
        path.join(root, "app/views/orders/index.text.erb"),
        path.join(root, "app/views/orders/index.turbo_stream.erb"),
      ];
      for (const p of erbPaths) {
        writeFileSync(p, erbContent, "utf8");
      }

      const controllerPath = path.join(root, "app/controllers/orders_controller.rb");
      const controllerContent = [
        "# frozen_string_literal: true",
        "",
        "# Orders controller",
        "class OrdersController < ApplicationController",
        "  def index",
        "  end",
        "end",
        "",
      ].join("\n");
      writeFileSync(controllerPath, controllerContent, "utf8");

      const rubyFilePath = path.join(root, "app/models/order.rb");
      const rubyContent = "class Order < ApplicationRecord\nend\n";
      writeFileSync(rubyFilePath, rubyContent, "utf8");

      const engine = new LintEngine(ALL_RULES);
      const cfg = makeConfig(3, 3, {
        targetRailsVersion: 7.1,
        targetRailsVersionParts: { major: 7, minor: 1 },
      });
      const wm = new WorkspaceManager(ALL_RULES);
      wm.setWorkspaceFolders([root]);
      wm.updateSettings({ autocorrect: true, safeAutocorrect: false, fixAllIncludeUnsafe: true });

      const fullRange = {
        start: { line: 0, character: 0 },
        end: { line: 2, character: 0 },
      };

      for (const erbPath of erbPaths) {
        // 1. LintEngine
        const engineRes = await engine.lint(erbContent, erbPath, cfg, root);
        expect(engineRes.offenses, erbPath).toEqual([]);

        // 2. WorkspaceManager (emulating languageId: "ruby" routed to LSP)
        const uri = pathToFileURL(erbPath).href;
        const lintRes = await wm.lintDocument(uri, erbContent);
        expect(lintRes.skipped, erbPath).toBe(true);
        expect(lintRes.diagnostics, erbPath).toEqual([]);
        expect(wm.validateDocumentSync(uri, erbContent, 1), erbPath).toEqual([]);
        expect(await wm.formatDocument(uri, erbContent), erbPath).toEqual([]);
        expect(await wm.getWillSaveEdits(uri, erbContent), erbPath).toEqual([]);
        expect(
          wm.getCodeActions(uri, fullRange, undefined, {
            version: 1,
            text: erbContent,
          }),
          erbPath
        ).toEqual([]);
      }

      // Virtual untitled .erb URI is also skipped
      expect(
        (await wm.lintDocument("untitled:view.html.erb", erbContent)).diagnostics
      ).toEqual([]);
      expect(
        wm.getCodeActions("untitled:view.html.erb", fullRange, undefined, {
          version: 1,
          text: erbContent,
        })
      ).toEqual([]);

      // 3. Direct CLI file scan and --stdin skip .erb cleanly
      let cliOut = "";
      let cliErr = "";
      const directExit = await runCli(
        ["--auto-correct", "--no-cache", "--format", "json", erbPaths[0]!],
        { cwd: root, stdout: (c) => { cliOut += c; }, stderr: (c) => { cliErr += c; } }
      );
      expect(directExit).toBe(0);
      expect(cliErr).toBe("");
      expect(JSON.parse(cliOut).summary.offense_count).toBe(0);
      expect(readFileSync(erbPaths[0]!, "utf8")).toBe(erbContent);

      cliOut = "";
      cliErr = "";
      const stdinExit = await runCli(
        ["--no-cache", "--format", "json", "--stdin", "app/views/orders/index.html.erb"],
        {
          cwd: root,
          stdinText: erbContent,
          stdout: (c) => { cliOut += c; },
          stderr: (c) => { cliErr += c; },
        }
      );
      expect(stdinExit).toBe(0);
      expect(cliErr).toBe("");
      expect(JSON.parse(cliOut).summary.offense_count).toBe(0);

      // 4. Defense-in-depth directly on Style/FrozenStringLiteralComment
      for (const tplPath of ["a.html.erb", "a.haml", "a.slim"]) {
        const reported: unknown[] = [];
        const fakeCtx: LintContext = {
          source: erbContent,
          buffer: Buffer.from(erbContent, "utf8"),
          comments: [],
          filePath: path.join(root, tplPath),
          relativePath: tplPath,
          workspaceRoot: root,
          targetRubyVersion: 3.3,
          targetRubyVersionParts: { major: 3, minor: 3 },
          targetRailsVersion: 7.1,
          targetRailsVersionParts: { major: 7, minor: 1 },
          ancestors: [],
          report: (o) => reported.push(o),
          nodeText: () => "",
          copOptions: () => undefined,
        };
        frozenStringLiteralCommentRule.check({} as never, fakeCtx);
        expect(reported, tplPath).toEqual([]);
      }

      // 5. Controller `def index` -> `app/views/orders/index.html.erb` F12 jump still works
      const defLinks = await wm.getDefinition(
        pathToFileURL(controllerPath).href,
        { line: 4, character: 7 },
        { version: 1, text: controllerContent }
      );
      expect(defLinks).not.toBeNull();
      expect(defLinks![0]!.targetUri).toBe(pathToFileURL(erbPaths[0]!).href);

      // 6. Normal `.rb` file missing `# frozen_string_literal: true` still gets flagged and fixed
      const rubyUri = pathToFileURL(rubyFilePath).href;
      const rubyDiags = await wm.validateDocument(rubyUri, rubyContent, 1);
      expect(
        rubyDiags.some((d) => d.code === "Style/FrozenStringLiteralComment")
      ).toBe(true);
      const rubyEdits = await wm.formatDocument(rubyUri, rubyContent);
      expect(rubyEdits).toHaveLength(1);
      expect(rubyEdits[0]!.newText).toContain("# frozen_string_literal: true");

      wm.dispose();
    });
  });
});
