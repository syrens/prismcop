import { DiagnosticSeverity } from "vscode-languageserver/node";
import { isRailsContext } from "../../config.js";
import type { FixEdit, LintRule, PrismCommentToken } from "../../types.js";

const UNSAFE_UNPARENTHESIZED_FALLBACK_NODES = new Set([
  "IfNode",
  "UnlessNode",
  "CaseNode",
  "CaseMatchNode",
  "BeginNode",
  "RescueModifierNode",
  "WhileNode",
  "UntilNode",
  "ForNode",
]);

function hasOverlappingComment(
  comments: readonly PrismCommentToken[] | undefined,
  startOffset: number,
  endOffset: number
): boolean {
  if (!comments || comments.length === 0) return false;
  for (const comment of comments) {
    const cStart = comment.location.startOffset;
    const cEnd = cStart + comment.location.length;
    if (cEnd > startOffset && cStart < endOffset) {
      return true;
    }
  }
  return false;
}

export const redirectBackOrToRule: LintRule = {
  code: "Rails/RedirectBackOrTo",
  description:
    "Prefers Rails 7+ `redirect_back_or_to(...)` over `redirect_back(fallback_location: ...)`.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "rails/redirect_back_or_to",
  minRailsVersion: { major: 7, minor: 0 },
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (!isRailsContext(ctx)) return;
    if (node.name !== "redirect_back") return;

    // Only flag receiverless `redirect_back` or `self.redirect_back`
    if (
      node.receiver !== null &&
      node.receiver?.constructor?.name !== "SelfNode"
    ) {
      return;
    }

    const args = node.arguments_?.arguments_;
    if (!Array.isArray(args) || args.length === 0) return;

    // Locate KeywordHashNode carrying `fallback_location:`
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const kwHash = args.find(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (a: any) => a?.constructor?.name === "KeywordHashNode"
    );
    if (!kwHash || !Array.isArray(kwHash.elements)) return;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fallbackAssocs: any[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const otherElements: any[] = [];
    let hasAssocSplat = false;

    for (const el of kwHash.elements) {
      const elType = el?.constructor?.name;
      if (elType === "AssocSplatNode") {
        hasAssocSplat = true;
        otherElements.push(el);
        continue;
      }
      if (
        elType === "AssocNode" &&
        el.key?.constructor?.name === "SymbolNode" &&
        el.key.unescaped?.value === "fallback_location"
      ) {
        fallbackAssocs.push(el);
      } else {
        otherElements.push(el);
      }
    }

    if (fallbackAssocs.length === 0) return;

    const callStart = node.location.startOffset;
    const callEnd = callStart + node.location.length;

    let fix: FixEdit | undefined;
    const callOpText = node.callOperatorLoc
      ? ctx.nodeText({ location: node.callOperatorLoc })
      : null;

    const canAutoFix =
      node.messageLoc !== null &&
      node.messageLoc !== undefined &&
      node.block === null &&
      callOpText !== "&." &&
      args.length === 1 &&
      fallbackAssocs.length === 1 &&
      !hasAssocSplat &&
      !hasOverlappingComment(ctx.comments, callStart, callEnd);

    if (canAutoFix) {
      const fallbackAssoc = fallbackAssocs[0];
      const fallbackVal = fallbackAssoc.value;
      const fallbackValType = fallbackVal?.constructor?.name;

      // Omit auto-fix if fallback_location value is a HashNode/KeywordHashNode
      // (could become syntactically ambiguous as the first positional argument)
      // or an ImplicitNode (`fallback_location:` Ruby 3.1 shorthand without explicit value node).
      if (
        fallbackVal &&
        fallbackVal.location &&
        fallbackValType !== "HashNode" &&
        fallbackValType !== "KeywordHashNode" &&
        fallbackValType !== "ImplicitNode"
      ) {
        const fallbackText = ctx
          .nodeText({ location: fallbackVal.location })
          .trim();
        const remainingTexts = otherElements
          .map((el) =>
            el?.location ? ctx.nodeText({ location: el.location }).trim() : ""
          )
          .filter((s) => s.length > 0);
        const hasParens = Boolean(node.openingLoc && node.closingLoc);

        const unsafeWithoutParens =
          !hasParens &&
          (UNSAFE_UNPARENTHESIZED_FALLBACK_NODES.has(fallbackValType) ||
            fallbackText.includes("\n") ||
            /^[+-]/.test(fallbackText) ||
            (fallbackValType === "ParenthesesNode" &&
              remainingTexts.length > 0));

        if (fallbackText.length > 0 && !unsafeWithoutParens) {
          const allArgTexts = [fallbackText, ...remainingTexts].join(", ");
          const fixStart = node.messageLoc.startOffset;
          const fixEnd = hasParens
            ? node.closingLoc.startOffset + node.closingLoc.length
            : kwHash.location.startOffset + kwHash.location.length;
          const newText = hasParens
            ? `redirect_back_or_to(${allArgTexts})`
            : `redirect_back_or_to ${allArgTexts}`;

          fix = {
            startOffset: fixStart,
            endOffset: fixEnd,
            newText,
            safe: true,
          };
        }
      }
    }

    ctx.report({
      code: this.code,
      message:
        "Prefer `redirect_back_or_to(...)` over `redirect_back(fallback_location: ...)` in Rails 7+.",
      severity: this.defaultSeverity,
      startOffset: callStart,
      length: node.location.length,
      fix,
    });
  },
};
