import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const permitAllParametersRule: LintRule = {
  code: "Rails/PermitAllParameters",
  description:
    "Flags `.permit!` which disables Rails Strong Parameters mass-assignment protection.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "rails/permit_all_parameters",
  minRailsVersion: 4.0,
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "permit!") return;

    const loc = node.messageLoc ?? node.location;
    ctx.report({
      code: this.code,
      message:
        "Never use `params.permit!`; explicitly whitelist allowed attributes with `params.require(:model).permit(...)`.",
      severity: this.defaultSeverity,
      startOffset: loc.startOffset,
      length: loc.length,
    });
  },
};
