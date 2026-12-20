import { DiagnosticSeverity } from "vscode-languageserver/node";
import { hasDisableDirectiveReason } from "../../directives.js";
import type { LintRule } from "../../types.js";

const DISABLE_OR_TODO_DIRECTIVE_RE =
  /^#\s*(?:prismcop|rubocop):(disable|todo)\b(.*)$/i;

export const disableCommentWithoutReasonRule: LintRule = {
  code: "Lint/DisableCommentWithoutReason",
  description:
    "Flags `# prismcop:disable`, `# rubocop:disable`, `# prismcop:todo`, and `# rubocop:todo` comments that omit a `-- <reason>` explanation.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/disable_comment_without_reason",
  nodeTypes: ["ProgramNode"],
  check(_node, ctx) {
    const comments = ctx.comments;
    if (!comments || comments.length === 0) return;

    for (const comment of comments) {
      const startOffset = comment.location.startOffset;
      const length = comment.location.length;
      if (length <= 0) continue;

      const text = ctx.buffer
        .subarray(startOffset, startOffset + length)
        .toString("utf8")
        .trim();

      const match = text.match(DISABLE_OR_TODO_DIRECTIVE_RE);
      if (!match) continue;

      const afterDirective = match[2] ?? "";
      if (hasDisableDirectiveReason(afterDirective)) continue;

      ctx.report({
        code: this.code,
        message:
          "Disable directive without a reason — append `-- <reason>` explaining why this cop is disabled, or fix the offense instead.",
        severity: this.defaultSeverity,
        startOffset,
        length,
      });
    }
  },
};
