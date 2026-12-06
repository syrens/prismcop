import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const patternMatchingRule: LintRule = {
  code: "SyntaxCompat/PatternMatching",
  description:
    "Flags Ruby 2.7+ pattern matching (`case ... in`, `in`) and Ruby 3.0+ rightward pattern matching (`=>`).",
  defaultSeverity: DiagnosticSeverity.Error,
  maxRubyVersion: 2.7,
  nodeTypes: ["InNode", "MatchRequiredNode", "MatchPredicateNode"],
  check(node, ctx) {
    const type = node.constructor?.name;

    if (type === "MatchRequiredNode") {
      const loc = node.operatorLoc ?? node.location;
      ctx.report({
        code: this.code,
        message:
          "Rightward pattern matching (`=>`) requires Ruby 3.0+ (incompatible with target Ruby version).",
        severity: this.defaultSeverity,
        startOffset: loc.startOffset,
        length: loc.length,
      });
      return;
    }

    // `case ... in` (InNode) and `expr in pattern` (MatchPredicateNode) were introduced in Ruby 2.7
    if (ctx.targetRubyVersion > 2.6) return;

    const loc =
      node.inKeywordLoc ?? node.keywordLoc ?? node.operatorLoc ?? node.location;
    ctx.report({
      code: this.code,
      message:
        "Pattern matching (`case ... in`) requires Ruby 2.7+ (incompatible with target Ruby version).",
      severity: this.defaultSeverity,
      startOffset: loc.startOffset,
      length: loc.length,
    });
  },
};
