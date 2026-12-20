import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const MAP_METHODS = new Set(["map", "collect"]);

export const performanceFlatMapRule: LintRule = {
  code: "Performance/FlatMap",
  description:
    "Flags `map { ... }.flatten(1)` and `collect { ... }.flatten(1)` in favor of `flat_map`.",
  defaultSeverity: DiagnosticSeverity.Warning,
  minRubyVersion: { major: 1, minor: 9 },
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "flatten") return;
    if (node.block !== null) return;
    if (!node.callOperatorLoc) return;
    if (ctx.nodeText({ location: node.callOperatorLoc }) !== ".") return;

    const args = node.arguments_?.arguments_;
    if (
      !Array.isArray(args) ||
      args.length !== 1 ||
      args[0]?.constructor?.name !== "IntegerNode" ||
      Number(args[0].value) !== 1
    ) {
      return;
    }

    const inner = node.receiver;
    if (inner?.constructor?.name !== "CallNode") return;
    if (!MAP_METHODS.has(inner.name)) return;
    if (inner.block === null || inner.arguments_ !== null) return;
    if (!inner.messageLoc) return;

    const startOffset = inner.messageLoc.startOffset;
    const innerMsgEnd = startOffset + inner.messageLoc.length;
    const innerEnd = inner.location.startOffset + inner.location.length;
    const outerEnd = node.location.startOffset + node.location.length;

    const blockSuffix = ctx.nodeText({
      location: { startOffset: innerMsgEnd, length: innerEnd - innerMsgEnd },
    });

    ctx.report({
      code: this.code,
      message: `Use \`flat_map\` instead of \`${inner.name}.flatten(1)\` to avoid intermediate array allocation.`,
      severity: this.defaultSeverity,
      startOffset,
      length: outerEnd - startOffset,
      fix: {
        startOffset,
        endOffset: outerEnd,
        newText: `flat_map${blockSuffix}`,
        safe: true,
      },
    });
  },
};
