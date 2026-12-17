import { DiagnosticSeverity } from "vscode-languageserver/node";
import { isRailsContext } from "../../config.js";
import type { LintRule } from "../../types.js";

const IS_NOT_NULL_RE = /^([a-z_][a-z0-9_]*)\s+is\s+not\s+null$/i;
const NOT_EQUAL_PLACEHOLDER_RE = /^([a-z_][a-z0-9_]*)\s*(?:!=|<>)\s*\?$/i;

export const whereNotRule: LintRule = {
  code: "Rails/WhereNot",
  description:
    "Flags simple raw SQL negation in `.where(...)` (`IS NOT NULL`, `!= ?`, `<> ?`) in favor of `.where.not(...)`.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "rails/where_not",
  minRailsVersion: { major: 4, minor: 0 },
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    // Only apply on Rails projects (detected TargetRailsVersion or files under `app/`)
    if (!isRailsContext(ctx)) return;

    if (node.name !== "where") return;
    if (node.receiver === null || node.block !== null || !node.messageLoc) {
      return;
    }

    const args = node.arguments_?.arguments_;
    if (!Array.isArray(args) || args.length === 0 || args.length > 2) return;

    const first = args[0];
    if (first?.constructor?.name !== "StringNode") return;
    const rawSql =
      typeof first.unescaped?.value === "string"
        ? first.unescaped.value.trim()
        : "";
    if (!rawSql) return;

    const startOffset = node.messageLoc.startOffset;
    const endOffset = node.location.startOffset + node.location.length;

    // H2: Preserve inline `#` comments inside multiline `.where(...)` calls and
    // avoid turning `relation&.where(...)` into `relation&.where.not(...)` (NoMethodError on nil).
    const hasInlineComment = (ctx.comments ?? []).some((c) => {
      const cStart = c.location.startOffset;
      const cEnd = cStart + c.location.length;
      return cEnd > startOffset && cStart < endOffset;
    });
    const isSafeNavigation =
      node.callOperatorLoc !== null &&
      node.callOperatorLoc !== undefined &&
      ctx.nodeText({ location: node.callOperatorLoc }) === "&.";
    const canFix = !hasInlineComment && !isSafeNavigation;

    // 1. `.where("deleted_at IS NOT NULL")` -> `.where.not(deleted_at: nil)` (safe)
    if (args.length === 1) {
      const m = rawSql.match(IS_NOT_NULL_RE);
      if (!m) return;
      const col = m[1]!;
      ctx.report({
        code: this.code,
        message: `Prefer \`.where.not(${col}: nil)\` over raw SQL negation in \`.where(...)\`.`,
        severity: this.defaultSeverity,
        startOffset,
        length: endOffset - startOffset,
        ...(canFix
          ? {
              fix: {
                startOffset,
                endOffset,
                newText: `where.not(${col}: nil)`,
                safe: true,
              },
            }
          : {}),
      });
      return;
    }

    // 2. `.where("status != ?", val)` / `.where("status <> ?", val)` -> `.where.not(status: val)` (unsafe)
    if (args.length === 2) {
      const m = rawSql.match(NOT_EQUAL_PLACEHOLDER_RE);
      if (!m) return;
      const col = m[1]!;
      const valNode = args[1];
      if (
        !valNode?.location ||
        valNode.constructor?.name === "SplatNode" ||
        valNode.constructor?.name === "KeywordHashNode"
      ) {
        return;
      }
      const valText = ctx.nodeText({ location: valNode.location }).trim();
      if (!valText) return;

      ctx.report({
        code: this.code,
        message: `Prefer \`.where.not(${col}: ...)\` over raw SQL negation in \`.where(...)\`.`,
        severity: this.defaultSeverity,
        startOffset,
        length: endOffset - startOffset,
        ...(canFix
          ? {
              fix: {
                startOffset,
                endOffset,
                newText: `where.not(${col}: ${valText})`,
                safe: false,
              },
            }
          : {}),
      });
    }
  },
};
