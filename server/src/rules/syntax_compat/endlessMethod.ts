import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const endlessMethodRule: LintRule = {
  code: "SyntaxCompat/EndlessMethod",
  description:
    "Flags endless method definitions (`def foo = bar`) introduced in Ruby 3.0.",
  defaultSeverity: DiagnosticSeverity.Error,
  maxRubyVersion: 2.7,
  nodeTypes: ["DefNode"],
  check(node, ctx) {
    if (!node.equalLoc) return;

    ctx.report({
      code: this.code,
      message:
        "Endless method definition (`def foo = ...`) requires Ruby 3.0+ (incompatible with target Ruby version).",
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
