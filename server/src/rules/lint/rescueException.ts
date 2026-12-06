import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isRawExceptionConstant(node: any): boolean {
  if (!node) return false;
  const type = node.constructor?.name;
  if (type === "ConstantReadNode" && node.name === "Exception") {
    return true;
  }
  if (
    type === "ConstantPathNode" &&
    node.parent === null &&
    node.name === "Exception"
  ) {
    return true;
  }
  return false;
}

export const rescueExceptionRule: LintRule = {
  code: "Lint/RescueException",
  description:
    "Flags `rescue Exception` which catches fatal signals/errors, with quick-fix to `StandardError`.",
  defaultSeverity: DiagnosticSeverity.Warning,
  nodeTypes: ["RescueNode"],
  check(node, ctx) {
    const exceptions = node.exceptions;
    if (!Array.isArray(exceptions)) return;

    for (const exc of exceptions) {
      if (!isRawExceptionConstant(exc)) continue;

      ctx.report({
        code: this.code,
        message:
          "Avoid rescuing `Exception` directly; rescue `StandardError` or a more specific exception class.",
        severity: this.defaultSeverity,
        startOffset: exc.location.startOffset,
        length: exc.location.length,
        fix: {
          startOffset: exc.location.startOffset,
          endOffset: exc.location.startOffset + exc.location.length,
          newText: "StandardError",
          safe: false,
        },
      });
    }
  },
};
