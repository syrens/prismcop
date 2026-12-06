import { describe, expect, it } from "vitest";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import { LintEngine } from "../server/src/engine.js";
import { ALL_RULES } from "../server/src/rules/index.js";
import type { LintRule, WorkspaceConfig } from "../server/src/types.js";
import { lintSnippet } from "./helpers.js";

const mockSafeNavRule: LintRule = {
  code: "SyntaxCompat/SafeNavigation",
  description: "Flags &. on Ruby <= 2.2",
  defaultSeverity: DiagnosticSeverity.Error,
  maxRubyVersion: 2.2,
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (
      node.callOperatorLoc &&
      ctx.nodeText({ location: node.callOperatorLoc }) === "&."
    ) {
      ctx.report({
        code: this.code,
        message: "Safe navigation operator &. requires Ruby 2.3+",
        severity: this.defaultSeverity,
        startOffset: node.location.startOffset,
        length: node.location.length,
      });
    }
  },
};

const mockPutsRule: LintRule = {
  code: "Rails/Output",
  description: "Flags puts calls",
  defaultSeverity: DiagnosticSeverity.Warning,
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name === "puts") {
      ctx.report({
        code: this.code,
        message: `Avoid ${ctx.nodeText(node)}`,
        severity: this.defaultSeverity,
        startOffset: node.location.startOffset,
        length: node.location.length,
      });
    }
  },
};

describe("LintEngine (iterative stack visitor & fault isolation)", () => {
  it("gates rules by minRubyVersion and maxRubyVersion", async () => {
    const code = "user&.name";

    const res21 = await lintSnippet(code, {
      rubyVersion: 2.1,
      rules: [mockSafeNavRule],
    });
    expect(res21.offenses).toHaveLength(1);
    expect(res21.offenses[0]?.code).toBe("SyntaxCompat/SafeNavigation");

    const res26 = await lintSnippet(code, {
      rubyVersion: 2.6,
      rules: [mockSafeNavRule],
    });
    expect(res26.offenses).toHaveLength(0);
  });

  it("respects inline # rubocop:disable directives and nodeText with multi-byte UTF-8", async () => {
    const code = [
      'puts "🚀 café" # rubocop:disable Rails/Output',
      'puts "日本語"',
    ].join("\n");

    const res = await lintSnippet(code, {
      rubyVersion: 3.2,
      rules: [mockPutsRule],
    });

    expect(res.offenses).toHaveLength(1);
    expect(res.offenses[0]?.message).toBe('Avoid puts "日本語"');
  });

  it("respects department-level disabledRules, enabledRules, per-cop Exclude, and severityOverrides (H6)", async () => {
    const code = 'puts "hello"';

    const deptDisabled = await lintSnippet(code, {
      rules: [mockPutsRule],
      config: { disabledRules: new Set(["Rails"]) },
    });
    expect(deptDisabled.offenses).toHaveLength(0);

    const explicitlyReEnabled = await lintSnippet(code, {
      rules: [mockPutsRule],
      config: {
        disabledRules: new Set(["Rails"]),
        enabledRules: new Set(["Rails/Output"]),
      },
    });
    expect(explicitlyReEnabled.offenses).toHaveLength(1);

    const copExcluded = await lintSnippet(code, {
      filePath: "app/models/legacy.rb",
      rules: [mockPutsRule],
      config: {
        copExcludePatterns: new Map([["Rails/Output", ["app/models/legacy.rb"]]]),
      },
    });
    expect(copExcluded.offenses).toHaveLength(0);

    const overridden = await lintSnippet(code, {
      rules: [mockPutsRule],
      config: {
        severityOverrides: new Map([["Rails", DiagnosticSeverity.Error]]),
      },
    });
    expect(overridden.offenses).toHaveLength(1);
    expect(overridden.offenses[0]?.severity).toBe(DiagnosticSeverity.Error);
  });

  it("isolates throwing rules with try/catch without losing healthy rule diagnostics (M3)", async () => {
    const throwingRule: LintRule = {
      code: "Custom/Broken",
      description: "Throws on every CallNode",
      defaultSeverity: DiagnosticSeverity.Warning,
      nodeTypes: ["CallNode"],
      check() {
        throw new Error("boom inside rule");
      },
    };

    const errors: string[] = [];
    const engine = new LintEngine([throwingRule, mockPutsRule], {
      onRuleError: (code, err) => {
        errors.push(`${code}:${(err as Error).message}`);
      },
    });

    const config: WorkspaceConfig = {
      targetRubyVersion: 3.3,
      excludePatterns: [],
      disabledRules: new Set(),
      severityOverrides: new Map(),
    };

    const { offenses } = await engine.lint(
      'puts "first"\nputs "second"',
      "app/models/user.rb",
      config
    );
    expect(offenses.map((o) => o.code)).toEqual([
      "Rails/Output",
      "Rails/Output",
    ]);
    // Reported once per rule rather than spamming per AST node
    expect(errors).toEqual(["Custom/Broken:boom inside rule"]);
  });

  it("handles deeply nested ASTs (10,000+ binary terms) without call stack overflow (M3)", async () => {
    const deepExpr =
      "# frozen_string_literal: true\nx = " +
      Array.from({ length: 10000 }, () => "a").join(" + ") +
      "\nbyebug\n";
    const res = await lintSnippet(deepExpr, { rules: ALL_RULES });
    expect(res.offenses.map((o) => o.code)).toEqual(["Lint/Debugger"]);
  });

  it("maps Prism parseResult.errors to Lint/Syntax Error offenses without crashing the rule runner", async () => {
    const unclosed = "def new\n  samples\n  binding.pry\n";
    const res = await lintSnippet(unclosed, { rules: ALL_RULES });

    const syntaxOffenses = res.offenses.filter(
      (o) => o.code === "Lint/Syntax"
    );
    expect(syntaxOffenses.length).toBeGreaterThan(0);
    expect(syntaxOffenses[0]?.severity).toBe(DiagnosticSeverity.Error);
    expect(syntaxOffenses[0]?.message.length).toBeGreaterThan(0);

    // Fault-tolerant AST rules continue running alongside Lint/Syntax
    expect(res.offenses.some((o) => o.code === "Lint/Debugger")).toBe(true);
  });
});
