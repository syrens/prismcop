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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isBareRaiseCall(node: any): boolean {
  return (
    node?.constructor?.name === "CallNode" &&
    node.receiver === null &&
    node.name === "raise" &&
    !node.arguments_ &&
    !node.block
  );
}

/**
 * Returns true only when every control-flow path through `node` is guaranteed
 * to execute a bare `raise` in the current rescue scope (rejecting partial
 * `raise if ...` branches, `BlockNode`s like `proc { raise }`, `LambdaNode`s,
 * nested `def`s, and inner `begin ... rescue` blocks that may swallow `raise`).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mustReraise(node: any): boolean {
  if (!node) return false;
  if (isBareRaiseCall(node)) return true;

  const type = node.constructor?.name;
  switch (type) {
    case "StatementsNode":
      return Array.isArray(node.body) && node.body.some(mustReraise);

    case "ParenthesesNode":
      return mustReraise(node.body);

    case "BeginNode":
      if (node.rescueClause) {
        return mustReraise(node.ensureClause?.statements);
      }
      return (
        mustReraise(node.statements) ||
        mustReraise(node.ensureClause?.statements)
      );

    case "IfNode":
      return (
        Boolean(node.subsequent) &&
        mustReraise(node.statements) &&
        mustReraise(node.subsequent)
      );

    case "UnlessNode":
      return (
        Boolean(node.elseClause) &&
        mustReraise(node.statements) &&
        mustReraise(node.elseClause.statements)
      );

    case "ElseNode":
      return mustReraise(node.statements);

    case "CaseNode":
    case "CaseMatchNode":
      return (
        Boolean(node.elseClause) &&
        Array.isArray(node.conditions) &&
        node.conditions.length > 0 &&
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        node.conditions.every((branch: any) =>
          mustReraise(branch?.statements)
        ) &&
        mustReraise(node.elseClause.statements)
      );

    default:
      return false;
  }
}

export const rescueExceptionRule: LintRule = {
  code: "Lint/RescueException",
  docSlug: "lint/rescue_exception",
  description:
    "Flags `rescue Exception` (unless unconditionally re-raised with bare `raise`), which catches fatal signals/errors, with unsafe quick-fix to `StandardError`.",
  defaultSeverity: DiagnosticSeverity.Warning,
  nodeTypes: ["RescueNode"],
  check(node, ctx) {
    const exceptions = node.exceptions;
    if (!Array.isArray(exceptions) || exceptions.length === 0) return;

    if (mustReraise(node.statements)) {
      return;
    }

    for (const exc of exceptions) {
      if (!isRawExceptionConstant(exc)) continue;

      const replacement =
        exc.constructor?.name === "ConstantPathNode" && exc.parent === null
          ? "::StandardError"
          : "StandardError";

      ctx.report({
        code: this.code,
        message:
          "Avoid rescuing `Exception` directly — it traps `SystemExit`, `SignalException`, and `Interrupt`, preventing graceful shutdowns. Rescue `StandardError` (or use bare `rescue`) instead.",
        severity: this.defaultSeverity,
        startOffset: exc.location.startOffset,
        length: exc.location.length,
        fix: {
          startOffset: exc.location.startOffset,
          endOffset: exc.location.startOffset + exc.location.length,
          newText: replacement,
          safe: false,
        },
      });
    }
  },
};
