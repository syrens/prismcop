import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const squigglyHeredocRule: LintRule = {
  code: "SyntaxCompat/SquigglyHeredoc",
  description:
    "Flags squiggly heredocs (<<~) which are unsupported prior to Ruby 2.3.",
  defaultSeverity: DiagnosticSeverity.Error,
  maxRubyVersion: { major: 2, minor: 2 },
  nodeTypes: [
    "StringNode",
    "InterpolatedStringNode",
    "XStringNode",
    "InterpolatedXStringNode",
  ],
  check(node, ctx) {
    if (!node.openingLoc) return;
    const opening = ctx.nodeText({ location: node.openingLoc });
    if (!opening.startsWith("<<~")) return;

    ctx.report({
      code: this.code,
      message:
        "Squiggly heredoc `<<~` requires Ruby 2.3+ (incompatible with target Ruby version).",
      severity: this.defaultSeverity,
      startOffset: node.openingLoc.startOffset,
      length: node.openingLoc.length,
    });
  },
};
