import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const floatComparisonRule: LintRule = {
  code: "Lint/FloatComparison",
  description: "Flags direct `==` or `!=` comparisons against float literals.",
  defaultSeverity: DiagnosticSeverity.Warning,
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "==" && node.name !== "!=") return;

    const receiverIsFloat = node.receiver?.constructor?.name === "FloatNode";
    const firstArg = node.arguments_?.arguments_?.[0];
    const argIsFloat = firstArg?.constructor?.name === "FloatNode";

    if (!receiverIsFloat && !argIsFloat) return;

    ctx.report({
      code: this.code,
      message: `Avoid exact \`${node.name}\` comparison with floating-point literals due to precision issues.`,
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
