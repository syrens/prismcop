import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import {
  canonicalizePath,
  computeRelativePath,
  DEFAULT_TARGET_RUBY_VERSION,
  findConfigFile,
  findProjectRoot,
  isFileExcluded,
  isRuleExcludedForFile,
  loadWorkspaceConfig,
  parseRubyVersion,
  resetConfigWarningsForTests,
  resolveTargetRubyVersion,
} from "../server/src/config.js";

const tempDirs: string[] = [];

function createTempWorkspace(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "prismcop-config-test-"));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  resetConfigWarningsForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseRubyVersion", () => {
  it("extracts MAJOR.MINOR from MRI formats, maps JRuby, and ignores non-MRI runtimes (M8)", () => {
    expect(parseRubyVersion(2.6)).toBe(2.6);
    expect(parseRubyVersion(3)).toBe(3.0);
    expect(parseRubyVersion("2.1.5")).toBe(2.1);
    expect(parseRubyVersion("\uFEFF2.6.10\n")).toBe(2.6);
    expect(parseRubyVersion("ruby-2.6.10")).toBe(2.6);
    expect(parseRubyVersion("3.2.2\n")).toBe(3.2);
    expect(parseRubyVersion("ruby 2.6.10p210")).toBe(2.6);
    expect(parseRubyVersion("~> 3.1.0")).toBe(3.1);

    // JRuby -> MRI compatibility mapping
    expect(parseRubyVersion("jruby-9.1.17.0")).toBe(2.3);
    expect(parseRubyVersion("jruby-9.2.20.1")).toBe(2.5);
    expect(parseRubyVersion("jruby-9.3.10.0")).toBe(2.6);
    expect(parseRubyVersion("jruby-9.4.5.0")).toBe(3.1);

    // Alternative runtimes & keywords must NOT produce bogus versions like 23.1
    expect(parseRubyVersion("truffleruby-23.1.0")).toBeNull();
    expect(parseRubyVersion("truffleruby+graalvm-24.0.1")).toBeNull();
    expect(parseRubyVersion("mruby-3.2.0")).toBeNull();
    expect(parseRubyVersion("rbx-5.0")).toBeNull();
    expect(parseRubyVersion("system")).toBeNull();
    expect(parseRubyVersion("default")).toBeNull();
    expect(parseRubyVersion("")).toBeNull();
    expect(parseRubyVersion(null)).toBeNull();
    expect(parseRubyVersion(undefined)).toBeNull();
  });
});

