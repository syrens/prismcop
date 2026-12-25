import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CodeActionKind } from "vscode-languageserver/node";
import { parseCliArgs, runCli } from "../cli/src/index.js";
import { serializeEffectiveConfig } from "../cli/src/cache.js";
import {
  clearRubyVersionCacheForTests,
  compareRubyVersions,
  isRuleExcludedForFile,
  isRubyVersionAtLeast,
  loadWorkspaceConfig,
  parseRubyVersionParts,
  resetConfigWarningsForTests,
  resolveTargetRubyVersionParts,
} from "../server/src/config.js";
import { LintEngine } from "../server/src/engine.js";
import { applyFixes } from "../server/src/fixer.js";
import {
  getIndexSnapshotPath,
  INDEX_CACHE_PRISMCOP_VERSION,
  INDEX_CACHE_SCHEMA_VERSION,
  loadProjectSnapshot,
} from "../server/src/navigation/diskCache.js";
import { parseRuby } from "../server/src/parser.js";
import { getToggleBlockStyleAction } from "../server/src/refactor/toggleBlockStyle.js";
import { ALL_RULES } from "../server/src/rules/index.js";
import { disableCommentWithoutReasonRule } from "../server/src/rules/lint/disableCommentWithoutReason.js";
import { findByOrAssignmentMemoizationRule } from "../server/src/rules/rails/findByOrAssignmentMemoization.js";
import { multipleRoutePathsRule } from "../server/src/rules/rails/multipleRoutePaths.js";
import { redirectBackOrToRule } from "../server/src/rules/rails/redirectBackOrTo.js";
import { yamlLoadRule } from "../server/src/rules/security/yamlLoad.js";
import {
  buildTodoYaml,
  generateTodoBaseline,
  wireInheritFromTodo,
} from "../server/src/todoGenerator.js";
import type { WorkspaceConfig } from "../server/src/types.js";
import { WorkspaceManager } from "../server/src/workspaceManager.js";

const tempDirs: string[] = [];

