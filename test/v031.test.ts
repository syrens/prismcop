import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CodeActionKind, DiagnosticSeverity } from "vscode-languageserver/node";
import { runCli } from "../cli/src/index.js";
import {
  canonicalizePath,
  computeRelativePath,
  findProjectRoot,
  isFileExcluded,
  isPathInside,
  isRuleExcludedForFile,
  loadWorkspaceConfig,
  normalizePosixPath,
  parseRubyVersion,
  resetConfigWarningsForTests,
} from "../server/src/config.js";
import { FixerStore } from "../server/src/fixer.js";
import { prismVersionForTarget } from "../server/src/parser.js";
import {
  ALL_RULES,
  getRuleDocUrl,
  LINT_RULES,
  RAILS_RULES,
  SYNTAX_COMPAT_RULES,
} from "../server/src/rules/index.js";
import {
  isWatchedConfigFile,
  uriToFilePath,
  WorkspaceManager,
} from "../server/src/workspaceManager.js";
import { autoFixSafeSnippet, autoFixSnippet, lintSnippet } from "./helpers.js";

const tempDirs: string[] = [];

function createTempTree(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "prismcop-v031-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  resetConfigWarningsForTests();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.3.1 Section 1 & 2: Single-Window Multi-Project Resolution, Nested Engines & Ruby 4.0+", () => {
  it("resolves independent Ruby versions (2.1.5, 2.6.3, 3.2.2, 4.0.10) in one parent workspace window without restart", async () => {
    const parent = createTempTree({
      "windows/project1/.ruby-version": "2.1.5\n",
      "windows/project1/app/models/user.rb": "user&.name\n",
      "windows/project2/.ruby-version": "2.6.3\n",
      "windows/project2/app/models/order.rb": "[1, 2].map { _1 * 2 }\n",
      "windows/project3/.ruby-version": "3.2.2\n",
      "windows/project3/app/models/item.rb":
        "# frozen_string_literal: true\ndef double(x) = x * 2\n",
      "windows/project4/.ruby-version": "4.0.10\n",
      "windows/project4/app/models/modern.rb": [
        "# frozen_string_literal: true",
        "def forward(&)",
        "  [1, 2].map { it * 2 }",
        "  yield_self(&)",
        "end",
        "def endless_fn(x) = x + 1",
        "case { a: 1 }",
        "in { a: }",
        "  a",
        "end",
        "",
      ].join("\n"),
    });

    const windowsDir = path.join(parent, "windows");
    const p1File = path.join(windowsDir, "project1/app/models/user.rb");
    const p2File = path.join(windowsDir, "project2/app/models/order.rb");
    const p3File = path.join(windowsDir, "project3/app/models/item.rb");
    const p4File = path.join(windowsDir, "project4/app/models/modern.rb");

    expect(findProjectRoot(p1File, windowsDir)).toBe(
      canonicalizePath(path.join(windowsDir, "project1"))
    );
    expect(findProjectRoot(p4File, windowsDir)).toBe(
      canonicalizePath(path.join(windowsDir, "project4"))
    );

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(windowsDir).href]);

    // Project 1 (2.1.5): disables Style/FrozenStringLiteralComment, flags `&.`
    const d1 = await manager.validateDocument(
      pathToFileURL(p1File).href,
      "user&.name\n",
      1
    );
    expect(d1.map((d) => d.code)).toContain("SyntaxCompat/SafeNavigation");
    expect(d1.map((d) => d.code)).not.toContain(
      "Style/FrozenStringLiteralComment"
    );

    // Project 2 (2.6.3): allows `&.`, flags `_1` numbered params and missing frozen_string_literal
    const d2 = await manager.validateDocument(
      pathToFileURL(p2File).href,
      "user&.name\n[1, 2].map { _1 * 2 }\n",
      1
    );
    expect(d2.map((d) => d.code)).not.toContain("SyntaxCompat/SafeNavigation");
    expect(d2.map((d) => d.code)).toContain("SyntaxCompat/NumberedParameters");
    expect(d2.map((d) => d.code)).toContain("Style/FrozenStringLiteralComment");

    // Project 3 (3.2.2): allows endless methods and `&.` cleanly
    const d3 = await manager.validateDocument(
      pathToFileURL(p3File).href,
      "# frozen_string_literal: true\ndef double(x) = x * 2\n",
      1
    );
    expect(
      d3.filter((d) => String(d.code).startsWith("SyntaxCompat/"))
    ).toHaveLength(0);

    // Project 4 (4.0.10): resolves TargetRubyVersion = 4.0 with zero SyntaxCompat or Syntax errors
    const cfg4 = loadWorkspaceConfig(path.join(windowsDir, "project4"));
    expect(cfg4.targetRubyVersion).toBe(4.0);
    const d4 = await manager.validateDocument(
      pathToFileURL(p4File).href,
      readFileSync(p4File, "utf8"),
      1
    );
    expect(
      d4.filter(
        (d) =>
          d.code === "Lint/Syntax" ||
          String(d.code).startsWith("SyntaxCompat/")
      )
    ).toHaveLength(0);

    expect(manager.hasCachedConfig(path.join(windowsDir, "project1"))).toBe(true);
    expect(manager.hasCachedConfig(path.join(windowsDir, "project2"))).toBe(true);
    expect(manager.hasCachedConfig(path.join(windowsDir, "project3"))).toBe(true);
    expect(manager.hasCachedConfig(path.join(windowsDir, "project4"))).toBe(true);

    // Live invalidation when `.ruby-version` or `.prismcop_todo.yml` changes
    expect(
      isWatchedConfigFile(path.join(windowsDir, "project1/.prismcop_todo.yml"))
    ).toBe(true);
    writeFileSync(
      path.join(windowsDir, "project1/.ruby-version"),
      "3.3.0\n",
      "utf8"
    );
    manager.invalidateConfigForUri(
      pathToFileURL(path.join(windowsDir, "project1/.ruby-version")).href
    );
    expect(manager.hasCachedConfig(path.join(windowsDir, "project1"))).toBe(false);
    expect(manager.hasCachedConfig(path.join(windowsDir, "project2"))).toBe(true);

    const d1After = await manager.validateDocument(
      pathToFileURL(p1File).href,
      "# frozen_string_literal: true\nuser&.name\n",
      2
    );
    expect(d1After).toHaveLength(0);
  });

  it("inherits root .rubocop.yml / .prismcop.yml and relative Exclude globs for nested Rails engines with their own Gemfile (C1)", async () => {
    const repo = createTempTree({
      ".rubocop.yml": [
        "AllCops:",
        "  TargetRubyVersion: 3.3",
        "Style/Documentation:",
        "  Enabled: false",
        "Lint/Debugger:",
        "  Exclude:",
        "    - engines/billing/app/models/legacy.rb",
        "",
      ].join("\n"),
      ".ruby-version": "3.3.0\n",
      Gemfile: '# frozen_string_literal: true\nsource "https://rubygems.org"\n',
      "engines/billing/Gemfile":
        '# frozen_string_literal: true\nsource "https://rubygems.org"\n',
      "engines/billing/app/models/invoice.rb":
        "# frozen_string_literal: true\nclass Invoice; end\n",
      "engines/billing/app/models/legacy.rb":
        "# frozen_string_literal: true\nbinding.pry\n",
    });

    const invoiceFile = path.join(repo, "engines/billing/app/models/invoice.rb");
    const legacyFile = path.join(repo, "engines/billing/app/models/legacy.rb");

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(repo).href]);

    // Style/Documentation disabled at root MUST apply inside nested engine
    const invoiceDiags = await manager.validateDocument(
      pathToFileURL(invoiceFile).href,
      readFileSync(invoiceFile, "utf8"),
      1
    );
    expect(invoiceDiags).toHaveLength(0);

    // Root-relative per-cop Exclude MUST match `engines/billing/app/models/legacy.rb`
    const legacyDiags = await manager.validateDocument(
      pathToFileURL(legacyFile).href,
      readFileSync(legacyFile, "utf8"),
      1
    );
    expect(legacyDiags.map((d) => d.code)).not.toContain("Lint/Debugger");

    // Standalone CLI parity: exits 0 cleanly across root + nested engine
    let cliOut = "";
    let cliErr = "";
    const cliExit = await runCli(["--no-cache", "--format", "json", "."], {
      cwd: repo,
      stdout: (s) => {
        cliOut += s;
      },
      stderr: (s) => {
        cliErr += s;
      },
    });
    expect(cliExit).toBe(0);
    expect(cliErr).toBe("");
    expect(JSON.parse(cliOut).summary.offense_count).toBe(0);
  });

  it("parses Ruby 4.0+ and double-digit minor versions monotonically without clamping (M2)", async () => {
    expect(parseRubyVersion("4.0.0")).toBe(4.0);
    expect(parseRubyVersion("4.0.10")).toBe(4.0);
    expect(parseRubyVersion("ruby-4.0.0")).toBe(4.0);
    expect(parseRubyVersion(4.0)).toBe(4.0);

    // Double-digit minor versions stay strictly monotonic and never collapse to 3.1 / 4.1
    const v39 = parseRubyVersion("3.9.0")!;
    const v310 = parseRubyVersion("3.10.0")!;
    const v49 = parseRubyVersion("4.9.0")!;
    const v410 = parseRubyVersion("4.10.0")!;
    expect(v310).toBeGreaterThan(v39);
    expect(v310).toBeLessThan(4.0);
    expect(prismVersionForTarget(v310)).toBe("4.0");
    expect(v410).toBeGreaterThan(v49);
    expect(v410).toBeLessThan(5.0);

    const modernCode = [
      "def greet(&)",
      "  items.map { it.to_s }",
      "  items.map { _1.to_s }",
      "  call_other(&)",
      "end",
      "def add(a, b) = a + b",
      "x = { a:, b: }",
      "case x",
      "in { a: }",
      "  a",
      "end",
      "",
    ].join("\n");

    const res = await lintSnippet(modernCode, {
      rubyVersion: 4.0,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(res.offenses).toHaveLength(0);
  });
});

