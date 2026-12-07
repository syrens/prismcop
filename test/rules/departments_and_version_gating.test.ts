import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../cli/src/index.js";
import { loadWorkspaceConfig } from "../../server/src/config.js";
import { LintEngine } from "../../server/src/engine.js";
import {
  ALL_RULES,
  BUNDLER_RULES,
  GEMSPEC_RULES,
  METRICS_RULES,
  NAMING_RULES,
} from "../../server/src/rules/index.js";
import { unreachableCodeRule } from "../../server/src/rules/lint/unreachableCode.js";
import { voidRule } from "../../server/src/rules/lint/void.js";
import { enumHashRule } from "../../server/src/rules/rails/enumHash.js";
import { permitAllParametersRule } from "../../server/src/rules/rails/permitAllParameters.js";
import { guardClauseRule } from "../../server/src/rules/style/guardClause.js";
import { lintSnippet } from "../helpers.js";

const tempDirs: string[] = [];

function createTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "prismcop-vgate-"));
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

describe("Ruby & Rails version gating + unknown .rubocop.yml cop tolerance", () => {
  it("gates rules accurately between Ruby 2.1.5 and Ruby 3.2.0", async () => {
    const dir21 = createTempProject({
      ".ruby-version": "2.1.5\n",
      "app/models/u.rb": "user&.name\nYAML.load(raw)\n",
    });
    const cfg21 = loadWorkspaceConfig(dir21, null);
    expect(cfg21.targetRubyVersion).toBe(2.1);

    const engine = new LintEngine(ALL_RULES);
    const res21 = await engine.lint(
      "user&.name\nYAML.load(raw)\n",
      path.join(dir21, "app/models/u.rb"),
      cfg21,
      dir21
    );
    const codes21 = res21.offenses.map((o) => o.code);
    expect(codes21).toContain("SyntaxCompat/SafeNavigation");
    expect(codes21).toContain("Security/YAMLLoad");
    expect(codes21).not.toContain("Style/FrozenStringLiteralComment");

    const dir32 = createTempProject({
      ".ruby-version": "3.2.0\n",
      "app/models/u.rb": "user&.name\nYAML.load(raw)\n",
    });
    const cfg32 = loadWorkspaceConfig(dir32, null);
    expect(cfg32.targetRubyVersion).toBe(3.2);

    const res32 = await engine.lint(
      "user&.name\nYAML.load(raw)\n",
      path.join(dir32, "app/models/u.rb"),
      cfg32,
      dir32
    );
    const codes32 = res32.offenses.map((o) => o.code);
    expect(codes32).not.toContain("SyntaxCompat/SafeNavigation");
    expect(codes32).not.toContain("Security/YAMLLoad");
    expect(codes32).toContain("Style/FrozenStringLiteralComment");
  });

  it("auto-detects TargetRailsVersion (3.2 vs 5.2 vs 8.0) and gates Rails cops unless forced via --only", async () => {
    const modelCode = [
      "# frozen_string_literal: true",
      "",
      "class Order < ApplicationRecord",
      "  enum status: [:draft, :published]",
      "  def allow",
      "    params.permit!",
      "  end",
      "end",
      "",
    ].join("\n");

    const rails32Dir = createTempProject({
      "Gemfile.lock": "GEM\n  specs:\n    rails (3.2.22.5)\n",
      "app/models/order.rb": modelCode,
    });
    const cfg32 = loadWorkspaceConfig(rails32Dir, null);
    expect(cfg32.targetRailsVersion).toBe(3.2);

    const engine = new LintEngine([enumHashRule, permitAllParametersRule]);
    const res32 = await engine.lint(
      modelCode,
      path.join(rails32Dir, "app/models/order.rb"),
      cfg32,
      rails32Dir
    );
    // Both Rails/EnumHash (>= 4.1) and Rails/PermitAllParameters (>= 4.0) skipped on Rails 3.2
    expect(res32.offenses).toHaveLength(0);

    // Explicit `--only Rails/EnumHash` forces execution even on Rails 3.2
    let forcedOut = "";
    const forcedCode = await runCli(
      ["--no-cache", "--only", "Rails/EnumHash", "-f", "json", "."],
      {
        cwd: rails32Dir,
        stdout: (s) => {
          forcedOut += s;
        },
        stderr: () => {},
      }
    );
    expect(forcedCode).toBe(1);
    expect(JSON.parse(forcedOut).files[0].offenses.map((o: { cop_name: string }) => o.cop_name)).toEqual([
      "Rails/EnumHash",
    ]);

    // Rails 5.2 via Gemfile
    const rails52Dir = createTempProject({
      Gemfile: 'gem "rails", "~> 5.2.8"\n',
      "app/models/order.rb": modelCode,
    });
    const cfg52 = loadWorkspaceConfig(rails52Dir, null);
    expect(cfg52.targetRailsVersion).toBe(5.2);
    const res52 = await engine.lint(
      modelCode,
      path.join(rails52Dir, "app/models/order.rb"),
      cfg52,
      rails52Dir
    );
    expect(res52.offenses.map((o) => o.code)).toEqual([
      "Rails/EnumHash",
      "Rails/PermitAllParameters",
    ]);

    // Rails 8.0 via .rubocop.yml with Rails 7+/8 positional enum syntax
    const rails80Code = [
      "# frozen_string_literal: true",
      "",
      "class Order < ApplicationRecord",
      "  enum :status, %i[draft published]",
      "end",
      "",
    ].join("\n");
    const rails80Dir = createTempProject({
      ".rubocop.yml": "AllCops:\n  TargetRailsVersion: 8.0\n",
      "app/models/order.rb": rails80Code,
    });
    const cfg80 = loadWorkspaceConfig(rails80Dir, null);
    expect(cfg80.targetRailsVersion).toBe(8.0);
    const res80 = await engine.lint(
      rails80Code,
      path.join(rails80Dir, "app/models/order.rb"),
      cfg80,
      rails80Dir
    );
    expect(res80.offenses.map((o) => o.code)).toEqual(["Rails/EnumHash"]);
  });

  it("ignores unknown third-party RuboCop cop keys (RSpec/*, FactoryBot/*) without warnings or errors", async () => {
    const warnings: string[] = [];
    const dir = createTempProject({
      ".rubocop.yml": [
        "require:",
        "  - rubocop-rails",
        "  - rubocop-rspec",
        "plugins:",
        "  - rubocop-factory_bot",
        "AllCops:",
        "  TargetRubyVersion: 3.3",
        "  TargetRailsVersion: 7.1",
        "RSpec/ExampleLength:",
        "  Max: 20",
        "RSpec/MultipleExpectations:",
        "  Enabled: false",
        "FactoryBot/SyntaxMethods:",
        "  Enabled: true",
        "CustomOrg/UnknownCop:",
        "  CustomOption: 42",
        "",
      ].join("\n"),
      "app/models/clean.rb": [
        "# frozen_string_literal: true",
        "",
        "class Clean < ApplicationRecord",
        "  def ok?",
        "    true",
        "  end",
        "end",
        "",
      ].join("\n"),
    });

    const cfg = loadWorkspaceConfig(dir, null, {
      strictConfig: true,
      onWarning: (msg) => warnings.push(msg),
    });
    expect(warnings).toEqual([]);
    expect(cfg.targetRubyVersion).toBe(3.3);
    expect(cfg.targetRailsVersion).toBe(7.1);

    let stderr = "";
    const exitCode = await runCli(["--no-cache", "-f", "json", "."], {
      cwd: dir,
      stdout: () => {},
      stderr: (s) => {
        stderr += s;
      },
    });
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
  });
});

