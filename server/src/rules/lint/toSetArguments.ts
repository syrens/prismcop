import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const toSetArgumentsRule: LintRule = {
  code: "Lint/ToSetArguments",
  description:
    "Flags `.to_set(...)` calls with non-block arguments (deprecated in Ruby 4.0 and removed in Ruby 4.1).",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/to_set_arguments",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "to_set") return;
    if (node.receiver === null) return;
    const args = node.arguments_?.arguments_;
    if (!Array.isArray(args) || args.length === 0) return;

    ctx.report({
      code: this.code,
      message:
        "Avoid passing arguments to `#to_set` — deprecated in Ruby 4.0 and removed in Ruby 4.1. Instantiate the target set class directly (e.g., `klass.new(enum)` or `Set.new(enum)`) instead.",
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
