import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isKernelOrNull(receiver: any): boolean {
  if (receiver === null) return true;
  const type = receiver?.constructor?.name;
  if (type === "ConstantReadNode" && receiver.name === "Kernel") return true;
  if (
    type === "ConstantPathNode" &&
    receiver.parent === null &&
    receiver.name === "Kernel"
  ) {
    return true;
  }
  return false;
}

export const evalRule: LintRule = {
  code: "Security/Eval",
  description: "Flags `eval(...)` calls which can execute arbitrary Ruby code.",
  defaultSeverity: DiagnosticSeverity.Error,
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "eval") return;
    if (!isKernelOrNull(node.receiver)) return;

    ctx.report({
      code: this.code,
      message:
        "Avoid using `eval` as it poses a severe arbitrary code execution risk.",
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
