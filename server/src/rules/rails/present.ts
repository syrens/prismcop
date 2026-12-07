import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const railsPresentRule: LintRule = {
  code: "Rails/Present",
  description: "Flags `!x.blank?` in favor of `x.present?` with a safe auto-fix.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "rails/present",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    // Unary `!expr` or `not expr` (no explicit dot call operator)
    if (node.name !== "!" || node.callOperatorLoc !== null) return;
    if (node.arguments_ !== null || node.block !== null) return;

    const inner = node.receiver;
    if (inner?.constructor?.name !== "CallNode") return;
    if (inner.name !== "blank?") return;
    if (inner.arguments_ !== null || inner.block !== null) return;

    // Never rewrite `!x&.blank?` to `x&.present?` (nil&.present? is nil, not true!)
    if (
      inner.callOperatorLoc &&
      ctx.nodeText({ location: inner.callOperatorLoc }) !== "."
    ) {
      return;
    }

    const replacement = inner.receiver
      ? `${ctx.nodeText({ location: inner.receiver.location })}.present?`
      : "present?";

    ctx.report({
      code: this.code,
      message: `Use \`${replacement}\` instead of \`${ctx.nodeText(node)}\`.`,
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
      fix: {
        startOffset: node.location.startOffset,
        endOffset: node.location.startOffset + node.location.length,
        newText: replacement,
        safe: true,
      },
    });
  },
};
