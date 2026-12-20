import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const safeNavigationRule: LintRule = {
  code: "SyntaxCompat/SafeNavigation",
  description:
    "Flags the safe navigation operator (&.) which causes a SyntaxError on Ruby <= 2.2.",
  defaultSeverity: DiagnosticSeverity.Error,
  maxRubyVersion: { major: 2, minor: 2 },
  nodeTypes: [
    "CallNode",
    "CallOperatorWriteNode",
    "CallOrWriteNode",
    "CallAndWriteNode",
  ],
  check(node, ctx) {
    if (!node.callOperatorLoc) return;
    const op = ctx.nodeText({ location: node.callOperatorLoc });
    if (op !== "&.") return;

    ctx.report({
      code: this.code,
      message:
        "Safe navigation operator `&.` requires Ruby 2.3+ (incompatible with target Ruby version).",
      severity: this.defaultSeverity,
      startOffset: node.callOperatorLoc.startOffset,
      length: node.callOperatorLoc.length,
    });
  },
};
