import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const EXCLUDED_EQUAL_METHODS = new Set([
  "[]=",
  "==",
  "!=",
  "===",
  "<=",
  ">=",
]);

export const returnInVoidContextRule: LintRule = {
  code: "Lint/ReturnInVoidContext",
  description:
    "Flags `return <expr>` inside `initialize` and setter (`def foo=`) methods where Ruby discards the return value.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/return_in_void_context",
  nodeTypes: ["ReturnNode"],
  check(node, ctx) {
    // Bare `return` is valid early exit inside void-context methods
    if (node.arguments_ === null) return;

    for (let i = ctx.ancestors.length - 1; i >= 0; i--) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const anc = ctx.ancestors[i] as any;
      const type = anc?.constructor?.name;

      // Stop at lambda / class / module / singleton-class boundaries
      if (
        type === "LambdaNode" ||
        type === "ClassNode" ||
        type === "ModuleNode" ||
        type === "SingletonClassNode"
      ) {
        return;
      }

      // Stop at `lambda { ... }`, `Kernel.lambda { ... }`, or `::Kernel.lambda { ... }`
      if (type === "BlockNode" && i > 0) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const parent = ctx.ancestors[i - 1] as any;
        if (
          parent?.constructor?.name === "CallNode" &&
          parent.block === anc &&
          parent.name === "lambda" &&
          (parent.receiver === null ||
            (parent.receiver.constructor?.name === "ConstantReadNode" &&
              parent.receiver.name === "Kernel") ||
            (parent.receiver.constructor?.name === "ConstantPathNode" &&
              parent.receiver.parent === null &&
              parent.receiver.name === "Kernel"))
        ) {
          return;
        }
      }

      if (type === "DefNode") {
        const defName = typeof anc.name === "string" ? anc.name : "";
        const isInit = defName === "initialize" && !anc.receiver;
        const isSetter =
          defName.endsWith("=") && !EXCLUDED_EQUAL_METHODS.has(defName);
        if (isInit || isSetter) {
          ctx.report({
            code: this.code,
            message: `Value returned from void-context method \`${defName}\` is ignored by Ruby — use a bare \`return\` for early exit.`,
            severity: this.defaultSeverity,
            startOffset: node.location.startOffset,
            length: node.location.length,
          });
        }
        return;
      }
    }
  },
};
