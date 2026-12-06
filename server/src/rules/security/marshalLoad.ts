import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isMarshalConstant(receiver: any): boolean {
  if (!receiver) return false;
  const type = receiver.constructor?.name;
  if (type === "ConstantReadNode" && receiver.name === "Marshal") return true;
  if (
    type === "ConstantPathNode" &&
    receiver.parent === null &&
    receiver.name === "Marshal"
  ) {
    return true;
  }
  return false;
}

export const marshalLoadRule: LintRule = {
  code: "Security/MarshalLoad",
  description:
    "Flags `Marshal.load` and `Marshal.restore` which allow arbitrary code execution on untrusted data.",
  defaultSeverity: DiagnosticSeverity.Error,
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "load" && node.name !== "restore") return;
    if (!isMarshalConstant(node.receiver)) return;

    ctx.report({
      code: this.code,
      message: `Avoid \`Marshal.${node.name}\` on untrusted input; use JSON or a safe serializer instead.`,
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
