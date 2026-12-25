import { DiagnosticSeverity } from "vscode-languageserver/node";
import { isRailsContext } from "../../config.js";
import type { LintContext, LintRule } from "../../types.js";

const IN_PLACEHOLDER_RE = /\bin\s*\(\s*\?\s*\)/i;

/**
 * Methods that convert an ActiveRecord::Relation into an Array, Hash, scalar,
 * or single record instance, making `.pluck(:col)` -> `.select(:col)` unsafe.
 */
const NON_RELATION_CHAIN_METHODS = new Set([
  "to_a",
  "to_ary",
  "entries",
  "map",
  "collect",
  "filter_map",
  "flat_map",
  "collect_concat",
  "compact",
  "flatten",
  "sort",
  "sort_by",
  "uniq",
  "select",
  "reject",
  "find_all",
  "find",
  "find_by",
  "find_by!",
  "first",
  "last",
  "take",
  "values",
  "keys",
  "records",
  "[]",
  "slice",
  "group_by",
  "index_by",
  "partition",
  "zip",
  "drop",
  "sample",
  "pop",
  "shift",
  "detect",
  "inject",
  "reduce",
  "each_with_object",
  "each_with_index",
  "to_h",
  "to_set",
  "tally",
  "chunk",
  "each_slice",
  "each_cons",
  "sum",
  "count",
  "size",
  "length",
  "minimum",
  "maximum",
  "average",
  "pluck",
]);

function isPluckChainSafeForAutoFix(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  receiver: any,
  ctx: LintContext
): boolean {
  let cur = receiver;
  while (cur) {
    const type = cur.constructor?.name;
    if (type === "ConstantReadNode" || type === "ConstantPathNode") {
      return true;
    }
    if (type === "CallNode") {
      if (cur.receiver === null) {
        return false;
      }
      if (
        cur.callOperatorLoc &&
        ctx.nodeText({ location: cur.callOperatorLoc }) === "&."
      ) {
        return false;
      }
      if (cur.block !== null) {
        return false;
      }
      if (
        typeof cur.name === "string" &&
        NON_RELATION_CHAIN_METHODS.has(cur.name)
      ) {
        return false;
      }
      cur = cur.receiver;
      continue;
    }
    return false;
  }
  return false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function checkCandidatePluck(candidate: any, ctx: LintContext, ruleCode: string, severity: DiagnosticSeverity): void {
  if (!candidate || candidate.constructor?.name !== "CallNode") return;
  if (candidate.name !== "pluck") return;
  if (candidate.receiver === null || candidate.block !== null) return;
  if (!candidate.messageLoc) return;

  // Skip `&.pluck(...)` safe navigation
  if (
    candidate.callOperatorLoc &&
    ctx.nodeText({ location: candidate.callOperatorLoc }) === "&."
  ) {
    return;
  }

  const pluckArgs = candidate.arguments_?.arguments_;
  if (!Array.isArray(pluckArgs) || pluckArgs.length !== 1) return;

  const colArg = pluckArgs[0];
  const colType = colArg?.constructor?.name;
  if (colType !== "SymbolNode" && colType !== "StringNode") return;

  const colText = ctx.nodeText({ location: colArg.location }).trim();
  if (!colText) return;

  const startOffset = candidate.messageLoc.startOffset;
  const endOffset = startOffset + candidate.messageLoc.length;

  const hasComment = (ctx.comments ?? []).some((c) => {
    const cStart = c.location.startOffset;
    const cEnd = cStart + c.location.length;
    return cEnd > startOffset && cStart < endOffset;
  });

  const safe = isPluckChainSafeForAutoFix(candidate.receiver, ctx);

  ctx.report({
    code: ruleCode,
    message: `Prefer \`.select(${colText})\` over \`.pluck(${colText})\` inside \`.where(...)\` to run a single SQL subquery instead of two queries and an array allocation.`,
    severity,
    startOffset,
    length: endOffset - startOffset,
    ...(hasComment
      ? {}
      : {
          fix: {
            startOffset,
            endOffset,
            newText: "select",
            safe,
          },
        }),
  });
}

export const pluckInWhereRule: LintRule = {
  code: "Rails/PluckInWhere",
  description:
    "Flags `.pluck(:col)` inside `.where(...)` / `.where.not(...)` in favor of a single SQL `.select(:col)` subquery.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "rails/pluck_in_where",
  minRailsVersion: { major: 3, minor: 2 },
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (!isRailsContext(ctx)) return;

    const isWhere = node.name === "where";
    const isWhereNot =
      node.name === "not" &&
      node.receiver?.constructor?.name === "CallNode" &&
      node.receiver.name === "where";
    if (!isWhere && !isWhereNot) return;

    const args = node.arguments_?.arguments_;
    if (!Array.isArray(args) || args.length === 0) return;

    for (const arg of args) {
      const argType = arg?.constructor?.name;
      if (argType === "KeywordHashNode" || argType === "HashNode") {
        const elements = arg.elements;
        if (!Array.isArray(elements)) continue;
        for (const el of elements) {
          if (el?.constructor?.name !== "AssocNode") continue;
          checkCandidatePluck(el.value, ctx, this.code, this.defaultSeverity);
        }
      }
    }

    // Handle `.where("col IN (?)", expr.pluck(:id))`
    const first = args[0];
    if (
      first?.constructor?.name === "StringNode" &&
      typeof first.unescaped?.value === "string" &&
      IN_PLACEHOLDER_RE.test(first.unescaped.value)
    ) {
      for (let i = 1; i < args.length; i++) {
        checkCandidatePluck(args[i], ctx, this.code, this.defaultSeverity);
      }
    }
  },
};
