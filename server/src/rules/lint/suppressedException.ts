import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule, PrismCommentToken } from "../../types.js";

const DIRECTIVE_COMMENT_REGEX =
  /^#\s*(?:rubocop|prismcop):(?:disable|enable|todo)\b/i;

function hasExplanatoryCommentInSpan(
  buf: Buffer,
  comments: readonly PrismCommentToken[] | undefined,
  startOffset: number,
  endOffset: number
): boolean {
  if (!comments || comments.length === 0) return false;
  for (const comment of comments) {
    const cStart = comment.location.startOffset;
    if (cStart < startOffset) continue;
    if (cStart >= endOffset) break;
    const text = buf
      .subarray(cStart, cStart + comment.location.length)
      .toString("utf8")
      .trim();
    if (text.length > 0 && !DIRECTIVE_COMMENT_REGEX.test(text)) {
      return true;
    }
  }
  return false;
}

export const suppressedExceptionRule: LintRule = {
  code: "Lint/SuppressedException",
  description:
    "Flags empty `rescue` blocks without an explanatory comment and inline `rescue` modifiers (`expr rescue nil`).",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/suppressed_exception",
  nodeTypes: ["RescueNode", "RescueModifierNode"],
  check(node, ctx) {
    const type = node.constructor.name;

    if (type === "RescueModifierNode") {
      ctx.report({
        code: this.code,
        message:
          "Do not suppress exceptions with inline `rescue`; handle specific errors explicitly with `begin ... rescue`.",
        severity: this.defaultSeverity,
        startOffset: node.location.startOffset,
        length: node.location.length,
      });
      return;
    }

    // RescueNode
    const stmts = node.statements?.body;
    if (Array.isArray(stmts) && stmts.length > 0) return;

    const rescueStart = node.keywordLoc?.startOffset ?? node.location.startOffset;
    // Bound end at chained `subsequent` RescueNode if present, else parent BeginNode's end/ensure/else
    let rescueEnd = node.location.startOffset + node.location.length;
    if (node.subsequent?.location) {
      rescueEnd = node.subsequent.location.startOffset;
    } else {
      const parent = ctx.ancestors[ctx.ancestors.length - 1];
      if (parent?.location) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const p = parent as any;
        const nextClauseStart =
          p.elseClause?.location?.startOffset ??
          p.ensureClause?.location?.startOffset ??
          p.endKeywordLoc?.startOffset ??
          parent.location.startOffset + parent.location.length;
        if (nextClauseStart > rescueEnd) {
          rescueEnd = nextClauseStart;
        }
      }
    }

    if (
      hasExplanatoryCommentInSpan(
        ctx.buffer,
        ctx.comments,
        rescueStart,
        rescueEnd
      )
    ) {
      return;
    }

    const reportStart = node.keywordLoc?.startOffset ?? node.location.startOffset;
    const reportLen = node.keywordLoc?.length ?? node.location.length;

    ctx.report({
      code: this.code,
      message:
        "Do not suppress exceptions with an empty `rescue` block. Handle or log the error, or add a comment explaining why ignoring it is safe.",
      severity: this.defaultSeverity,
      startOffset: reportStart,
      length: reportLen,
    });
  },
};