function createTempTree(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "prismcop-v036-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

function makeConfig(overrides: Partial<WorkspaceConfig> = {}): WorkspaceConfig {
  return {
    targetRubyVersion: 3.3,
    targetRubyVersionParts: { major: 3, minor: 3 },
    targetRailsVersion: 7.1,
    targetRailsVersionParts: { major: 7, minor: 1 },
    excludePatterns: [],
    disabledRules: new Set(),
    severityOverrides: new Map(),
    ...overrides,
  };
}

function applyTextEdits(
  source: string,
  edits: Array<{
    range: {
      start: { line: number; character: number };
      end: { line: number; character: number };
    };
    newText: string;
  }>
): string {
  const lines = source.split("\n");
  const posToOffset = (line: number, character: number): number => {
    let offset = 0;
    for (let i = 0; i < line; i++) {
      offset += lines[i]!.length + 1;
    }
    return offset + character;
  };
  let out = source;
  const sorted = [...edits].sort(
    (a, b) =>
      posToOffset(b.range.start.line, b.range.start.character) -
      posToOffset(a.range.start.line, a.range.start.character)
  );
  for (const e of sorted) {
    const start = posToOffset(e.range.start.line, e.range.start.character);
    const end = posToOffset(e.range.end.line, e.range.end.character);
    out = out.slice(0, start) + e.newText + out.slice(end);
  }
  return out;
}

afterEach(() => {
  clearRubyVersionCacheForTests();
  resetConfigWarningsForTests();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.3.6 Section 1: Cached TargetRubyVersion Detection & Cop Gating", () => {
  it("parses and compares RubyVersion parts using integer math", () => {
    expect(parseRubyVersionParts(2.7)).toEqual({ major: 2, minor: 7 });
    expect(parseRubyVersionParts("3.3.6")).toEqual({ major: 3, minor: 3 });
    expect(parseRubyVersionParts("ruby-3.2.2")).toEqual({ major: 3, minor: 2 });
    expect(parseRubyVersionParts("ruby 1.8.7p374")).toEqual({
      major: 1,
      minor: 8,
    });
    expect(compareRubyVersions({ major: 3, minor: 10 }, { major: 3, minor: 2 })).toBeGreaterThan(0);
    expect(isRubyVersionAtLeast({ major: 2, minor: 3 }, { major: 2, minor: 3 })).toBe(true);
    expect(isRubyVersionAtLeast({ major: 2, minor: 2 }, { major: 2, minor: 3 })).toBe(false);
    expect(isRubyVersionAtLeast(null, { major: 3, minor: 1 })).toBe(true);
  });

  it("resolves priority order: explicit > AllCops/top-level TargetRubyVersion > .ruby-version > Gemfile.lock > Gemfile", () => {
    const dir = createTempTree({
      ".prismcop.yml": "TargetRubyVersion: '3.1.4'\n",
      ".ruby-version": "# pin\nruby-2.7.8\n",
      "Gemfile.lock": "GEM\n  specs:\n\nRUBY VERSION\n   ruby 2.6.10p210\n",
      Gemfile: "ruby '2.5.9'\n",
    });

    expect(resolveTargetRubyVersionParts(dir, "3.4.0")).toEqual({
      major: 3,
      minor: 4,
    });
    expect(resolveTargetRubyVersionParts(dir)).toEqual({ major: 3, minor: 1 });

    // Remove .prismcop.yml -> .ruby-version wins
    rmSync(path.join(dir, ".prismcop.yml"));
    expect(resolveTargetRubyVersionParts(dir)).toEqual({ major: 2, minor: 7 });

    // Remove .ruby-version -> Gemfile.lock RUBY VERSION wins
    rmSync(path.join(dir, ".ruby-version"));
    expect(resolveTargetRubyVersionParts(dir)).toEqual({ major: 2, minor: 6 });

    // Remove Gemfile.lock -> Gemfile pinned ruby wins
    rmSync(path.join(dir, "Gemfile.lock"));
    expect(resolveTargetRubyVersionParts(dir)).toEqual({ major: 2, minor: 5 });
  });

  it("ignores commented, file:-indirected, and open-ended Gemfile ruby constraints", () => {
    const dir = createTempTree({
      Gemfile: [
        'source "https://rubygems.org"',
        '# ruby "2.2.0"',
        'ruby file: ".ruby-version"',
        'ruby ">= 3.0"',
        'ruby "< 4.0"',
      ].join("\n"),
    });
    expect(resolveTargetRubyVersionParts(dir)).toBeNull();

    writeFileSync(
      path.join(dir, "Gemfile"),
      'source "https://rubygems.org"\nruby "~> 3.2.0"\n',
      "utf8"
    );
    const future = new Date(Date.now() + 5000);
    utimesSync(path.join(dir, "Gemfile"), future, future);
    expect(resolveTargetRubyVersionParts(dir)).toEqual({ major: 3, minor: 2 });
  });

  it("invalidates (mtimeMs, size) cache when .ruby-version changes on disk", () => {
    const dir = createTempTree({
      ".ruby-version": "2.2.10\n",
    });
    expect(resolveTargetRubyVersionParts(dir)).toEqual({ major: 2, minor: 2 });

    writeFileSync(path.join(dir, ".ruby-version"), "3.3.6\n", "utf8");
    const future = new Date(Date.now() + 10_000);
    utimesSync(path.join(dir, ".ruby-version"), future, future);
    expect(resolveTargetRubyVersionParts(dir)).toEqual({ major: 3, minor: 3 });
  });

  it("gates modern Ruby cops on older runtimes while keeping them active when Ruby version is unknown (null)", async () => {
    const engine = new LintEngine(ALL_RULES);
    const sample = [
      "h = { :foo => 1 }",
      "items.map { |x| [x] }.flatten(1)",
    ].join("\n") + "\n";

    // Ruby 1.8: Style/HashSyntax (>= 1.9), Performance/FlatMap (>= 1.9), Style/FrozenStringLiteralComment (>= 2.3) all skipped
    const dir18 = createTempTree({
      "Gemfile.lock": "RUBY VERSION\n   ruby 1.8.7p374\n",
    });
    const cfg18 = loadWorkspaceConfig(dir18);
    expect(cfg18.targetRubyVersionParts).toEqual({ major: 1, minor: 8 });
    const res18 = await engine.lint(sample, path.join(dir18, "lib/a.rb"), cfg18, dir18);
    const codes18 = res18.offenses.map((o) => o.code);
    expect(codes18).not.toContain("Style/HashSyntax");
    expect(codes18).not.toContain("Performance/FlatMap");
    expect(codes18).not.toContain("Style/FrozenStringLiteralComment");

    // Unknown Ruby version (no marker files): targetRubyVersionParts === null, modern cops stay active and SyntaxCompat stays quiet
    const dirUnknown = createTempTree({});
    const cfgUnknown = loadWorkspaceConfig(dirUnknown);
    expect(cfgUnknown.targetRubyVersionParts).toBeNull();
    const resUnknown = await engine.lint(
      sample + "a&.b\n",
      path.join(dirUnknown, "lib/a.rb"),
      cfgUnknown,
      dirUnknown
    );
    const codesUnknown = resUnknown.offenses.map((o) => o.code);
    expect(codesUnknown).toContain("Style/HashSyntax");
    expect(codesUnknown).toContain("Performance/FlatMap");
    expect(codesUnknown).toContain("Style/FrozenStringLiteralComment");
    expect(codesUnknown).not.toContain("SyntaxCompat/SafeNavigation");
  });
});

describe("v0.3.6 Section 2: .prismcop_todo.yml Baseline Generator & Safe inherit_from", () => {
  it("blocks ../ traversal, symlink escapes, cycles, and enforces max depth 5 in inherit_from", () => {
    const outer = createTempTree({
      "secret.yml": "Lint/Debugger:\n  Enabled: false\n",
      "project/.prismcop.yml": "inherit_from: ../secret.yml\n",
    });
    const warnings: string[] = [];
    const cfgTraversal = loadWorkspaceConfig(path.join(outer, "project"), null, {
      onWarning: (m) => warnings.push(m),
    });
    expect(cfgTraversal.disabledRules.has("Lint/Debugger")).toBe(false);
    expect(warnings.some((w) => w.includes("outside project root"))).toBe(true);

    // Symlink escape pointing outside project root
    const symProject = createTempTree({
      ".prismcop.yml": "inherit_from: .linked_escape.yml\n",
    });
    symlinkSync(
      path.join(outer, "secret.yml"),
      path.join(symProject, ".linked_escape.yml")
    );
    const symWarnings: string[] = [];
    const cfgSymlink = loadWorkspaceConfig(symProject, null, {
      onWarning: (m) => symWarnings.push(m),
    });
    expect(cfgSymlink.disabledRules.has("Lint/Debugger")).toBe(false);
    expect(symWarnings.some((w) => w.includes("outside project root"))).toBe(true);

    // Max inheritance depth 5 cap (depth 6 ignored)
    const deepDir = createTempTree({
      ".prismcop.yml": "inherit_from: .d1.yml\n",
      ".d1.yml": "inherit_from: .d2.yml\n",
      ".d2.yml": "inherit_from: .d3.yml\n",
      ".d3.yml": "inherit_from: .d4.yml\n",
      ".d4.yml": "inherit_from: .d5.yml\n",
      ".d5.yml": "inherit_from: .d6.yml\nRails/Output:\n  Enabled: false\n",
      ".d6.yml": "Lint/Debugger:\n  Enabled: false\n",
    });
    const depthWarnings: string[] = [];
    const cfgDeep = loadWorkspaceConfig(deepDir, null, {
      onWarning: (m) => depthWarnings.push(m),
    });
    expect(cfgDeep.disabledRules.has("Rails/Output")).toBe(true);
    expect(cfgDeep.disabledRules.has("Lint/Debugger")).toBe(false);
    expect(depthWarnings.some((w) => w.includes("depth limit"))).toBe(true);
  });

  it("generates deterministic .prismcop_todo.yml, never silences Lint/Syntax, drops fixed files, and handles non-trivial .prismcop.yml safely", async () => {
    const dir = createTempTree({
      ".prismcop.yml":
        "Style/FrozenStringLiteralComment:\n  Enabled: false\nStyle/Documentation:\n  Enabled: false\n",
      "app/models/zeta.rb": "puts 'z'\nbinding.pry\n",
      "app/models/alpha.rb": "binding.pry\n",
    });

    const first = await generateTodoBaseline(dir);
    expect(first.offenseCount).toBe(3);
    expect(first.copCount).toBe(2);
    expect(first.syntaxErrorCount).toBe(0);
    expect(first.wireStatus).toBe("updated");

    const todoText = readFileSync(first.todoPath, "utf8");
    expect(todoText).toContain(
      "# Generated by PrismCop v0.3.6 — run `prismcop --auto-gen-config` to regenerate."
    );
    // Alphabetical cop ordering (`Lint/Debugger` before `Rails/Output`) + per-cop counts
    expect(todoText.indexOf("Lint/Debugger:")).toBeLessThan(
      todoText.indexOf("Rails/Output:")
    );
    expect(todoText).toContain("# Offense count: 2\nLint/Debugger:");
    expect(todoText).toContain("# Offense count: 1\nRails/Output:");
    // Alphabetical file ordering
    expect(todoText.indexOf("'app/models/alpha.rb'")).toBeLessThan(
      todoText.indexOf("'app/models/zeta.rb'")
    );

    // Fix alpha.rb -> regenerating ignores existing .prismcop_todo.yml and drops alpha.rb
    writeFileSync(path.join(dir, "app/models/alpha.rb"), "class Alpha; end\n", "utf8");
    const second = await generateTodoBaseline(dir);
    expect(second.offenseCount).toBe(2);
    expect(second.wireStatus).toBe("unchanged");
    const updatedTodo = readFileSync(second.todoPath, "utf8");
    expect(updatedTodo).not.toContain("app/models/alpha.rb");

    // Non-trivial YAML anchor `inherit_from: *base` -> leaves .prismcop.yml untouched and returns "manual"
    const manualDir = createTempTree({
      ".prismcop.yml": "base: &base .base.yml\ninherit_from: *base\n",
    });
    const beforeManual = readFileSync(path.join(manualDir, ".prismcop.yml"), "utf8");
    const manualWire = wireInheritFromTodo(manualDir);
    expect(manualWire.status).toBe("manual");
    expect(manualWire.manualInstruction).toContain(".prismcop_todo.yml");
    expect(readFileSync(path.join(manualDir, ".prismcop.yml"), "utf8")).toBe(
      beforeManual
    );

    // `buildTodoYaml` with 0 offenses produces clean comment-only file
    const emptyYaml = buildTodoYaml(new Map(), 0, 0);
    expect(emptyYaml).toContain("# Generated by PrismCop v0.3.6");
    expect(emptyYaml).toContain("# Offense count: 0");
  });

  it("CLI --auto-gen-config prints summary, exits 0 on valid files, and exits 1 when Lint/Syntax errors exist", async () => {
    const cleanDir = createTempTree({
      ".prismcop.yml":
        "Style/FrozenStringLiteralComment:\n  Enabled: false\nStyle/Documentation:\n  Enabled: false\n",
      "app/models/bad.rb": "binding.pry\n",
    });
    let out1 = "";
    let err1 = "";
    const exit1 = await runCli(["--auto-gen-config"], {
      cwd: cleanDir,
      stdout: (s) => {
        out1 += s;
      },
      stderr: (s) => {
        err1 += s;
      },
    });
    expect(exit1).toBe(0);
    expect(err1).toBe("");
    expect(out1).toMatch(/Created \.prismcop_todo\.yml \(1 offense silenced across 1 cop\)/);

    const brokenDir = createTempTree({
      ".prismcop.yml": "Style/FrozenStringLiteralComment:\n  Enabled: false\n",
      "app/models/broken.rb": "def broken(\n",
    });
    let err2 = "";
    const exit2 = await runCli(["--auto-gen-config"], {
      cwd: brokenDir,
      stdout: () => {},
      stderr: (s) => {
        err2 += s;
      },
    });
    expect(exit2).toBe(1);
    expect(err2).toContain("Lint/Syntax");
    const brokenTodo = readFileSync(
      path.join(brokenDir, ".prismcop_todo.yml"),
      "utf8"
    );
    expect(brokenTodo).not.toContain("Lint/Syntax");
  });
});

describe("v0.3.6 Section 3: 4 New Mentorship Cops (69 Total Cops)", () => {
  it("registers 68 AST/layout rules (+ Lint/Syntax = 69 total cops)", () => {
    expect(ALL_RULES).toHaveLength(72);
    const codes = new Set(ALL_RULES.map((r) => r.code));
    expect(codes.has("Lint/DisableCommentWithoutReason")).toBe(true);
    expect(codes.has("Rails/FindByOrAssignmentMemoization")).toBe(true);
    expect(codes.has("Rails/RedirectBackOrTo")).toBe(true);
    expect(codes.has("Rails/MultipleRoutePaths")).toBe(true);
  });

  it("Lint/DisableCommentWithoutReason flags bare/empty-reason disable & todo directives and accepts -- <reason>", async () => {
    const engine = new LintEngine([disableCommentWithoutReasonRule]);
    const code = [
      "# prismcop:disable Lint/Debugger",
      "# rubocop:disable all",
      "# rubocop:todo Style/HashSyntax -- ...",
      "# prismcop:disable Rails/Output -- CLI stdout is intentional",
      "# prismcop:enable Lint/Debugger",
      "# normal comment mentioning disable",
      "x = 1 # rubocop:disable Lint/UselessAssignment",
    ].join("\n") + "\n";

    const { offenses } = await engine.lint(code, "lib/sample.rb", makeConfig());
    expect(offenses).toHaveLength(4);
    expect(offenses.every((o) => o.code === "Lint/DisableCommentWithoutReason")).toBe(true);
    expect(offenses[0]!.message).toContain("-- <reason>");
  });

  it("Rails/FindByOrAssignmentMemoization flags @ivar ||= ...find_by on Rails >= 4.0, skips find_by!, Rails 3.2, and non-Rails", async () => {
    const engine = new LintEngine([findByOrAssignmentMemoizationRule]);
    const code = [
      "def current_user",
      "  @user ||= User.find_by(id: 1)",
      "  @admin ||= find_by(role: :admin)",
      "  @org ||= scope.find_by(active: true)",
      "  @strict ||= User.find_by!(id: 1)",
      "end",
    ].join("\n") + "\n";

    // Rails 4.0+ -> 3 offenses (skips find_by!)
    const res40 = await engine.lint(
      code,
      "app/controllers/base.rb",
      makeConfig({ targetRailsVersion: 4.0, targetRailsVersionParts: { major: 4, minor: 0 } })
    );
    expect(res40.offenses).toHaveLength(3);
    expect(res40.offenses[0]!.message).toContain("defined?(@user)");

    // Rails 3.2 -> skipped
    const res32 = await engine.lint(
      code,
      "app/controllers/base.rb",
      makeConfig({ targetRailsVersion: 3.2, targetRailsVersionParts: { major: 3, minor: 2 } })
    );
    expect(res32.offenses).toHaveLength(0);

    // Non-Rails Ruby file -> skipped
    const resNonRails = await engine.lint(
      code,
      "lib/plain.rb",
      makeConfig({ targetRailsVersion: null, targetRailsVersionParts: null })
    );
    expect(resNonRails.offenses).toHaveLength(0);
  });

  it("Rails/RedirectBackOrTo flags Rails >= 7.0, auto-fixes safely, and omits fix on unsafe patterns", async () => {
    const engine = new LintEngine([redirectBackOrToRule]);

    // Safe auto-fixes
    const fixable = [
      'redirect_back(fallback_location: root_path, notice: "Saved")',
      "redirect_back fallback_location: root_path",
      'self.redirect_back(notice: "OK", fallback_location: orders_path)',
    ].join("\n") + "\n";

    const res70 = await engine.lint(
      fixable,
      "app/controllers/orders_controller.rb",
      makeConfig({ targetRailsVersion: 7.0, targetRailsVersionParts: { major: 7, minor: 0 } })
    );
    expect(res70.offenses).toHaveLength(3);
    expect(res70.offenses.every((o) => o.fix?.safe === true)).toBe(true);
    const fixed = applyFixes(
      fixable,
      res70.offenses.map((o) => o.fix!).filter(Boolean)
    );
    expect(fixed).toBe(
      [
        'redirect_back_or_to(root_path, notice: "Saved")',
        "redirect_back_or_to root_path",
        'self.redirect_back_or_to(orders_path, notice: "OK")',
      ].join("\n") + "\n"
    );

    // Rails 6.1 -> skipped
    const res61 = await engine.lint(
      fixable,
      "app/controllers/orders_controller.rb",
      makeConfig({ targetRailsVersion: 6.1, targetRailsVersionParts: { major: 6, minor: 1 } })
    );
    expect(res61.offenses).toHaveLength(0);

    // Unsafe patterns -> diagnostic reported, fix omitted
    const guarded = [
      "redirect_back(\n  # keep comment\n  fallback_location: root_path\n)",
      "redirect_back(fallback_location: root_path, **opts)",
      "redirect_back(fallback_location: { controller: :home, action: :index })",
    ].join("\n") + "\n";
    const resGuarded = await engine.lint(
      guarded,
      "app/controllers/orders_controller.rb",
      makeConfig({ targetRailsVersion: 7.1, targetRailsVersionParts: { major: 7, minor: 1 } })
    );
    expect(resGuarded.offenses).toHaveLength(3);
    expect(resGuarded.offenses.every((o) => o.fix === undefined)).toBe(true);
  });

  it("Rails/MultipleRoutePaths flags multi-path & array/%w routes only in config/routes files", async () => {
    const engine = new LintEngine([multipleRoutePathsRule]);
    const code = [
      'get "/users", "/members", to: "users#index"',
      'post ["/a", "/b"], to: "items#create"',
      'match %w[/x /y], to: "pages#show", via: :get',
      'get "/single", to: "users#index"',
      'get ["/only_one"], to: "users#index"',
    ].join("\n") + "\n";

    const resRoutes = await engine.lint(code, "config/routes.rb", makeConfig());
    expect(resRoutes.offenses).toHaveLength(3);

    const resDrawn = await engine.lint(code, "config/routes/api.rb", makeConfig());
    expect(resDrawn.offenses).toHaveLength(3);

    const resNonRoute = await engine.lint(code, "app/services/http.rb", makeConfig());
    expect(resNonRoute.offenses).toHaveLength(0);
  });
});

describe("v0.3.6 Section 4: AST Refactoring Action Toggle { ... } <-> do ... end", () => {
  const uri = "file:///workspace/app/models/sample.rb";

  it("converts { ... } to do ... end with params, without params, empty block, and indentation", async () => {
    const src1 = "  items.map { |x| x * 2 }\n";
    const parsed1 = await parseRuby(src1);
    const act1 = getToggleBlockStyleAction(
      parsed1,
      src1,
      { start: { line: 0, character: 12 }, end: { line: 0, character: 13 } },
      uri
    );
    expect(act1?.kind).toBe(CodeActionKind.RefactorRewrite);
    expect(act1?.title).toBe("Convert `{ ... }` block to `do ... end`");
    expect(applyTextEdits(src1, act1!.edit!.changes![uri]!)).toBe(
      "  items.map do |x|\n    x * 2\n  end\n"
    );

    const srcEmpty = "items.each {}\n";
    const parsedEmpty = await parseRuby(srcEmpty);
    const actEmpty = getToggleBlockStyleAction(
      parsedEmpty,
      srcEmpty,
      { start: { line: 0, character: 11 }, end: { line: 0, character: 12 } },
      uri
    );
    expect(applyTextEdits(srcEmpty, actEmpty!.edit!.changes![uri]!)).toBe(
      "items.each do\nend\n"
    );
  });

  it("rejects { ... } -> do ... end when Ruby precedence would change", async () => {
    const unsafeSamples = [
      "foo bar { |x| x }\n",
      "foo bar.map { |x| x }\n",
      "a + b.map { |x| x }\n",
      "!items.any? { |x| x > 0 }\n",
    ];
    for (const src of unsafeSamples) {
      const parsed = await parseRuby(src);
      const braceCol = src.indexOf("{");
      const act = getToggleBlockStyleAction(
        parsed,
        src,
        { start: { line: 0, character: braceCol }, end: { line: 0, character: braceCol + 1 } },
        uri
      );
      expect(act).toBeNull();
    }

    // Parenthesized outer call IS safe
    const safeParen = "foo(bar { |x| x })\n";
    const parsedParen = await parseRuby(safeParen);
    const braceCol = safeParen.indexOf("{");
    const actParen = getToggleBlockStyleAction(
      parsedParen,
      safeParen,
      { start: { line: 0, character: braceCol }, end: { line: 0, character: braceCol + 1 } },
      uri
    );
    expect(actParen).not.toBeNull();
  });

  it("converts do ... end to { ... } for single-statement and empty blocks and enforces all safety guards", async () => {
    const src1 = "items.map do |x|\n  x * 2\nend\n";
    const parsed1 = await parseRuby(src1);
    const act1 = getToggleBlockStyleAction(
      parsed1,
      src1,
      { start: { line: 0, character: 10 }, end: { line: 0, character: 12 } },
      uri
    );
    expect(act1?.title).toBe("Convert `do ... end` block to `{ ... }`");
    expect(applyTextEdits(src1, act1!.edit!.changes![uri]!)).toBe(
      "items.map { |x| x * 2 }\n"
    );

    // Cursor on `end` also triggers
    const actEnd = getToggleBlockStyleAction(
      parsed1,
      src1,
      { start: { line: 2, character: 0 }, end: { line: 2, character: 3 } },
      uri
    );
    expect(actEnd).not.toBeNull();

    // Cursor inside block body does NOT trigger (no lightbulb spam)
    const actBody = getToggleBlockStyleAction(
      parsed1,
      src1,
      { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } },
      uri
    );
    expect(actBody).toBeNull();

    // Empty `do ... end` -> `{}`
    const srcEmpty = "items.each do\nend\n";
    const parsedEmpty = await parseRuby(srcEmpty);
    const actEmpty = getToggleBlockStyleAction(
      parsedEmpty,
      srcEmpty,
      { start: { line: 0, character: 11 }, end: { line: 0, character: 13 } },
      uri
    );
    expect(applyTextEdits(srcEmpty, actEmpty!.edit!.changes![uri]!)).toBe(
      "items.each {}\n"
    );

    // Guard rejections
    const guardedSamples = [
      // Unparenthesized args on owning CallNode
      "foo bar do |x|\n  x\nend\n",
      // Multi-statement body
      "items.each do |x|\n  a(x)\n  b(x)\nend\n",
      // Comment inside block
      "items.map do |x|\n  # double\n  x * 2\nend\n",
      // Rescue inside block
      "items.map do |x|\n  work(x)\nrescue StandardError\n  nil\nend\n",
      // Heredoc inside block
      "items.map do |x|\n  <<~TXT\n    hi\n  TXT\nend\n",
      // Resulting single line > 120 chars
      `items.map do |x|\n  "${"a".repeat(120)}"\nend\n`,
    ];

    for (const src of guardedSamples) {
      const parsed = await parseRuby(src);
      const doCol = src.indexOf("do");
      const act = getToggleBlockStyleAction(
        parsed,
        src,
        { start: { line: 0, character: doCol }, end: { line: 0, character: doCol + 2 } },
        uri
      );
      expect(act).toBeNull();
    }
  });
});

