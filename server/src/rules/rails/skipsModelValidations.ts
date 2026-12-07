import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const VALIDATION_SKIPPING_METHODS = new Set([
  "update_all",
  "update_column",
  "update_columns",
  "delete_all",
  "toggle!",
  "touch",
  "increment!",
  "decrement!",
]);

export const skipsModelValidationsRule: LintRule = {
  code: "Rails/SkipsModelValidations",
  description:
    "Flags ActiveRecord methods that bypass model validations and callbacks (`update_all`, `update_column`, `delete_all`, `touch`, etc.).",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "rails/skips_model_validations",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (!VALIDATION_SKIPPING_METHODS.has(node.name)) return;
    if (!node.messageLoc) return;

    ctx.report({
      code: this.code,
      message: `\`${node.name}\` bypasses ActiveRecord validations and callbacks; ensure this is intentional.`,
      severity: this.defaultSeverity,
      startOffset: node.messageLoc.startOffset,
      length: node.messageLoc.length,
    });
  },
};
