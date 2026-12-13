import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const FILTER_METHODS = new Set(["select", "find_all"]);

export const performanceDetectRule: LintRule = {
  code: "Performance/Detect",
  description:
    "Flags `select { ... }.first` / `.last` and `find_all { ... }.first` / `.last` in favor of `detect` / `reverse_each.detect`.",
  defaultSeverity: DiagnosticSeverity.Warning,
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "first" && node.name !== "last") return;
    if (node.arguments_ !== null || node.block !== null) return;
    if (!node.callOperatorLoc) return;
    if (ctx.nodeText({ location: node.callOperatorLoc }) !== ".") return;

    const inner = node.receiver;
    if (inner?.constructor?.name !== "CallNode") return;
    if (!FILTER_METHODS.has(inner.name)) return;
    if (inner.block === null || inner.arguments_ !== null) return;
    if (!inner.messageLoc) return;

    const startOffset = inner.messageLoc.startOffset;
    const innerMsgEnd = startOffset + inner.messageLoc.length;
    const innerEnd = inner.location.startOffset + inner.location.length;
    const outerEnd = node.location.startOffset + node.location.length;

    const blockSuffix = ctx.nodeText({
      location: { startOffset: innerMsgEnd, length: innerEnd - innerMsgEnd },
    });

    const isFirst = node.name === "first";
    const replacementMethod = isFirst ? "detect" : "reverse_each.detect";

    ctx.report({
      code: this.code,
      message: isFirst
        ? `Use \`${replacementMethod}\` instead of \`${inner.name}.${node.name}\` to stop iterating on the first match.`
        : `Use \`${replacementMethod}\` instead of \`${inner.name}.${node.name}\` to stop iterating on the last match without allocating an intermediate array.`,
      severity: this.defaultSeverity,
      startOffset,
      length: outerEnd - startOffset,
      fix: {
        startOffset,
        endOffset: outerEnd,
        newText: `${replacementMethod}${blockSuffix}`,
        // `.last` -> `reverse_each.detect` is unsafe on Hash/Set/Range receivers without `#reverse_each`
        safe: isFirst,
      },
    });
  },
};