describe("v0.3.6 Section 5: Warm Disk Cache Compatibility (0.3.5 -> 0.3.6)", () => {
  it("preserves INDEX_CACHE_SCHEMA_VERSION = 3 and loads existing v0.3.5 snapshots cleanly", async () => {
    expect(INDEX_CACHE_SCHEMA_VERSION).toBe(3);
    expect(INDEX_CACHE_PRISMCOP_VERSION).toBe("0.3.7");

    const storageDir = createTempTree({});
    const projectRoot = createTempTree({
      "app/models/user.rb": "class User; end\n",
    });

    const snapPath = getIndexSnapshotPath(storageDir, projectRoot);
    mkdirSync(path.dirname(snapPath), { recursive: true });
    writeFileSync(
      snapPath,
      JSON.stringify({
        schemaVersion: 3,
        prismcopVersion: "0.3.5",
        projectRoot,
        files: {
          "app/models/user.rb": {
            mtimeMs: 1234,
            size: 16,
            symbols: [
              {
                name: "User",
                qualifiedName: "User",
                containerName: "",
                kind: "class",
                visibility: "public",
                signature: "class User",
                range: {
                  start: { line: 0, character: 0 },
                  end: { line: 0, character: 15 },
                },
                selectionRange: {
                  start: { line: 0, character: 6 },
                  end: { line: 0, character: 10 },
                },
              },
            ],
            classes: [],
            refs: [],
          },
        },
      }),
      "utf8"
    );

    const loaded = await loadProjectSnapshot(storageDir, projectRoot);
    expect(loaded).not.toBeNull();
    expect(loaded!.files).toHaveLength(1);
    expect(loaded!.files[0]!.symbols[0]!.qualifiedName).toBe("User");
    expect(loaded!.files[0]!.symbols[0]!.uri).toBe(
      pathToFileURL(path.join(projectRoot, "app/models/user.rb")).href
    );
  });
});

