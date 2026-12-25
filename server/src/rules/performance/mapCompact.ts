import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const MAP_METHODS = new Set(["map", "collect"]);

export const performanceMapCompactRule: LintRule = {
  code: "Performance/MapCompact",
  description:
    "Flags `map { ... }.compact`, `collect { ... }.compact`, and `map(&:sym).compact` in favor of `filter_map` on Ruby 2.7+.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "performance/map_compact",
  minRubyVersion: { major: 2, minor: 7 },
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "compact") return;
    if (node.arguments_ !== null || node.block !== null) return;
    if (!node.callOperatorLoc || !node.messageLoc) return;
    // Skip `&.compact` safe-navigation call
    if (ctx.nodeText({ location: node.callOperatorLoc }) !== ".") return;

    const inner = node.receiver;
    if (!inner || inner.constructor?.name !== "CallNode") return;
    if (!MAP_METHODS.has(inner.name)) return;
    if (inner.arguments_ !== null || !inner.messageLoc) return;
    // Require a BlockNode (`{ ... }` / `do ... end`) or BlockArgumentNode (`&:foo`)
    const blockType = inner.block?.constructor?.name;
    if (blockType !== "BlockNode" && blockType !== "BlockArgumentNode") {
      return;
    }
    // Skip `&.map` / `&.collect` safe-navigation call
    if (
      inner.callOperatorLoc &&
      ctx.nodeText({ location: inner.callOperatorLoc }) !== "."
    ) {
      return;
    }

    const startOffset = inner.messageLoc.startOffset;
    const innerMsgEnd = startOffset + inner.messageLoc.length;
    const innerEnd = inner.location.startOffset + inner.location.length;
    const outerEnd = node.location.startOffset + node.location.length;

    const hasBlockingComment = (ctx.comments ?? []).some((c) => {
      const cStart = c.location.startOffset;
      const cEnd = cStart + c.location.length;
      const overlapsMapName = cEnd > startOffset && cStart < innerMsgEnd;
      const overlapsBetweenOrCompact = cEnd > innerEnd && cStart < outerEnd;
      return overlapsMapName || overlapsBetweenOrCompact;
    });

    const dotStart = node.callOperatorLoc.startOffset;
    const suffixText = ctx.nodeText({
      location: { startOffset: innerMsgEnd, length: dotStart - innerMsgEnd },
    });

    ctx.report({
      code: this.code,
      message:
        "Use `filter_map` instead of `map.compact` to avoid allocating an intermediate array (note: `filter_map` also filters out `false`).",
      severity: this.defaultSeverity,
      startOffset,
      length: outerEnd - startOffset,
      ...(hasBlockingComment
        ? {}
        : {
            fix: {
              startOffset,
              endOffset: outerEnd,
              newText: `filter_map${suffixText}`,
              safe: false,
            },
          }),
    });
  },
};
