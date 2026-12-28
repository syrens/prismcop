import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const IO_METHODS = new Set([
  "read",
  "binread",
  "readlines",
  "foreach",
  "write",
  "binwrite",
  "popen",
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isIoConstant(receiver: any): boolean {
  if (!receiver) return false;
  const type = receiver.constructor?.name;
  if (type === "ConstantReadNode" && receiver.name === "IO") return true;
  if (
    type === "ConstantPathNode" &&
    receiver.parent === null &&
    receiver.name === "IO"
  ) {
    return true;
  }
  return false;
}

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

export const ioMethodsRule: LintRule = {
  code: "Security/IoMethods",
  description:
    "Flags `IO.popen` and dynamic or pipe-prefixed `IO.{read,binread,readlines,foreach,write,binwrite}` calls.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "security/io_methods",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    const name = node.name;
    if (typeof name !== "string" || !IO_METHODS.has(name)) return;
    if (!isIoConstant(node.receiver)) return;

    if (name === "popen") {
      const rawFirstArg = node.arguments_?.arguments_?.[0];
      if (
        rawFirstArg &&
        unwrapParentheses(rawFirstArg)?.constructor?.name === "ArrayNode"
      ) {
        return;
      }
      ctx.report({
        code: this.code,
        message:
          "Avoid `IO.popen` with shell command strings (command injection risk) — pass an explicit argument array (`IO.popen([\"cmd\", arg])`) or use `Open3`.",
        severity: this.defaultSeverity,
        startOffset: node.location.startOffset,
        length: node.location.length,
      });
      return;
    }

    const rawFirstArg = node.arguments_?.arguments_?.[0];
    if (!rawFirstArg) return;

    const firstArg = unwrapParentheses(rawFirstArg);
    if (firstArg?.constructor?.name === "StringNode") {
      const value = firstArg.unescaped?.value;
      const isPipe = typeof value === "string" && value.startsWith("|");
      if (!isPipe) return;
    }

    ctx.report({
      code: this.code,
      message: `Avoid \`IO.${name}\` with dynamic or pipe-prefixed paths (command injection / file traversal risk) — use \`File.${name}\` with a validated path instead.`,
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