describe("v0.3.1 Section 1.2 & 1.3: Windows Path/URI Normalization & Inherited Config Watcher Invalidation", () => {
  it("handles percent-encoded Windows drive URIs, mixed drive casing, isPathInside boundaries, and POSIX glob matching (M4)", async () => {
    expect(
      normalizePosixPath("C:\\windows\\project1\\app\\models\\user.rb")
    ).toBe("C:/windows/project1/app/models/user.rb");

    const encodedWinPath = uriToFilePath(
      "file:///c%3A/windows/project1/app/models/user.rb"
    );
    expect(encodedWinPath).toMatch(
      /^c:[\\/]windows[\\/]project1[\\/]app[\\/]models[\\/]user\.rb$/
    );

    expect(
      computeRelativePath("C:\\windows\\project1", encodedWinPath)
    ).toBe("app/models/user.rb");

    expect(isPathInside(encodedWinPath, "C:\\windows\\project1")).toBe(true);
    expect(
      isPathInside("C:\\windows\\project10\\app\\models\\user.rb", "C:\\windows\\project1")
    ).toBe(false);

    const config = {
      targetRubyVersion: 3.3,
      targetRailsVersion: 7.1,
      excludePatterns: ["app/models/legacy_*.rb"],
      disabledRules: new Set<string>(),
      severityOverrides: new Map(),
      copExcludePatterns: new Map([
        ["Rails/SaveBang", ["app/models/legacy_*.rb"]],
      ]),
      copIncludePatterns: new Map([
        ["Rails/HttpPositionalArguments", ["spec/**/*", "test/**/*"]],
      ]),
      configDir: "C:\\windows\\project1",
    };

    expect(
      isFileExcluded(
        "C:\\windows\\project1\\app\\models\\legacy_user.rb",
        "C:\\windows\\project1",
        config
      )
    ).toBe(true);
    expect(isFileExcluded(encodedWinPath, "C:\\windows\\project1", config)).toBe(
      false
    );

    expect(
      isRuleExcludedForFile(
        "Rails/HttpPositionalArguments",
        "spec\\controllers\\users_controller_spec.rb",
        config
      )
    ).toBe(false);
    expect(
      isRuleExcludedForFile(
        "Rails/HttpPositionalArguments",
        "app\\controllers\\users_controller.rb",
        config
      )
    ).toBe(true);

    const res = await lintSnippet("get :show, id: 1\n", {
      filePath: "spec\\controllers\\users_controller_spec.rb",
      railsVersion: 7.1,
      rules: RAILS_RULES,
    });
    expect(res.offenses.map((o) => o.code)).toContain(
      "Rails/HttpPositionalArguments"
    );
  });

  it("invalidates dependent projectRoot caches when a sibling shared inherit_from YAML changes (M3)", async () => {
    const parent = createTempTree({
      "shared/.rubocop_base.yml": "Lint/Debugger:\n  Enabled: true\n",
      "project1/.prismcop.yml": "inherit_from: ../shared/.rubocop_base.yml\n",
      "project1/app/models/user.rb": "# frozen_string_literal: true\nbinding.pry\n",
      "project2/.ruby-version": "3.3.0\n",
      "project2/app/models/order.rb": "# frozen_string_literal: true\nclass Order; end\n",
    });

    const sharedFile = path.join(parent, "shared/.rubocop_base.yml");
    const p1File = path.join(parent, "project1/app/models/user.rb");
    const p2File = path.join(parent, "project2/app/models/order.rb");

    expect(isWatchedConfigFile(sharedFile)).toBe(true);

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(parent).href]);

    const d1Before = await manager.validateDocument(
      pathToFileURL(p1File).href,
      readFileSync(p1File, "utf8"),
      1
    );
    expect(d1Before.map((d) => d.code)).toContain("Lint/Debugger");

    await manager.validateDocument(
      pathToFileURL(p2File).href,
      readFileSync(p2File, "utf8"),
      1
    );
    expect(manager.hasCachedConfig(path.join(parent, "project1"))).toBe(true);
    expect(manager.hasCachedConfig(path.join(parent, "project2"))).toBe(true);

    // Edit sibling shared config and notify WorkspaceManager
    writeFileSync(sharedFile, "Lint/Debugger:\n  Enabled: false\n", "utf8");
    manager.invalidateConfigForUri(pathToFileURL(sharedFile).href);

    expect(manager.hasCachedConfig(path.join(parent, "project1"))).toBe(false);
    // Unrelated project2 remains cached
    expect(manager.hasCachedConfig(path.join(parent, "project2"))).toBe(true);

    const d1After = await manager.validateDocument(
      pathToFileURL(p1File).href,
      readFileSync(p1File, "utf8"),
      2
    );
    expect(d1After.map((d) => d.code)).not.toContain("Lint/Debugger");
  });
});

