import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const ASSIGNMENT_NODE_TYPES = new Set([
  "LocalVariableWriteNode",
  "InstanceVariableWriteNode",
  "ClassVariableWriteNode",
  "GlobalVariableWriteNode",
  "ConstantWriteNode",
  "ConstantPathWriteNode",
  "MultiWriteNode",
]);

const COMPARISON_OPERATORS = new Set(["==", "!=", "<=", ">=", "==="]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isUnparenthesizedAssignment(node: any): boolean {
  if (!node) return false;
  const type = node.constructor?.name;
  if (ASSIGNMENT_NODE_TYPES.has(type)) return true;
  if (
    type === "CallNode" &&
    typeof node.name === "string" &&
    node.name.endsWith("=") &&
    !COMPARISON_OPERATORS.has(node.name)
  ) {
    return true;
  }
  return false;
}

export const assignmentInConditionRule: LintRule = {
  code: "Lint/AssignmentInCondition",
  description:
    "Flags unparenthesized assignment inside conditional predicates (if/unless/while/until).",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/assignment_in_condition",
  nodeTypes: ["IfNode", "UnlessNode", "WhileNode", "UntilNode"],
  check(node, ctx) {
    const predicate = node.predicate;
    if (!isUnparenthesizedAssignment(predicate)) return;

    ctx.report({
      code: this.code,
      message:
        "Wrap assignment in condition with parentheses if intentional, or use `==` for comparison.",
      severity: this.defaultSeverity,
      startOffset: predicate.location.startOffset,
      length: predicate.location.length,
    });
  },
};
