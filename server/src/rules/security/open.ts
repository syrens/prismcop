import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isKernelOrUriOrNull(receiver: any): boolean {
  if (receiver === null) return true;
  const type = receiver?.constructor?.name;
  if (
    type === "ConstantReadNode" &&
    (receiver.name === "Kernel" || receiver.name === "URI")
  ) {
    return true;
  }
  if (
    type === "ConstantPathNode" &&
    receiver.parent === null &&
    (receiver.name === "Kernel" || receiver.name === "URI")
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

export const securityOpenRule: LintRule = {
  code: "Security/Open",
  description:
    "Flags `Kernel#open` and `URI.open` with dynamic input or leading pipe command strings.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "security/open",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "open") return;
    if (!isKernelOrUriOrNull(node.receiver)) return;

    const rawFirstArg = node.arguments_?.arguments_?.[0];
    if (!rawFirstArg) return;

    const firstArg = unwrapParentheses(rawFirstArg);
    const argType = firstArg?.constructor?.name;

    let isUnsafe: boolean;
    if (argType === "StringNode") {
      const value = firstArg.unescaped?.value;
      isUnsafe = typeof value === "string" && value.startsWith("|");
    } else {
      // Any non-static-string expression (variables, calls, interpolation, ternaries, etc.)
      isUnsafe = true;
    }

    if (!isUnsafe) return;

    ctx.report({
      code: this.code,
      message:
        "Avoid `open` with dynamic input (command/SSRF risk); use `URI.parse(url).open` or `Net::HTTP` instead.",
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
