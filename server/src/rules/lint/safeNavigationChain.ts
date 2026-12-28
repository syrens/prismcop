import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const NIL_SAFE_METHODS = new Set([
  "nil?",
  "present?",
  "blank?",
  "presence",
  "try",
  "try!",
  "itself",
  "in?",
  "is_a?",
  "kind_of?",
  "instance_of?",
  "respond_to?",
  "object_id",
  "class",
  "hash",
  "eql?",
  "equal?",
  "frozen?",
  "to_s",
  "to_i",
  "to_f",
  "to_a",
  "to_h",
  "to_c",
  "to_r",
  "inspect",
  "==",
  "!=",
  "===",
  "=~",
  "!",
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function unwrapParentheses(node: any): any {
  let cur = node;
  while (
    cur?.constructor?.name === "ParenthesesNode" &&
    cur.body?.constructor?.name === "StatementsNode" &&
    cur.body.body?.length === 1
  ) {
    cur = cur.body.body[0];
  }
  return cur;
}

export const safeNavigationChainRule: LintRule = {
  code: "Lint/SafeNavigationChain",
  description:
    "Flags unsafe method calls (`a&.b.c`, `a&.b + c`, `a&.b[0]`) chained immediately after `&.`.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/safe_navigation_chain",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    const receiver = unwrapParentheses(node.receiver);
    if (!receiver || receiver.constructor?.name !== "CallNode") return;

    // Outer call must NOT itself be safe navigation (`&.`).
    // Binary/index operators (`+`, `[]`, etc.) have `callOperatorLoc === null`.
    const outerOp = node.callOperatorLoc
      ? ctx.nodeText({ location: node.callOperatorLoc })
      : null;
    if (outerOp !== null && outerOp !== ".") return;

    // Only flag the first non-safe-nav call immediately after `&.`, preventing duplicate cascades on `a&.b.c.d`.
    if (
      !receiver.callOperatorLoc ||
      ctx.nodeText({ location: receiver.callOperatorLoc }) !== "&."
    ) {
      return;
    }

    const name = typeof node.name === "string" ? node.name : "";
    if (!name || NIL_SAFE_METHODS.has(name)) return;

    const targetLoc = node.messageLoc ?? node.location;
    ctx.report({
      code: this.code,
      message: `Unsafe method call \`${name}\` chained after \`&.\` — when the safe-navigation receiver evaluates to \`nil\`, \`${name}\` raises \`NoMethodError\`.`,
      severity: this.defaultSeverity,
      startOffset: targetLoc.startOffset,
      length: targetLoc.length,
    });
  },
};