describe("v0.3.1 Section 3: inherit_from & CLI --auto-gen-config", () => {
  it("supports single & array inherit_from, deduplicated Exclude merging, Exclude: [] reset, diamond graphs, cycle detection, and missing file warnings (L2)", () => {
    const warnings: string[] = [];
    const dir = createTempTree({
      ".common.yml": "Lint/Debugger:\n  Enabled: true\n",
      ".branch_a.yml": [
        "inherit_from: .common.yml",
        "AllCops:",
        "  TargetRubyVersion: 3.0",
        "  Exclude:",
        "    - legacy/old.rb",
        "Lint/Debugger:",
        "  Enabled: false",
        "Rails/Output:",
        "  Enabled: true",
        "  Exclude:",
        "    - app/services/one.rb",
      ].join("\n"),
      ".branch_b.yml": [
        "inherit_from: .common.yml",
        "Rails/Output:",
        "  Exclude:",
        "    - app/services/one.rb",
        "    - app/services/two.rb",
      ].join("\n"),
      ".cycle.yml": "inherit_from: .prismcop.yml\n",
      ".prismcop.yml": [
        "inherit_from:",
        "  - .branch_a.yml",
        "  - .branch_b.yml",
        "  - .cycle.yml",
        "  - .missing_optional.yml",
        "AllCops:",
        "  TargetRubyVersion: 3.3",
        "  Exclude:",
        "    - db/seeds.rb",
        "Rails/Output:",
        "  Exclude:",
        "    - app/services/three.rb",
      ].join("\n"),
    });

    const config = loadWorkspaceConfig(dir, null, {
      onWarning: (msg) => warnings.push(msg),
    });

    expect(config.targetRubyVersion).toBe(3.3);
    // Diamond graph: .branch_b re-applies .common.yml (`Lint/Debugger: Enabled: true`) over .branch_a's disable
    expect(config.disabledRules.has("Lint/Debugger")).toBe(false);
    expect(config.excludePatterns).toEqual(["legacy/old.rb", "db/seeds.rb"]);
    expect(config.copExcludePatterns?.get("Rails/Output")).toEqual([
      "app/services/one.rb",
      "app/services/two.rb",
      "app/services/three.rb",
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(".missing_optional.yml");

    // Explicit `Exclude: []` clears inherited exclusions
    const resetDir = createTempTree({
      ".base.yml": "Rails/Output:\n  Exclude:\n    - app/a.rb\n",
      ".prismcop.yml":
        "inherit_from: .base.yml\nRails/Output:\n  Exclude: []\n",
    });
    const resetCfg = loadWorkspaceConfig(resetDir);
    expect(resetCfg.copExcludePatterns?.get("Rails/Output")).toBeUndefined();
  });

  it("CLI --auto-gen-config preserves existing .rubocop.yml without shadowing, baselines to 0, and prunes fixed files", async () => {
    const dir = createTempTree({
      ".rubocop.yml": [
        "AllCops:",
        "  TargetRubyVersion: 3.3",
        "Style/Documentation:",
        "  Enabled: false",
        "",
      ].join("\n"),
      "app/models/noisy.rb": [
        "# frozen_string_literal: true",
        "class Noisy",
        "  def work",
        "    binding.pry",
        "    puts 'debug'",
        "  end",
        "end",
        "",
      ].join("\n"),
      "app/models/clean.rb": "# frozen_string_literal: true\nclass Clean; end\n",
    });

    let genOut = "";
    let genErr = "";
    const genExit = await runCli(["--auto-gen-config"], {
      cwd: dir,
      stdout: (s) => {
        genOut += s;
      },
      stderr: (s) => {
        genErr += s;
      },
    });

    expect(genExit).toBe(0);
    expect(genErr).toBe("");
    expect(genOut).toContain(".prismcop_todo.yml");

    const todoPath = path.join(dir, ".prismcop_todo.yml");
    const prismcopPath = path.join(dir, ".prismcop.yml");
    expect(existsSync(todoPath)).toBe(true);
    expect(existsSync(prismcopPath)).toBe(true);

    // .prismcop.yml inherits BOTH .rubocop.yml and .prismcop_todo.yml so .rubocop.yml is never shadowed
    const prismcopContent = readFileSync(prismcopPath, "utf8");
    expect(prismcopContent).toContain("- .rubocop.yml");
    expect(prismcopContent).toContain("- .prismcop_todo.yml");

    const todoContent = readFileSync(todoPath, "utf8");
    expect(todoContent).toContain("Lint/Debugger:");
    expect(todoContent).not.toContain("Style/Documentation:");

    // Re-running CLI reports 0 offenses and exits 0
    let rerunOut = "";
    let rerunErr = "";
    const rerunExit = await runCli(["--no-cache", "--format", "json", "."], {
      cwd: dir,
      stdout: (s) => {
        rerunOut += s;
      },
      stderr: (s) => {
        rerunErr += s;
      },
    });
    expect(rerunExit).toBe(0);
    expect(rerunErr).toBe("");
    expect(JSON.parse(rerunOut).summary.offense_count).toBe(0);

    // Fix noisy.rb and re-run --auto-gen-config -> stale exclusion pruned cleanly
    writeFileSync(
      path.join(dir, "app/models/noisy.rb"),
      "# frozen_string_literal: true\nclass Noisy; end\n",
      "utf8"
    );
    const regenExit = await runCli(["--auto-gen-config"], {
      cwd: dir,
      stdout: () => {},
      stderr: () => {},
    });
    expect(regenExit).toBe(0);
    const prunedTodo = readFileSync(todoPath, "utf8");
    expect(prunedTodo).not.toContain("Lint/Debugger:");
    expect(prunedTodo).toContain("Offense count: 0");
  });

  it("CLI --auto-gen-config handles leading --- markers, commented/empty inherit_from, !ruby/regexp flow arrays, double-runs, and <subdir> targets (H1, H2, L1)", async () => {
    // 1. Leading `---` YAML document marker + idempotent double run
    const docStartDir = createTempTree({
      ".prismcop.yml": [
        "# Header comment",
        "---",
        "AllCops:",
        "  TargetRubyVersion: 3.3",
        "Style/FrozenStringLiteralComment:",
        "  Enabled: false",
        "",
      ].join("\n"),
      "app/models/bad.rb": "binding.pry\n",
    });

    for (let run = 0; run < 2; run++) {
      let err = "";
      const ec = await runCli(["--auto-gen-config"], {
        cwd: docStartDir,
        stdout: () => {},
        stderr: (s) => {
          err += s;
        },
      });
      expect(ec).toBe(0);
      expect(err).toBe("");
    }

    const docStartYaml = readFileSync(
      path.join(docStartDir, ".prismcop.yml"),
      "utf8"
    );
    expect(docStartYaml.indexOf("---")).toBeLessThan(
      docStartYaml.indexOf("inherit_from: .prismcop_todo.yml")
    );
    expect(
      await runCli(["--no-cache", "."], {
        cwd: docStartDir,
        stdout: () => {},
        stderr: () => {},
      })
    ).toBe(0);

    // 2. Commented block sequence `inherit_from:` + empty `inherit_from:` + `!ruby/regexp` flow array
    const commentedDir = createTempTree({
      ".base.yml": "Style/FrozenStringLiteralComment:\n  Enabled: false\n",
      ".prismcop.yml": [
        "inherit_from:",
        "  # Shared rules",
        "  - .base.yml",
        "AllCops:",
        "  Exclude:",
        "    - !ruby/regexp /\\Aspec\\/fixtures\\//",
        "",
      ].join("\n"),
      "app/models/bad.rb": "binding.pry\n",
    });

    expect(
      await runCli(["--auto-gen-config"], {
        cwd: commentedDir,
        stdout: () => {},
        stderr: () => {},
      })
    ).toBe(0);
    const commentedYaml = readFileSync(
      path.join(commentedDir, ".prismcop.yml"),
      "utf8"
    );
    expect(commentedYaml.match(/^inherit_from:/gm)).toHaveLength(1);
    expect(commentedYaml).toContain("# Shared rules");
    expect(commentedYaml).toContain("- .prismcop_todo.yml");
    expect(
      await runCli(["--no-cache", "."], {
        cwd: commentedDir,
        stdout: () => {},
        stderr: () => {},
      })
    ).toBe(0);

    // 3. Empty `inherit_from:` key (no duplicate key error)
    const emptyInheritDir = createTempTree({
      ".prismcop.yml": [
        "inherit_from:",
        "Style/FrozenStringLiteralComment:",
        "  Enabled: false",
        "",
      ].join("\n"),
      "app/models/bad.rb": "binding.pry\n",
    });
    expect(
      await runCli(["--auto-gen-config"], {
        cwd: emptyInheritDir,
        stdout: () => {},
        stderr: () => {},
      })
    ).toBe(0);
    expect(
      readFileSync(path.join(emptyInheritDir, ".prismcop.yml"), "utf8").match(
        /^inherit_from:/gm
      )
    ).toHaveLength(1);
    expect(
      await runCli(["--no-cache", "."], {
        cwd: emptyInheritDir,
        stdout: () => {},
        stderr: () => {},
      })
    ).toBe(0);

    // 4. Flow array with `!ruby/regexp` double-run idempotency
    const flowDir = createTempTree({
      ".base.yml": "Style/FrozenStringLiteralComment:\n  Enabled: false\n",
      ".prismcop.yml": [
        "inherit_from: [.base.yml]",
        "AllCops:",
        "  Exclude:",
        "    - !ruby/regexp /\\Atmp\\//",
        "",
      ].join("\n"),
      "app/models/bad.rb": "binding.pry\n",
    });
    await runCli(["--auto-gen-config"], { cwd: flowDir, stdout: () => {}, stderr: () => {} });
    await runCli(["--auto-gen-config"], { cwd: flowDir, stdout: () => {}, stderr: () => {} });
    const flowYaml = readFileSync(path.join(flowDir, ".prismcop.yml"), "utf8");
    expect(flowYaml.match(/\.prismcop_todo\.yml/g)).toHaveLength(1);

    // 5. `--auto-gen-config app/` writes to repo root instead of shadowing `app/.prismcop.yml` (H2)
    const subdirRepo = createTempTree({
      ".rubocop.yml": "Style/FrozenStringLiteralComment:\n  Enabled: false\n",
      Gemfile: 'source "https://rubygems.org"\n',
      "app/models/bad.rb": "binding.pry\n",
    });
    expect(
      await runCli(["--auto-gen-config", "app"], {
        cwd: subdirRepo,
        stdout: () => {},
        stderr: () => {},
      })
    ).toBe(0);
    expect(existsSync(path.join(subdirRepo, ".prismcop_todo.yml"))).toBe(true);
    expect(existsSync(path.join(subdirRepo, ".prismcop.yml"))).toBe(true);
    expect(existsSync(path.join(subdirRepo, "app/.prismcop.yml"))).toBe(false);
    expect(
      await runCli(["--no-cache", "."], {
        cwd: subdirRepo,
        stdout: () => {},
        stderr: () => {},
      })
    ).toBe(0);
  });
});

describe("v0.3.1 Section 4: Guardrail Cops (Lint/RescueException & Rails/HttpPositionalArguments)", () => {
  it("Lint/RescueException enforces unconditional bare raise, allows MyApp::Exception, and preserves ::StandardError (M1, L3)", async () => {
    expect(getRuleDocUrl("Lint/RescueException")).toContain(
      "lint/rescue_exception.md"
    );

    const bad = [
      "begin",
      "  work",
      "rescue Exception => e",
      "  log(e)",
      "end",
      "",
      "begin",
      "  work",
      "rescue ::Exception",
      "  log(:fail)",
      "end",
      "",
      "begin",
      "  work",
      "rescue StandardError, Exception => e",
      "  log(e)",
      "end",
      "",
      "# Conditional partial raise STILL swallows SystemExit/SIGTERM on else path",
      "begin",
      "  work",
      "rescue Exception => e",
      "  raise if e.is_a?(MyCustomFatal)",
      "  log(e)",
      "end",
      "",
      "# BlockNode (`proc { raise }`) MUST NOT exempt rescue Exception",
      "begin",
      "  work",
      "rescue Exception => e",
      "  cb = proc { raise }",
      "  log(cb)",
      "end",
      "",
      "# Inner rescued `begin ... raise ... rescue` MUST NOT exempt outer rescue Exception",
      "begin",
      "  work",
      "rescue Exception",
      "  begin",
      "    raise",
      "  rescue StandardError",
      "    nil",
      "  end",
      "end",
    ].join("\n");

    const resBad = await lintSnippet(bad, { rules: LINT_RULES });
    const rescueOffenses = resBad.offenses.filter(
      (o) => o.code === "Lint/RescueException"
    );
    expect(rescueOffenses).toHaveLength(6);
    expect(rescueOffenses[0]!.severity).toBe(DiagnosticSeverity.Warning);
    expect(rescueOffenses[0]!.message).toContain("SystemExit");
    expect(rescueOffenses[0]!.message).toContain("SignalException");
    expect(rescueOffenses[0]!.message).toContain("Interrupt");

    // Auto-fix on `rescue ::Exception` preserves `::` -> `::StandardError`
    const nsFix = await autoFixSnippet(
      "begin\n  work\nrescue ::Exception\n  log\nend\n",
      { rules: LINT_RULES }
    );
    expect(nsFix.fixed).toBe(
      "begin\n  work\nrescue ::StandardError\n  log\nend\n"
    );

    const good = [
      "begin",
      "  work",
      "rescue => e",
      "  log(e)",
      "end",
      "",
      "begin",
      "  work",
      "rescue StandardError => e",
      "  log(e)",
      "end",
      "",
      "begin",
      "  work",
      "rescue MyApp::Exception => e",
      "  log(e)",
      "end",
      "",
      "begin",
      "  work",
      "rescue Exception => e",
      "  ErrorTracker.notify(e)",
      "  raise",
      "end",
      "",
      "begin",
      "  work",
      "rescue Exception => e",
      "  if verbose?",
      "    log(e)",
      "    raise",
      "  else",
      "    raise",
      "  end",
      "end",
    ].join("\n");

    const resGood = await lintSnippet(good, { rules: LINT_RULES });
    expect(
      resGood.offenses.filter((o) => o.code === "Lint/RescueException")
    ).toHaveLength(0);
  });

  it("Rails/HttpPositionalArguments guards controller 3-arg session, mixed kwargs, heredocs, block DSLs, and routing specs (C2, H3, M5)", async () => {
    expect(getRuleDocUrl("Rails/HttpPositionalArguments")).toContain(
      "rails/http_positional_arguments.md"
    );

    // 1. Controller spec: 2-arg calls get safe params: fix; 3-arg call flags WITHOUT auto-fix (preserves session!)
    const controllerCode = [
      "get :show, id: 1",
      "post :create, { user: { name: 'A' } }",
      "get :show, { id: 1 }, { user_id: 42 }",
      "",
    ].join("\n");

    const ctrlRes = await autoFixSafeSnippet(controllerCode, {
      filePath: "spec/controllers/users_controller_spec.rb",
      railsVersion: 5.0,
      rules: RAILS_RULES,
    });
    const ctrlOffenses = ctrlRes.result.offenses.filter(
      (o) => o.code === "Rails/HttpPositionalArguments"
    );
    expect(ctrlOffenses).toHaveLength(3);
    expect(ctrlOffenses[0]!.fix?.safe).toBe(true);
    expect(ctrlOffenses[1]!.fix?.safe).toBe(true);
    expect(ctrlOffenses[2]!.fix).toBeUndefined();
    expect(ctrlRes.fixed).toBe(
      [
        "get :show, params: { id: 1 }",
        "post :create, params: { user: { name: 'A' } }",
        "get :show, { id: 1 }, { user_id: 42 }",
        "",
      ].join("\n")
    );

    // 2. Request spec with path string: 3-arg call gets safe params: + headers: auto-fix
    const reqRes = await autoFixSafeSnippet(
      "get '/users', { id: 1 }, { 'X-Auth' => '1' }\n",
      {
        filePath: "spec/requests/users_spec.rb",
        railsVersion: 7.1,
        rules: RAILS_RULES,
      }
    );
    expect(reqRes.fixed).toBe(
      "get '/users', params: { id: 1 }, headers: { 'X-Auth' => '1' }\n"
    );

    // 3. Skipped on Rails 4.2 and outside spec/ / test/
    const rails42 = await lintSnippet(controllerCode, {
      filePath: "spec/controllers/users_controller_spec.rb",
      railsVersion: 4.2,
      rules: RAILS_RULES,
    });
    expect(
      rails42.offenses.filter((o) => o.code === "Rails/HttpPositionalArguments")
    ).toHaveLength(0);

    const appController = await lintSnippet("get :show, id: 1\n", {
      filePath: "app/controllers/users_controller.rb",
      railsVersion: 7.1,
      rules: RAILS_RULES,
    });
    expect(
      appController.offenses.filter(
        (o) => o.code === "Rails/HttpPositionalArguments"
      )
    ).toHaveLength(0);

    // 4. False-positive guards: Rails 5 kwargs, routes.draw, with_routing, on: :member, block DSL, receivers
    const good = [
      "get :show, params: { id: 1 }",
      "post :create, params: { user: { name: 'A' } }, headers: { 'X-Auth' => '1' }",
      "Rails.application.routes.draw do",
      "  get '/test', to: 'admin#test'",
      "  post '/hook', id: 1",
      "end",
      "with_routing do |set|",
      "  set.draw { post :activate, on: :member }",
      "end",
      "post :activate, on: :member",
      "get '/health', provides: :json do",
      "  [200, {}, ['ok']]",
      "end",
      "client.get('/url', id: 1)",
      "",
    ].join("\n");

    const resGood = await lintSnippet(good, {
      filePath: "test/controllers/users_controller_test.rb",
      railsVersion: 7.1,
      rules: RAILS_RULES,
    });
    expect(
      resGood.offenses.filter((o) => o.code === "Rails/HttpPositionalArguments")
    ).toHaveLength(0);

    // 5. Mixed Rails 5 kwargs + positional params, splats, 4-arg calls, and 3-arg heredocs:
    //    flagged WITHOUT auto-fix (no corrupted syntax or swallowed kwargs!)
    const ambiguous = [
      "get :show, id: 1, xhr: true",
      "post :contact, name: 'Ada', body: 'Hello'",
      "get :show, id: 1, **extra",
      "get :show, { id: 1 }, { user_id: 2 }, { notice: 'ok' }",
      "post '/api', { payload: <<~JSON }, { 'X-Auth' => '1' }",
      '  {"a": 1}',
      "JSON",
      "",
    ].join("\n");

    const resAmbiguous = await autoFixSafeSnippet(ambiguous, {
      filePath: "spec/requests/users_spec.rb",
      railsVersion: 7.1,
      rules: RAILS_RULES,
    });
    const ambOffenses = resAmbiguous.result.offenses.filter(
      (o) => o.code === "Rails/HttpPositionalArguments"
    );
    expect(ambOffenses).toHaveLength(5);
    expect(ambOffenses.every((o) => o.fix === undefined)).toBe(true);
    expect(resAmbiguous.fixed).toBe(ambiguous);
  });
});

describe("v0.3.1 Section 5.1: CodeAction isPreferred & Deterministic Ordering", () => {
  it("orders safe auto-fix (isPreferred: true) before unsafe fixes and disable actions, sorted by diagnostic position (L3)", async () => {
    const code = "# frozen_string_literal: true\nputs :foo => 1   \n";
    const { offenses, parsed } = await lintSnippet(code, {
      filePath: "app/models/order.rb",
      rubyVersion: 3.3,
      rules: ALL_RULES,
    });

    const store = new FixerStore();
    const uri = "file:///workspace/app/models/order.rb";
    store.set(uri, 1, parsed.mapper, offenses);

    const actions = store.buildCodeActions(uri, {
      start: { line: 1, character: 0 },
      end: { line: 1, character: 17 },
    });

    const quickFixes = actions.filter(
      (a) => a.kind === CodeActionKind.QuickFix
    );
    expect(quickFixes.length).toBeGreaterThanOrEqual(4);

    // First two actions are safe auto-fixes sorted left-to-right by column (HashSyntax before TrailingWhitespace)
    expect(quickFixes[0]!.isPreferred).toBe(true);
    expect(quickFixes[0]!.title).toBe("PrismCop: Fix Style/HashSyntax");
    expect(quickFixes[1]!.isPreferred).toBe(true);
    expect(quickFixes[1]!.title).toBe("PrismCop: Fix Layout/TrailingWhitespace");

    const firstUnsafeIdx = quickFixes.findIndex((a) =>
      a.title.includes("(unsafe)")
    );
    const firstDisableIdx = quickFixes.findIndex((a) =>
      a.title.startsWith("Disable ")
    );
    expect(firstUnsafeIdx).toBe(2);
    expect(firstDisableIdx).toBeGreaterThan(firstUnsafeIdx);
  });
});