describe("Naming/*, Bundler/*, Gemspec/*, Metrics/* & additional Lint/Style/Rails cops", () => {
  it("Naming/* enforces snake_case methods, CamelCase classes/modules, SCREAMING_SNAKE_CASE constants, and predicate naming", async () => {
    const code = [
      "module Api_V1",
      "  class User_Service",
      "    MaxRetries = 3",
      "    MAX_RETRIES = 3",
      "    MyAlias = OtherClass",
      "    CustomErr = Class.new(StandardError)",
      "    def getUser; end",
      "    def ==(other); other; end",
      "    def [](idx); idx; end",
      "    def []=(idx, val); [idx, val]; end",
      "    def <<(item); item; end",
      "    def <=>(other); other; end",
      "    def is_admin?; true; end",
      "    def has_access?; true; end",
      "    def have_items?; true; end",
      "    def admin?; true; end",
      "  end",
      "end",
      "",
    ].join("\n");

    const res = await lintSnippet(code, { rules: NAMING_RULES });
    expect(res.offenses.map((o) => `${o.code}:${o.message}`)).toEqual([
      "Naming/ClassAndModuleCamelCase:Use CamelCase for module names instead of `Api_V1`.",
      "Naming/ClassAndModuleCamelCase:Use CamelCase for class names instead of `User_Service`.",
      "Naming/ConstantName:Use SCREAMING_SNAKE_CASE for constants instead of `MaxRetries`.",
      "Naming/MethodName:Use snake_case for method names instead of `getUser`.",
      "Naming/PredicatePrefix:Rename `is_admin?` to `admin?` (avoid `is_` prefix on predicate methods).",
      "Naming/PredicatePrefix:Rename `has_access?` to `access?` (avoid `has_` prefix on predicate methods).",
      "Naming/PredicatePrefix:Rename `have_items?` to `items?` (avoid `have_` prefix on predicate methods).",
    ]);
  });

  it("Bundler/DuplicatedGem flags duplicate gems in Gemfile while skipping conditional branches", async () => {
    const gemfile = [
      'source "https://rubygems.org"',
      'gem "rails", "~> 7.1"',
      'gem "pg"',
      "group :development do",
      '  gem "rails"',
      "end",
      "if RUBY_PLATFORM.include?('darwin')",
      '  gem "pg"',
      "end",
      "",
    ].join("\n");

    const res = await lintSnippet(gemfile, {
      filePath: "Gemfile",
      rules: BUNDLER_RULES,
    });
    expect(res.offenses).toHaveLength(1);
    expect(res.offenses[0]?.code).toBe("Bundler/DuplicatedGem");
    expect(res.offenses[0]?.message).toContain("`rails`");
  });

  it("Gemspec/RequiredRubyVersion flags .gemspec files missing required_ruby_version", async () => {
    const missingSpec = [
      "Gem::Specification.new do |spec|",
      '  spec.name = "demo"',
      "end",
      "",
    ].join("\n");
    const validSpec = [
      "Gem::Specification.new do |spec|",
      '  spec.name = "demo"',
      '  spec.required_ruby_version = ">= 3.0"',
      "end",
      "",
    ].join("\n");

    const badRes = await lintSnippet(missingSpec, {
      filePath: "demo.gemspec",
      rules: GEMSPEC_RULES,
    });
    expect(badRes.offenses.map((o) => o.code)).toEqual([
      "Gemspec/RequiredRubyVersion",
    ]);

    const okRes = await lintSnippet(validSpec, {
      filePath: "demo.gemspec",
      rules: GEMSPEC_RULES,
    });
    expect(okRes.offenses).toHaveLength(0);
  });

  it("Lint/UnreachableCode flags statements after unconditional return/raise/break/next", async () => {
    const code = [
      "def a(ok)",
      "  return 1 if ok",
      "  return 2",
      "  puts 'dead'",
      "end",
      "def b",
      "  raise 'boom'",
      "  cleanup",
      "end",
      "items.each do |i|",
      "  next if i.nil?",
      "  break",
      "  puts i",
      "end",
      "",
    ].join("\n");

    const res = await lintSnippet(code, { rules: [unreachableCodeRule] });
    expect(res.offenses).toHaveLength(3);
    expect(res.offenses.every((o) => o.code === "Lint/UnreachableCode")).toBe(
      true
    );
  });

  it("Lint/Void flags pure literals, variable reads, and non-mutating binary expressions in void context", async () => {
    const code = [
      "def f(a, b, arr)",
      "  42",
      "  a",
      "  a == b",
      "  a + 1",
      "  arr << a",
      "  a + b",
      "end",
      "",
    ].join("\n");

    const res = await lintSnippet(code, { rules: [voidRule] });
    expect(res.offenses).toHaveLength(4);
    expect(res.offenses.map((o) => o.code)).toEqual([
      "Lint/Void",
      "Lint/Void",
      "Lint/Void",
      "Lint/Void",
    ]);
  });

  it("Style/GuardClause flags single-conditional method bodies without else", async () => {
    const code = [
      "def bad_if(user)",
      "  if user.active?",
      "    notify(user)",
      "  end",
      "end",
      "def bad_unless(user)",
      "  unless user.banned?",
      "    notify(user)",
      "  end",
      "end",
      "def ok_else(user)",
      "  if user.active?",
      "    notify(user)",
      "  else",
      "    skip(user)",
      "  end",
      "end",
      "def ok_guard(user)",
      "  return unless user.active?",
      "  notify(user)",
      "end",
      "",
    ].join("\n");

    const res = await lintSnippet(code, { rules: [guardClauseRule] });
    expect(res.offenses).toHaveLength(2);
    expect(res.offenses[0]?.message).toContain("return unless");
    expect(res.offenses[1]?.message).toContain("return if");
  });

  it("Metrics/CyclomaticComplexity counts decision points and respects configured Max", async () => {
    const code = [
      "def complex(a, b, c)",
      "  if a && b || c",
      "    1",
      "  elsif a",
      "    2",
      "  end",
      "  unless b",
      "    3",
      "  end",
      "  while c",
      "    4",
      "  end",
      "  case a",
      "  when 1 then 10",
      "  when 2 then 20",
      "  end",
      "  a ? 1 : 2",
      "  begin",
      "    risky",
      "  rescue StandardError",
      "    nil",
      "  end",
      "end",
      "def simple(x)",
      "  x ? 1 : 2",
      "end",
      "",
    ].join("\n");

    // 1 + (if, &&, ||, elsif, unless, while, when, when, ternary, rescue) = 11 > default Max 10
    const defaultRes = await lintSnippet(code, { rules: METRICS_RULES });
    expect(defaultRes.offenses).toHaveLength(1);
    expect(defaultRes.offenses[0]?.message).toContain("`complex`");
    expect(defaultRes.offenses[0]?.message).toContain("[11/10]");

    // Custom Max: 1 flags `simple` (complexity 2 > 1) as well
    const strictRes = await lintSnippet(code, {
      rules: METRICS_RULES,
      config: {
        copOptions: new Map([["Metrics/CyclomaticComplexity", { Max: 1 }]]),
      },
    });
    expect(strictRes.offenses).toHaveLength(2);
  });

  it("covers all 11 departments and backs every docSlug with an existing docs/cops guide", () => {
    const departments = new Set(ALL_RULES.map((r) => r.code.split("/")[0]));
    for (const dept of [
      "Lint",
      "Security",
      "Rails",
      "Performance",
      "Style",
      "Layout",
      "Metrics",
      "Naming",
      "Bundler",
      "Gemspec",
      "SyntaxCompat",
    ]) {
      expect(departments.has(dept), `Missing department ${dept}`).toBe(true);
    }

    const docsRoot = path.resolve(process.cwd(), "docs/cops");
    const documented = ALL_RULES.filter((r) => Boolean(r.docSlug));
    expect(documented.length).toBeGreaterThanOrEqual(36);
    for (const rule of documented) {
      expect(
        existsSync(path.join(docsRoot, `${rule.docSlug}.md`)),
        `Missing docs/cops/${rule.docSlug}.md`
      ).toBe(true);
    }
  });
});
