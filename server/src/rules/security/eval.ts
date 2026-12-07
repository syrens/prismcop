import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const STRING_EVAL_METHODS = new Set([
  "instance_eval",
  "class_eval",
  "module_eval",
]);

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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isBindingReceiver(receiver: any): boolean {
  if (!receiver) return false;
  const type = receiver.constructor?.name;
  if (type === "LocalVariableReadNode" && receiver.name === "binding") {
    return true;
  }
  if (
    type === "CallNode" &&
    receiver.receiver === null &&
    receiver.arguments_ === null &&
    receiver.block === null &&
    receiver.name === "binding"
  ) {
    return true;
  }
  return false;
}

export const evalRule: LintRule = {
  code: "Security/Eval",
  description:
    "Flags `eval(...)`, `binding.eval(...)`, `instance_eval`, and `class_eval` with string/dynamic arguments which can execute arbitrary Ruby code.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "security/eval",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    const argCount = node.arguments_?.arguments_?.length ?? 0;

    if (node.name === "eval") {
      const isKernel = isKernelOrNull(node.receiver);
      const isBinding = isBindingReceiver(node.receiver) && argCount >= 1;
      if (!isKernel && !isBinding) return;

      ctx.report({
        code: this.code,
        message:
          "Avoid string `eval`; refactor using blocks, `public_send`, or explicit method dispatch.",
        severity: this.defaultSeverity,
        startOffset: node.location.startOffset,
        length: node.location.length,
      });
      return;
    }

    if (STRING_EVAL_METHODS.has(node.name)) {
      // Block forms like `Klass.class_eval { ... }` or `obj.instance_eval(&blk)` are safe
      if (node.block !== null) return;
      if (argCount === 0) return;

      ctx.report({
        code: this.code,
        message:
          "Avoid string `eval`; refactor using blocks, `public_send`, or explicit method dispatch.",
        severity: this.defaultSeverity,
        startOffset: node.location.startOffset,
        length: node.location.length,
      });
    }
  },
};
