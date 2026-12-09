import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const negateIncludeRule: LintRule = {
  code: "Rails/NegateInclude",
  description:
    "Flags `!collection.include?(item)` in favor of `collection.exclude?(item)` on Rails projects.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "rails/negate_include",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    // Only apply on Rails projects (detected TargetRailsVersion or files under `app/`)
    const rel = ctx.relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
    const isRailsContext =
      (ctx.targetRailsVersion !== null &&
        ctx.targetRailsVersion !== undefined) ||
      rel.startsWith("app/");
    if (!isRailsContext) return;

    // Unary `!expr` or `not expr` (no explicit dot call operator)
    if (node.name !== "!" || node.callOperatorLoc !== null) return;
    if (node.arguments_ !== null || node.block !== null) return;

    // Skip double negation (`!!collection.include?(item)`) so we don't rewrite to `!collection.exclude?(item)`
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parent = ctx.ancestors[ctx.ancestors.length - 1] as any;
    if (
      parent?.constructor?.name === "CallNode" &&
      parent.name === "!" &&
      parent.callOperatorLoc === null
    ) {
      return;
    }

    const inner = node.receiver;
    if (inner?.constructor?.name !== "CallNode") return;
    if (inner.name !== "include?") return;
    if (!inner.receiver || inner.block !== null || !inner.messageLoc) return;

    const args = inner.arguments_?.arguments_;
    if (!Array.isArray(args) || args.length !== 1) return;

    // Never rewrite `!x&.include?(y)` -> `x&.exclude?(y)` (nil&.exclude? returns nil, not true!)
    if (
      !inner.callOperatorLoc ||
      ctx.nodeText({ location: inner.callOperatorLoc }) !== "."
    ) {
      return;
    }

    const receiverText = ctx.nodeText({ location: inner.receiver.location });
    const msgEnd = inner.messageLoc.startOffset + inner.messageLoc.length;
    const innerEnd = inner.location.startOffset + inner.location.length;
    const argsSuffix = ctx.nodeText({
      location: { startOffset: msgEnd, length: innerEnd - msgEnd },
    });
    const replacement = `${receiverText}.exclude?${argsSuffix}`;

    ctx.report({
      code: this.code,
      message: `Use \`${replacement}\` instead of \`${ctx.nodeText(node)}\`.`,
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
      fix: {
        startOffset: node.location.startOffset,
        endOffset: node.location.startOffset + node.location.length,
        newText: replacement,
        safe: true,
      },
    });
  },
};