describe("resolveTargetRubyVersion priority chain", () => {
  it("1. prefers explicit VS Code setting over all workspace files", () => {
    const dir = createTempWorkspace({
      ".rubocop.yml": "AllCops:\n  TargetRubyVersion: 2.6\n",
      ".ruby-version": "2.1.5\n",
      ".tool-versions": "ruby 3.0.6\n",
      "Gemfile.lock": "RUBY VERSION\n   ruby 3.0.6p216\n",
      Gemfile: 'ruby "3.1.2"\n',
    });

    expect(resolveTargetRubyVersion(dir, "3.4")).toBe(3.4);
    expect(resolveTargetRubyVersion(dir, 2.7)).toBe(2.7);
  });

  it("2. uses .rubocop.yml AllCops.TargetRubyVersion over .ruby-version, .tool-versions, and Gemfile.lock", () => {
    const dir = createTempWorkspace({
      ".rubocop.yml": "AllCops:\n  TargetRubyVersion: 2.6\n",
      ".ruby-version": "3.2.2\n",
      ".tool-versions": "ruby 3.1.4\n",
      "Gemfile.lock": "RUBY VERSION\n   ruby 3.1.4p223\n",
    });

    expect(resolveTargetRubyVersion(dir)).toBe(2.6);
  });

  it("3a. uses .ruby-version when .rubocop.yml has no TargetRubyVersion", () => {
    const dir = createTempWorkspace({
      ".rubocop.yml": "AllCops:\n  NewCops: enable\n",
      ".ruby-version": "ruby-2.1.5\n",
      ".tool-versions": "ruby 3.1.4\n",
      "Gemfile.lock": "RUBY VERSION\n   ruby 3.2.2p53\n",
    });

    expect(resolveTargetRubyVersion(dir)).toBe(2.1);
  });

  it("3b. uses .tool-versions (`ruby x.y.z`) when .ruby-version is absent or non-MRI (M8)", () => {
    const dir = createTempWorkspace({
      ".ruby-version": "truffleruby-23.1.0\n",
      ".tool-versions": "nodejs 20.11.0\nruby 3.0.6 # legacy service\n",
      Gemfile: 'ruby "3.2.0"\n',
    });

    expect(resolveTargetRubyVersion(dir)).toBe(3.0);
  });

  it("4a. uses Gemfile.lock RUBY VERSION section (including CRLF) when .ruby-version/.tool-versions are absent", () => {
    const dir = createTempWorkspace({
      "Gemfile.lock": [
        "GEM",
        "  remote: https://rubygems.org/",
        "",
        "PLATFORMS",
        "  ruby",
        "",
        "RUBY VERSION",
        "   ruby 2.6.10p210",
        "",
        "BUNDLED WITH",
        "   2.4.10",
      ].join("\r\n"),
      Gemfile: 'ruby "3.1.0"\r\n',
    });

    expect(resolveTargetRubyVersion(dir)).toBe(2.6);
  });

  it("4b. falls back to Gemfile ruby declaration when Gemfile.lock has no RUBY VERSION", () => {
    const dir = createTempWorkspace({
      Gemfile: [
        'source "https://rubygems.org"',
        '# ruby "2.0.0"',
        "ruby '~> 3.1.4'",
      ].join("\n"),
    });

    expect(resolveTargetRubyVersion(dir)).toBe(3.1);
  });

  it("5. falls back to default 3.3 when no version sources exist", () => {
    const dir = createTempWorkspace({});
    expect(resolveTargetRubyVersion(dir)).toBe(DEFAULT_TARGET_RUBY_VERSION);
    expect(resolveTargetRubyVersion(dir)).toBe(3.3);
  });
});

