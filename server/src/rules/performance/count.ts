import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const COUNT_METHODS = new Set(["count", "size", "length"]);

export const performanceCountRule: LintRule = {
  code: "Performance/Count",
  description:
    "Flags `select { ... }.count/.size/.length` and `reject { ... }.count/.size/.length` in favor of `count`.",
  defaultSeverity: DiagnosticSeverity.Warning,
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (!COUNT_METHODS.has(node.name)) return;
    if (node.arguments_ !== null || node.block !== null) return;
    if (!node.callOperatorLoc) return;
    if (ctx.nodeText({ location: node.callOperatorLoc }) !== ".") return;

    const inner = node.receiver;
    if (inner?.constructor?.name !== "CallNode") return;
    if (inner.name !== "select" && inner.name !== "reject") return;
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
      message: `Use \`count\` instead of \`${inner.name}.${node.name}\` to avoid allocating an intermediate array.`,
      severity: this.defaultSeverity,
      startOffset,
      length: outerEnd - startOffset,
      fix:
        inner.name === "select"
          ? {
              startOffset,
              endOffset: outerEnd,
              newText: `count${blockSuffix}`,
              safe: true,
            }
          : undefined,
    });
  },
};
