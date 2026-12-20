import { DiagnosticSeverity } from "vscode-languageserver/node";
import { isRailsContext } from "../../config.js";
import type { LintRule } from "../../types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function unwrapParentheses(node: any): any {
  let cur = node;
  while (
    cur?.constructor?.name === "ParenthesesNode" &&
    cur.body?.constructor?.name === "StatementsNode" &&
    Array.isArray(cur.body.body) &&
    cur.body.body.length === 1
  ) {
    cur = cur.body.body[0];
  }
  return cur;
}

export const findByOrAssignmentMemoizationRule: LintRule = {
  code: "Rails/FindByOrAssignmentMemoization",
  description:
    "Flags `@ivar ||= ...find_by(...)` memoization because `nil` results are not cached and re-query the database on every call.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "rails/find_by_or_assignment_memoization",
  minRailsVersion: { major: 4, minor: 0 },
  nodeTypes: ["InstanceVariableOrWriteNode"],
  check(node, ctx) {
    if (!isRailsContext(ctx)) return;

    const value = unwrapParentheses(node.value);
    if (value?.constructor?.name !== "CallNode") return;
    // Only flag ActiveRecord-style `find_by(...)` (which returns `nil` when missing),
    // skipping `find_by!` (raises) and custom zero-arg/block-form helpers (`items.find_by { ... }`).
    if (value.name !== "find_by") return;
    if (value.block !== null) return;
    const args = value.arguments_?.arguments_;
    if (!Array.isArray(args) || args.length === 0) return;

    const ivarName = typeof node.name === "string" ? node.name : "@ivar";
    ctx.report({
      code: this.code,
      message: `Avoid \`${ivarName} ||= ...find_by(...)\` — \`nil\` results are not memoized and re-query on every call; check \`defined?(${ivarName})\` instead.`,
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
