import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const emptyEnsureRule: LintRule = {
  code: "Lint/EmptyEnsure",
  description: "Flags empty `ensure` blocks.",
  defaultSeverity: DiagnosticSeverity.Warning,
  nodeTypes: ["EnsureNode"],
  check(node, ctx) {
    const body = node.statements?.body;
    if (Array.isArray(body) && body.length > 0) return;

    const loc = node.ensureKeywordLoc ?? node.location;
    ctx.report({
      code: this.code,
      message:
        "Empty `ensure` block — remove the empty `ensure` clause or add cleanup logic.",
      severity: this.defaultSeverity,
      startOffset: loc.startOffset,
      length: loc.length,
    });
  },
};
