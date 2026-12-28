import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isJsonConstant(receiver: any): boolean {
  if (!receiver) return false;
  const type = receiver.constructor?.name;
  if (type === "ConstantReadNode" && receiver.name === "JSON") return true;
  if (
    type === "ConstantPathNode" &&
    receiver.parent === null &&
    receiver.name === "JSON"
  ) {
    return true;
  }
  return false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function hasCreateAdditionsOption(args: readonly any[]): boolean {
  for (const arg of args) {
    const type = arg?.constructor?.name;
    if (type !== "KeywordHashNode" && type !== "HashNode") continue;
    const elements = arg.elements;
    if (!Array.isArray(elements)) continue;
    for (const el of elements) {
      if (el?.constructor?.name !== "AssocNode") continue;
      const kType = el.key?.constructor?.name;
      if (
        (kType === "SymbolNode" || kType === "StringNode") &&
        el.key.unescaped?.value === "create_additions"
      ) {
        return true;
      }
    }
  }
  return false;
}

export const jsonLoadRule: LintRule = {
  code: "Security/JSONLoad",
  description:
    "Flags `JSON.load(...)` / `::JSON.load(...)` in favor of `JSON.parse(...)` (1-arg unsafe quick-fix only).",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "security/json_load",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "load") return;
    if (!node.messageLoc || node.block !== null) return;
    if (!isJsonConstant(node.receiver)) return;

    const args = Array.isArray(node.arguments_?.arguments_)
      ? node.arguments_.arguments_
      : [];

    const startOffset = node.messageLoc.startOffset;
    const endOffset = startOffset + node.messageLoc.length;
    const hasComment = (ctx.comments ?? []).some((c) => {
      const cStart = c.location.startOffset;
      const cEnd = cStart + c.location.length;
      return cEnd > startOffset && cStart < endOffset;
    });

    const singleArgType = args[0]?.constructor?.name;
    const canFix =
      !hasComment &&
      args.length === 1 &&
      !hasCreateAdditionsOption(args) &&
      singleArgType !== "KeywordHashNode" &&
      singleArgType !== "SplatNode" &&
      singleArgType !== "AssocSplatNode";

    ctx.report({
      code: this.code,
      message:
        "Avoid `JSON.load` — it enables arbitrary class instantiation (`create_additions: true` by default in older versions); use `JSON.parse` instead.",
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
      ...(canFix
        ? {
            fix: {
              startOffset,
              endOffset,
              newText: "parse",
              safe: false,
            },
          }
        : {}),
    });
  },
};
