import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const VOID_LITERAL_TYPES = new Set([
  "IntegerNode",
  "FloatNode",
  "RationalNode",
  "ImaginaryNode",
  "StringNode",
  "SymbolNode",
  "TrueNode",
  "FalseNode",
  "NilNode",
  "RegularExpressionNode",
]);

const VOID_VARIABLE_TYPES = new Set([
  "LocalVariableReadNode",
  "InstanceVariableReadNode",
  "ClassVariableReadNode",
  "GlobalVariableReadNode",
  "ConstantReadNode",
  "SelfNode",
]);

const PURE_BINARY_OPERATORS = new Set([
  "==",
  "!=",
  "===",
  "<=>",
  "<",
  "<=",
  ">",
  ">=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function describeVoidExpression(stmt: any, nodeText: string): string | null {
  if (!stmt) return null;
  const type = stmt.constructor?.name;

  if (VOID_LITERAL_TYPES.has(type)) {
    return `Literal \`${nodeText}\` used in void context — remove the unused expression or assign/return it.`;
  }
  if (VOID_VARIABLE_TYPES.has(type)) {
    return `Variable \`${nodeText}\` used in void context — remove the unused read or assign/return it.`;
  }
  if (
    type === "CallNode" &&
    stmt.receiver !== null &&
    stmt.block === null &&
    PURE_BINARY_OPERATORS.has(stmt.name) &&
    (stmt.arguments_?.arguments_?.length ?? 0) === 1
  ) {
    return `Operator \`${stmt.name}\` used in void context — remove the unused expression or assign/return its result.`;
  }
  return null;
}

export const voidRule: LintRule = {
  code: "Lint/Void",
  description:
    "Flags pure literals, variable reads, and non-mutating binary expressions used in void context where their value is discarded.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/void",
  nodeTypes: ["StatementsNode"],
  check(node, ctx) {
    const body = node.body;
    if (!Array.isArray(body) || body.length < 2) return;

    // Only inspect non-final statements (final statement may be an implicit return value)
    for (let i = 0; i < body.length - 1; i++) {
      const stmt = body[i];
      if (!stmt?.location) continue;
      const text = ctx.nodeText({ location: stmt.location });
      const message = describeVoidExpression(stmt, text);
      if (!message) continue;

      ctx.report({
        code: this.code,
        message,
        severity: this.defaultSeverity,
        startOffset: stmt.location.startOffset,
        length: stmt.location.length,
      });
    }
  },
};