describe("v0.3.6 Code Review Remediation Regressions (H1-H4, M1-M5, L1)", () => {
  it("immediately overrides cached Gemfile.lock when a previously absent .ruby-version is created", () => {
    const dir = createTempTree({
      "Gemfile.lock": "RUBY VERSION\n   ruby 2.6.10p210\n",
    });
    expect(resolveTargetRubyVersionParts(dir)).toEqual({ major: 2, minor: 6 });

    writeFileSync(path.join(dir, ".ruby-version"), "3.3.6\n", "utf8");
    expect(resolveTargetRubyVersionParts(dir)).toEqual({ major: 3, minor: 3 });
  });

  it("rejects .tool-versions ref:/path: & open-ended ranges, preserves 3.10/7.10 in CLI & virtual docs, and warns without fix on YAML.load Ruby 2.0 (H4, M4)", async () => {
    expect(parseRubyVersionParts("ref:release-2.0")).toBeNull();
    expect(parseRubyVersionParts("path:/opt/builds/v1.0/ruby")).toBeNull();
    expect(parseRubyVersionParts(">= 3.0")).toBeNull();
    expect(parseRubyVersionParts("foo-bar-1.8")).toBeNull();

    const tvDir = createTempTree({
      ".tool-versions": [
        "nodejs 22.0.0",
        "ruby path:/opt/builds/v1.0/ruby",
        "ruby ref:release-2.0",
      ].join("\n"),
      "Gemfile.lock": "RUBY VERSION\n   ruby 3.2.4p10\n",
    });
    expect(resolveTargetRubyVersionParts(tvDir)).toEqual({
      major: 3,
      minor: 2,
    });

    // CLI preserves exact string "3.10" and "7.10" without 3.91 / 7.91 corruption
    const parsedCli = parseCliArgs([
      "--target-ruby-version",
      "3.10",
      "--target-rails-version",
      "7.10",
      ".",
    ]);
    expect(parsedCli.ok).toBe(true);
    if (parsedCli.ok) {
      expect(parsedCli.args.targetRubyVersion).toBe("3.10");
      expect(parsedCli.args.targetRailsVersion).toBe("7.10");
    }

    const cfg71 = loadWorkspaceConfig(tvDir, "3.10", {
      targetRailsVersion: "7.1",
    });
    const cfg710 = loadWorkspaceConfig(tvDir, "3.10", {
      targetRailsVersion: "7.10",
    });
    expect(cfg71.targetRubyVersionParts).toEqual({ major: 3, minor: 10 });
    expect(cfg71.targetRailsVersionParts).toEqual({ major: 7, minor: 1 });
    expect(cfg710.targetRailsVersionParts).toEqual({ major: 7, minor: 10 });
    expect(serializeEffectiveConfig(cfg71)).not.toBe(
      serializeEffectiveConfig(cfg710)
    );

    // Virtual untitled document with targetRubyVersion "3.10" doesn't corrupt to 3.91
    const manager = new WorkspaceManager();
    manager.updateSettings({ targetRubyVersion: "3.10" });
    const diags = await manager.validateDocument(
      "untitled:Untitled-1",
      "# frozen_string_literal: true\nh = { :a => 1 }\n",
      1
    );
    expect(diags.some((d) => d.code === "Style/HashSyntax")).toBe(true);

    // Security/YAMLLoad reports RCE diagnostic on Ruby 2.0 while omitting `safe_load` quick-fix
    const yamlEngine = new LintEngine([yamlLoadRule]);
    const res20 = await yamlEngine.lint(
      "YAML.load(raw)\n",
      "lib/cfg.rb",
      makeConfig({
        targetRubyVersion: 2.0,
        targetRubyVersionParts: { major: 2, minor: 0 },
      })
    );
    expect(res20.offenses).toHaveLength(1);
    expect(res20.offenses[0]!.fix).toBeUndefined();

    const res21 = await yamlEngine.lint(
      "YAML.load(raw)\n",
      "lib/cfg.rb",
      makeConfig({
        targetRubyVersion: 2.1,
        targetRubyVersionParts: { major: 2, minor: 1 },
      })
    );
    expect(res21.offenses).toHaveLength(1);
    expect(res21.offenses[0]!.fix?.newText).toBe("safe_load");
  });

  it("Rails/RedirectBackOrTo omits fix on &blk, unparenthesized multiline if, unary +url, and parenthesized value with trailing kwargs (H1)", async () => {
    const engine = new LintEngine([redirectBackOrToRule]);
    const guarded = [
      "redirect_back(fallback_location: root_path, &blk)",
      "redirect_back fallback_location: if admin?\n  admin_path\nelse\n  root_path\nend",
      "redirect_back fallback_location: +url",
      'redirect_back fallback_location: (root_path), notice: "Saved"',
    ].join("\n") + "\n";

    const res = await engine.lint(
      guarded,
      "app/controllers/orders_controller.rb",
      makeConfig({
        targetRailsVersion: 7.1,
        targetRailsVersionParts: { major: 7, minor: 1 },
      })
    );
    expect(res.offenses).toHaveLength(4);
    expect(res.offenses.every((o) => o.fix === undefined)).toBe(true);
  });

  it("Toggle { ... } <-> do ... end guards while/until/for headers, pending heredocs, chained multiline receivers, and UTF-8 emoji offsets/length (H2, M2, L1)", async () => {
    const uri = "file:///workspace/app/models/sample.rb";

    // Loop headers and pending heredoc line must reject `{ ... } -> do ... end`
    const rejectedBraceToDo = [
      "while items.any? { |x| x.ready? }\n  work\nend\n",
      "until items.any? { |x| x.done? }\n  work\nend\n",
      "for y in items.select { |x| x.ok? }\n  work(y)\nend\n",
      "work while items.any? { |x| x.ready? }\n",
      "foo(<<~SQL, items.map { |x| x })\n  SELECT 1\nSQL\n",
    ];
    for (const src of rejectedBraceToDo) {
      const parsed = await parseRuby(src);
      const braceCol = src.indexOf("{");
      const act = getToggleBlockStyleAction(
        parsed,
        src,
        {
          start: { line: 0, character: braceCol },
          end: { line: 0, character: braceCol + 1 },
        },
        uri
      );
      expect(act).toBeNull();
    }

    // Chained multiline receiver: cursor on `.where` line must NOT trigger `.each`'s block
    const chained = [
      "User",
      "  .where(active: true)",
      "  .each do |u|",
      "    notify(u)",
      "  end",
      "",
    ].join("\n");
    const parsedChained = await parseRuby(chained);
    expect(
      getToggleBlockStyleAction(
        parsedChained,
        chained,
        { start: { line: 1, character: 4 }, end: { line: 1, character: 8 } },
        uri
      )
    ).toBeNull();
    expect(
      getToggleBlockStyleAction(
        parsedChained,
        chained,
        { start: { line: 2, character: 4 }, end: { line: 2, character: 7 } },
        uri
      )
    ).not.toBeNull();

    // UTF-8 emoji before & inside block: exact UTF-16 Range and code-point 120-char limit
    const emojiBrace = 'label = "🚀"; items.map { |x| "🎉 #{x}" }\n';
    const parsedEmoji = await parseRuby(emojiBrace);
    const braceUtf16Col = emojiBrace.indexOf("{");
    const emojiAct = getToggleBlockStyleAction(
      parsedEmoji,
      emojiBrace,
      {
        start: { line: 0, character: braceUtf16Col },
        end: { line: 0, character: braceUtf16Col + 1 },
      },
      uri
    );
    expect(emojiAct).not.toBeNull();
    expect(applyTextEdits(emojiBrace, emojiAct!.edit!.changes![uri]!)).toBe(
      'label = "🚀"; items.map do |x|\n  "🎉 #{x}"\nend\n'
    );

    // 120 code points containing emojis (UTF-16 length > 120, code-point length === 120) -> allowed!
    // `items.map { "🚀...🚀" }` -> `items.map { "` (13) + 104 rockets + `" }` (3) = 120 code points (224 UTF-16 units)
    const emojiDoEnd = `items.map do\n  "${"🚀".repeat(104)}"\nend\n`;
    const parsedEmojiDo = await parseRuby(emojiDoEnd);
    const emojiDoAct = getToggleBlockStyleAction(
      parsedEmojiDo,
      emojiDoEnd,
      { start: { line: 0, character: 10 }, end: { line: 0, character: 12 } },
      uri
    );
    expect(emojiDoAct).not.toBeNull();
  });

  it("wireInheritFromTodo preserves quoted # / ] paths safely, falls back to manual on indented inherit_from:, and coalesces concurrent runs (H3, M3)", async () => {
    // 1. Quoted `#` in scalar `inherit_from`
    const hashDir = createTempTree({
      ".prismcop.yml": "inherit_from: '.rubocop#base.yml' # shared\n",
    });
    const hashRes = wireInheritFromTodo(hashDir);
    expect(hashRes.status).toBe("updated");
    const hashYaml = readFileSync(path.join(hashDir, ".prismcop.yml"), "utf8");
    expect(hashYaml).toContain("  - '.rubocop#base.yml'");
    expect(hashYaml).toContain("  - .prismcop_todo.yml");

    // 2. Quoted `]` in flow array `inherit_from`
    const bracketDir = createTempTree({
      ".prismcop.yml": "inherit_from: ['.base[1].yml']\n",
    });
    const bracketRes = wireInheritFromTodo(bracketDir);
    expect(bracketRes.status).toBe("updated");
    const bracketYaml = readFileSync(
      path.join(bracketDir, ".prismcop.yml"),
      "utf8"
    );
    expect(bracketYaml).toBe(
      "inherit_from: ['.base[1].yml', .prismcop_todo.yml]\n"
    );

    // 3. Indented top-level `inherit_from:` -> untouched + "manual"
    const indentDir = createTempTree({
      ".prismcop.yml": "  inherit_from: .base.yml\n  AllCops:\n    TargetRubyVersion: 3.3\n",
    });
    const beforeIndent = readFileSync(
      path.join(indentDir, ".prismcop.yml"),
      "utf8"
    );
    const indentRes = wireInheritFromTodo(indentDir);
    expect(indentRes.status).toBe("manual");
    expect(readFileSync(path.join(indentDir, ".prismcop.yml"), "utf8")).toBe(
      beforeIndent
    );

    // 4. Concurrent `generateTodoBaseline` calls coalesce to the same in-flight promise
    const concDir = createTempTree({
      ".prismcop.yml":
        "Style/FrozenStringLiteralComment:\n  Enabled: false\n",
      "app/models/a.rb": "binding.pry\n",
    });
    const p1 = generateTodoBaseline(concDir);
    const p2 = generateTodoBaseline(concDir);
    expect(p1).toBe(p2);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
  });

  it("Lint/DisableCommentWithoutReason re-enables on # prismcop:enable all/Lint, ignores reasonless disable for subsequent lines, and omits inline disable quick-fix (M1)", async () => {
    const engine = new LintEngine([disableCommentWithoutReasonRule]);
    const code = [
      "# prismcop:disable Lint/DisableCommentWithoutReason -- legacy header",
      "# rubocop:disable Style/HashSyntax",
      "# prismcop:enable all",
      "# rubocop:disable Rails/Output",
      "# prismcop:disable Lint/DisableCommentWithoutReason",
      "# rubocop:disable Lint/Debugger",
    ].join("\n") + "\n";

    const { offenses } = await engine.lint(code, "lib/sample.rb", makeConfig());
    // Line 1 is suppressed by reasoned line 0; line 2 re-enables all;
    // line 3, line 4 (reasonless self-disable), and line 5 (not suppressed by reasonless line 4) are all flagged!
    expect(offenses).toHaveLength(3);

    // FixerStore must NOT offer `Disable Lint/DisableCommentWithoutReason for this line`
    const dir = createTempTree({
      ".prismcop.yml":
        "Style/FrozenStringLiteralComment:\n  Enabled: false\n",
      "lib/a.rb": "# rubocop:disable Style/HashSyntax\nx = 1\n",
    });
    const fileUri = pathToFileURL(path.join(dir, "lib/a.rb")).href;
    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(dir).href]);
    await manager.validateDocument(
      fileUri,
      "# rubocop:disable Style/HashSyntax\nx = 1\n",
      1
    );
    const actions = manager.getCodeActions(
      fileUri,
      { start: { line: 0, character: 0 }, end: { line: 0, character: 20 } },
      [CodeActionKind.QuickFix]
    );
    expect(
      actions.some((a) =>
        a.title.includes("Disable Lint/DisableCommentWithoutReason")
      )
    ).toBe(false);
  });

  it("Rails/FindByOrAssignmentMemoization flags parenthesized (User.find_by(...)) and skips custom block-form find_by { ... } (M5)", async () => {
    const engine = new LintEngine([findByOrAssignmentMemoizationRule]);
    const code = [
      "@user ||= (User.find_by(id: 1))",
      "@item ||= items.find_by { |x| x.active? }",
      "@empty ||= User.find_by",
    ].join("\n") + "\n";

    const res = await engine.lint(
      code,
      "app/models/order.rb",
      makeConfig({
        targetRailsVersion: 7.1,
        targetRailsVersionParts: { major: 7, minor: 1 },
      })
    );
    expect(res.offenses).toHaveLength(1);
    expect(res.offenses[0]!.message).toContain("defined?(@user)");
  });

  it("VL1: single-line chained dual-block selects .where block on where/{ and .each block on each/{", async () => {
    const uri = "file:///workspace/app/models/user.rb";
    const src =
      "User.where { |query| query.very_long_predicate_name? }.each {}\n";
    const parsed = await parseRuby(src);

    // 1. Cursor directly on `.where`'s `{` toggles `.where`'s block
    const whereBraceCol = src.indexOf("{");
    const actWhereBrace = getToggleBlockStyleAction(
      parsed,
      src,
      {
        start: { line: 0, character: whereBraceCol },
        end: { line: 0, character: whereBraceCol + 1 },
      },
      uri
    );
    expect(actWhereBrace).not.toBeNull();
    expect(
      applyTextEdits(src, actWhereBrace!.edit!.changes![uri]!)
    ).toBe(
      "User.where do |query|\n  query.very_long_predicate_name?\nend.each {}\n"
    );

    // 2. Cursor on `where` method name also toggles `.where`'s block (smaller owning CallNode)
    const whereCol = src.indexOf("where");
    const actWhereHeader = getToggleBlockStyleAction(
      parsed,
      src,
      {
        start: { line: 0, character: whereCol },
        end: { line: 0, character: whereCol + 5 },
      },
      uri
    );
    expect(actWhereHeader).not.toBeNull();
    expect(
      applyTextEdits(src, actWhereHeader!.edit!.changes![uri]!)
    ).toBe(
      "User.where do |query|\n  query.very_long_predicate_name?\nend.each {}\n"
    );

    // 3. Cursor on `.each`'s `{` toggles `.each`'s block
    const eachBraceCol = src.lastIndexOf("{");
    const actEachBrace = getToggleBlockStyleAction(
      parsed,
      src,
      {
        start: { line: 0, character: eachBraceCol },
        end: { line: 0, character: eachBraceCol + 1 },
      },
      uri
    );
    expect(actEachBrace).not.toBeNull();
    expect(
      applyTextEdits(src, actEachBrace!.edit!.changes![uri]!)
    ).toBe(
      "User.where { |query| query.very_long_predicate_name? }.each do\nend\n"
    );
  });

  it("VL2: broken .rubocop.yml with TargetRubyVersion '3.10' and TargetRailsVersion '7.10' salvages exact integer parts", () => {
    const dir = createTempTree({
      ".rubocop.yml": [
        "AllCops:",
        '  TargetRubyVersion: "3.10"',
        '  TargetRailsVersion: "7.10"',
        "Broken:",
        "  bad: [unclosed",
      ].join("\n"),
    });

    const warnings: string[] = [];
    const cfg = loadWorkspaceConfig(dir, null, {
      onWarning: (m) => warnings.push(m),
    });
    expect(warnings).toHaveLength(1);
    expect(cfg.targetRubyVersionParts).toEqual({ major: 3, minor: 10 });
    expect(cfg.targetRailsVersionParts).toEqual({ major: 7, minor: 10 });
  });

  it("VL3: generateTodoBaseline & wireInheritFromTodo honor custom configPath inside projectRoot and return manual when outside", async () => {
    const outer = createTempTree({
      "shared/external.yml":
        "Style/FrozenStringLiteralComment:\n  Enabled: false\n",
      "repo/config/rubocop.yml": [
        "Style/FrozenStringLiteralComment:",
        "  Enabled: false",
        "Style/Documentation:",
        "  Enabled: false",
        "",
      ].join("\n"),
      "repo/app/models/first.rb": "binding.pry\n",
      "repo/app/models/second.rb": "binding.pry\n",
    });

    const repoDir = path.join(outer, "repo");
    const customConfigFile = path.join(repoDir, "config/rubocop.yml");

    // 1. Custom `configPath: "config/rubocop.yml"` patches `config/rubocop.yml` with `../.prismcop_todo.yml`
    // and does NOT create `<repoDir>/.prismcop.yml`
    const first = await generateTodoBaseline(repoDir, {
      configPath: "config/rubocop.yml",
    });
    expect(first.wireStatus).toBe("updated");
    expect(first.offenseCount).toBe(2);
    expect(existsSync(path.join(repoDir, ".prismcop.yml"))).toBe(false);

    const patchedConfig = readFileSync(customConfigFile, "utf8");
    expect(patchedConfig).toContain("inherit_from: ../.prismcop_todo.yml");

    // `loadWorkspaceConfig` with `configPath: "config/rubocop.yml"` loads `../.prismcop_todo.yml` cleanly
    const loadedCfg = loadWorkspaceConfig(repoDir, null, {
      configPath: "config/rubocop.yml",
    });
    expect(
      isRuleExcludedForFile("Lint/Debugger", "app/models/first.rb", loadedCfg)
    ).toBe(true);
    expect(
      isRuleExcludedForFile("Lint/Debugger", "app/models/second.rb", loadedCfg)
    ).toBe(true);

    // Regenerating after fixing `first.rb` ignores `../.prismcop_todo.yml` and prunes `first.rb`
    writeFileSync(
      path.join(repoDir, "app/models/first.rb"),
      "class First; end\n",
      "utf8"
    );
    const second = await generateTodoBaseline(repoDir, {
      configPath: "config/rubocop.yml",
    });
    expect(second.wireStatus).toBe("unchanged");
    expect(second.offenseCount).toBe(1);
    const prunedTodo = readFileSync(second.todoPath, "utf8");
    expect(prunedTodo).not.toContain("app/models/first.rb");
    expect(prunedTodo).toContain("app/models/second.rb");

    // 2. Custom `configPath` outside `projectRoot` returns `"manual"` without writing `.prismcop.yml` or external file
    const outsideDir = createTempTree({
      "app/models/bad.rb": "binding.pry\n",
    });
    const externalConfig = path.join(outer, "shared/external.yml");
    const externalBefore = readFileSync(externalConfig, "utf8");
    const outsideRes = await generateTodoBaseline(outsideDir, {
      configPath: externalConfig,
    });
    expect(outsideRes.wireStatus).toBe("manual");
    expect(outsideRes.manualInstruction).toContain("outside project root");
    expect(existsSync(path.join(outsideDir, ".prismcop.yml"))).toBe(false);
    expect(readFileSync(externalConfig, "utf8")).toBe(externalBefore);
  });
});