describe("loadWorkspaceConfig & RuboCop compatibility (H6, M1)", () => {
  it("parses AllCops.Exclude, department/cop Enabled: false, per-cop Exclude/Include, and default excludes", () => {
    const dir = createTempWorkspace({
      ".rubocop.yml": [
        "AllCops:",
        "  TargetRubyVersion: 3.2",
        "  Exclude:",
        "    - db/schema.rb",
        "    - vendor/**/*",
        "",
        "Rails:",
        "  Enabled: false",
        "",
        "Rails/SaveBang:",
        "  Enabled: true",
        "  Exclude:",
        "    - app/models/legacy_*.rb",
        "",
        "Lint/Debugger:",
        "  Severity: error",
        "  Include:",
        "    - app/**/*.rb",
      ].join("\n"),
    });

    const config = loadWorkspaceConfig(dir);
    expect(config.targetRubyVersion).toBe(3.2);
    expect(config.excludePatterns).toEqual(["db/schema.rb", "vendor/**/*"]);
    expect(config.disabledRules.has("Rails")).toBe(true);
    expect(config.enabledRules?.has("Rails/SaveBang")).toBe(true);
    expect(config.severityOverrides.get("Lint/Debugger")).toBe(
      DiagnosticSeverity.Error
    );

    // Explicit AllCops.Exclude + built-in default excludes (vendor/**, node_modules/**, tmp/**, .git/**)
    expect(isFileExcluded(path.join(dir, "db/schema.rb"), dir, config)).toBe(
      true
    );
    expect(
      isFileExcluded(path.join(dir, "node_modules/pkg/test.rb"), dir, config)
    ).toBe(true);
    expect(isFileExcluded(path.join(dir, "tmp/cache/x.rb"), dir, config)).toBe(
      true
    );
    expect(isFileExcluded(path.join(dir, ".git/hooks/pre.rb"), dir, config)).toBe(
      true
    );
    expect(
      isFileExcluded(path.join(dir, "app/models/user.rb"), dir, config)
    ).toBe(false);

    // Per-cop Exclude & Include
    expect(
      isRuleExcludedForFile("Rails/SaveBang", "app/models/legacy_user.rb", config)
    ).toBe(true);
    expect(
      isRuleExcludedForFile("Rails/SaveBang", "app/models/user.rb", config)
    ).toBe(false);
    expect(
      isRuleExcludedForFile("Lint/Debugger", "lib/tasks/cleanup.rb", config)
    ).toBe(true);
    expect(
      isRuleExcludedForFile("Lint/Debugger", "app/models/user.rb", config)
    ).toBe(false);
  });

  it("resolves local inherit_from (.rubocop_todo.yml) and inherit_mode merge without circular loops", () => {
    const dir = createTempWorkspace({
      ".rubocop_todo.yml": [
        "inherit_from: .rubocop.yml",
        "AllCops:",
        "  Exclude:",
        "    - legacy/**/*",
        "Rails/Output:",
        "  Exclude:",
        "    - app/services/noisy.rb",
        "Lint/Debugger:",
        "  Enabled: false",
      ].join("\n"),
      ".rubocop.yml": [
        "inherit_from:",
        "  - .rubocop_todo.yml",
        "inherit_mode:",
        "  merge:",
        "    - Exclude",
        "AllCops:",
        "  TargetRubyVersion: 2.6",
        "  Exclude:",
        "    - db/schema.rb",
        "Lint/Debugger:",
        "  Enabled: true",
      ].join("\n"),
    });

    const config = loadWorkspaceConfig(dir);
    expect(config.targetRubyVersion).toBe(2.6);
    expect(config.excludePatterns).toEqual(["legacy/**/*", "db/schema.rb"]);
    expect(config.disabledRules.has("Lint/Debugger")).toBe(false);
    expect(
      isRuleExcludedForFile("Rails/Output", "app/services/noisy.rb", config)
    ).toBe(true);
  });

  it("tolerates !ruby/regexp and custom !ruby/* YAML tags without losing TargetRubyVersion (H6)", () => {
    const warnings: string[] = [];
    const dir = createTempWorkspace({
      ".rubocop.yml": [
        "AllCops:",
        "  TargetRubyVersion: 2.1",
        "  Exclude:",
        "    - !ruby/regexp /\\Aspec\\/fixtures\\//",
        "Custom/Cop:",
        "  Pattern: !ruby/symbol custom_sym",
        "  Meta: !ruby/object:MyStruct",
        "    enabled: true",
      ].join("\n"),
    });

    const config = loadWorkspaceConfig(dir, null, {
      onWarning: (msg) => warnings.push(msg),
    });

    expect(warnings).toHaveLength(0);
    expect(config.targetRubyVersion).toBe(2.1);
    expect(
      isFileExcluded(
        path.join(dir, "spec/fixtures/sample.rb"),
        dir,
        config
      )
    ).toBe(true);
  });

  it("emits a one-time warning on malformed .rubocop.yml and salvages valid TargetRubyVersion if present", () => {
    const warnings: string[] = [];
    const dir = createTempWorkspace({
      ".rubocop.yml":
        "AllCops:\n  TargetRubyVersion: 2.1\nBroken:\n  bad: [unclosed\n",
      ".ruby-version": "3.2.2\n",
    });

    const config1 = loadWorkspaceConfig(dir, null, {
      onWarning: (m) => warnings.push(m),
    });
    const config2 = loadWorkspaceConfig(dir, null, {
      onWarning: (m) => warnings.push(m),
    });

    expect(config1.targetRubyVersion).toBe(2.1);
    expect(config2.targetRubyVersion).toBe(2.1);
    // Deduplicated to a single warning per path
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Failed to parse");
  });

  it("gracefully falls back to .ruby-version when TargetRubyVersion itself is malformed", () => {
    const dir = createTempWorkspace({
      ".rubocop.yml": "AllCops:\n  TargetRubyVersion: [unclosed\n",
      ".ruby-version": "2.6.10\n",
    });

    const config = loadWorkspaceConfig(dir);
    expect(config.targetRubyVersion).toBe(2.6);
    expect(config.excludePatterns).toEqual([]);
    expect(config.disabledRules.size).toBe(0);
  });

  it("canonicalizes symlinked directories and case-folded relative paths cleanly (M1)", () => {
    const realRoot = createTempWorkspace({
      "app/models/user.rb": "class User; end\n",
    });
    const linkParent = mkdtempSync(path.join(os.tmpdir(), "prismcop-link-"));
    tempDirs.push(linkParent);
    const symlinkRoot = path.join(linkParent, "linked-proj");
    symlinkSync(realRoot, symlinkRoot);

    // Unsaved file inside symlinked workspace resolves to same realpath prefix
    const unsavedViaSymlink = path.join(
      symlinkRoot,
      "app/models/unsaved_model.rb"
    );
    expect(canonicalizePath(unsavedViaSymlink)).toBe(
      path.join(canonicalizePath(realRoot), "app/models/unsaved_model.rb")
    );
    expect(computeRelativePath(symlinkRoot, unsavedViaSymlink)).toBe(
      "app/models/unsaved_model.rb"
    );

    // Simulated case difference in root path
    const upperRoot = canonicalizePath(realRoot).toUpperCase();
    expect(
      computeRelativePath(upperRoot, canonicalizePath(unsavedViaSymlink), true)
    ).toBe("app/models/unsaved_model.rb");
  });

  it("prefers .prismcop.yml over .rubocop.yml, discovers configs upward, parses copOptions, and excludes default dirs (Phase 1)", () => {
    const dir = createTempWorkspace({
      ".prismcop.yml": [
        "AllCops:",
        "  TargetRubyVersion: 2.7",
        "Style/FrozenStringLiteralComment:",
        "  EnforcedStyle: never",
      ].join("\n"),
      ".rubocop.yml": "AllCops:\n  TargetRubyVersion: 3.2\n",
      "app/models/user.rb": "class User; end\n",
    });

    const found = findConfigFile(path.join(dir, "app/models"), dir);
    expect(found).toBe(path.join(canonicalizePath(dir), ".prismcop.yml"));

    const config = loadWorkspaceConfig(dir);
    expect(config.targetRubyVersion).toBe(2.7);
    expect(
      config.copOptions?.get("Style/FrozenStringLiteralComment")?.[
        "EnforcedStyle"
      ]
    ).toBe("never");

    // Expanded v0.2.0 default exclusions
    expect(isFileExcluded(path.join(dir, "db/schema.rb"), dir, config)).toBe(
      true
    );
    expect(
      isFileExcluded(path.join(dir, "log/development.log"), dir, config)
    ).toBe(true);
    expect(isFileExcluded(path.join(dir, "bin/rails"), dir, config)).toBe(true);
    expect(
      isFileExcluded(path.join(dir, "app/models/user.rb"), dir, config)
    ).toBe(false);
  });

  it("stops upward config traversal at .git root and reports strictConfig errors consistently (M4, M5)", () => {
    const outer = createTempWorkspace({
      ".rubocop.yml": "AllCops:\n  TargetRubyVersion: 2.1\n",
      "repo/.git/HEAD": "ref: refs/heads/main\n",
      "repo/app/models/user.rb": "class User; end\n",
    });

    const repoDir = path.join(outer, "repo");
    const modelsDir = path.join(repoDir, "app/models");
    // Must stop at repo/.git and NOT climb into outer/.rubocop.yml
    expect(findConfigFile(modelsDir)).toBeNull();
    expect(findProjectRoot(modelsDir)).toBe(canonicalizePath(repoDir));

    // strictConfig reports non-mapping YAML roots and does not deduplicate across invocations
    const badDir = createTempWorkspace({
      "array.yml": "- item1\n- item2\n",
    });
    const w1: string[] = [];
    const w2: string[] = [];
    loadWorkspaceConfig(badDir, null, {
      configPath: path.join(badDir, "array.yml"),
      strictConfig: true,
      onWarning: (m) => w1.push(m),
    });
    loadWorkspaceConfig(badDir, null, {
      configPath: path.join(badDir, "array.yml"),
      strictConfig: true,
      onWarning: (m) => w2.push(m),
    });
    expect(w1).toHaveLength(1);
    expect(w2).toHaveLength(1);
    expect(w1[0]).toContain("expected a YAML mapping");
  });
});
