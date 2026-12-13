import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const UNCONDITIONAL_JUMP_NODES = new Set([
  "ReturnNode",
  "BreakNode",
  "NextNode",
]);

const RAISE_METHODS = new Set(["raise", "fail"]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isUnconditionalTerminator(stmt: any): boolean {
  if (!stmt) return false;
  const type = stmt.constructor?.name;
  if (UNCONDITIONAL_JUMP_NODES.has(type)) {
    return true;
  }
  if (type === "CallNode" && RAISE_METHODS.has(stmt.name)) {
    if (stmt.receiver === null) return true;
    const recvType = stmt.receiver?.constructor?.name;
    if (
      (recvType === "ConstantReadNode" && stmt.receiver.name === "Kernel") ||
      (recvType === "ConstantPathNode" &&
        stmt.receiver.parent === null &&
        stmt.receiver.name === "Kernel")
    ) {
      return true;
    }
  }
  return false;
}

export const unreachableCodeRule: LintRule = {
  code: "Lint/UnreachableCode",
  description:
    "Flags statements appearing after an unconditional `return`, `raise`, `break`, or `next` in the same block.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/unreachable_code",
  nodeTypes: ["StatementsNode"],
  check(node, ctx) {
    const body = node.body;
    if (!Array.isArray(body) || body.length < 2) return;

    for (let i = 0; i < body.length - 1; i++) {
      if (isUnconditionalTerminator(body[i])) {
        const unreachable = body[i + 1];
        if (unreachable?.location) {
          ctx.report({
            code: this.code,
            message:
              "Unreachable code — remove statements after unconditional control-flow exits (`return`, `raise`, `break`, or `next`).",
            severity: this.defaultSeverity,
            startOffset: unreachable.location.startOffset,
            length: unreachable.location.length,
          });
        }
        break;
      }
    }
  },
};
