import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintContext, LintRule } from "../../types.js";

const PLUCK_AR_QUERY_METHODS = new Set([
  "all",
  "where",
  "order",
  "limit",
  "joins",
  "left_joins",
  "left_outer_joins",
  "includes",
  "preload",
  "eager_load",
  "distinct",
  "not",
  "unscoped",
  "references",
]);

const NON_COLUMN_RUBY_METHODS = new Set([
  "to_s",
  "to_i",
  "to_f",
  "to_h",
  "to_a",
  "to_sym",
  "to_json",
  "as_json",
  "inspect",
  "class",
  "dup",
  "clone",
  "freeze",
  "hash",
  "object_id",
  "itself",
  "attributes",
  "errors",
  "valid",
  "invalid",
  "persisted",
  "new_record",
  "destroyed",
  "frozen",
]);

const VALID_COLUMN_IDENTIFIER = /^[a-z_][a-zA-Z0-9_]*$/;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isPluckActiveRecordReceiver(receiver: any): boolean {
  if (!receiver || receiver.constructor?.name !== "CallNode") {
    return false;
  }

  const name = receiver.name;
  if (typeof name !== "string" || !PLUCK_AR_QUERY_METHODS.has(name)) {
    return false;
  }

  if (name === "all" && receiver.receiver === null) {
    return false;
  }

  if (
    name === "not" &&
    !(
      receiver.receiver?.constructor?.name === "CallNode" &&
      receiver.receiver.name === "where"
    )
  ) {
    return false;
  }

  return true;
}

interface PluckMatch {
  argDisplay: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractSingleBlockParamName(block: any): string | null {
  const blockParams = block.parameters;
  if (blockParams?.constructor?.name !== "BlockParametersNode") return null;

  const params = blockParams.parameters;
  if (!params) return null;
  if (
    params.requireds?.length !== 1 ||
    (params.optionals?.length ?? 0) > 0 ||
    params.rest !== null ||
    (params.posts?.length ?? 0) > 0 ||
    (params.keywords?.length ?? 0) > 0 ||
    params.keywordRest !== null ||
    params.block !== null
  ) {
    return null;
  }

  const reqParam = params.requireds[0];
  if (reqParam?.constructor?.name !== "RequiredParameterNode") return null;
  return reqParam.name;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractPluckMatch(block: any, ctx: LintContext): PluckMatch | null {
  if (!block) return null;
  const blockType = block.constructor?.name;

  // Case 1: `.map(&:attr)` / `.collect(&:attr)`
  if (blockType === "BlockArgumentNode") {
    const expr = block.expression;
    if (expr?.constructor?.name === "SymbolNode") {
      const attr: string | undefined = expr.unescaped?.value;
      if (
        !attr ||
        !VALID_COLUMN_IDENTIFIER.test(attr) ||
        NON_COLUMN_RUBY_METHODS.has(attr)
      ) {
        return null;
      }
      return { argDisplay: `:${attr}` };
    }
    return null;
  }

  if (blockType === "BlockNode") {
    const paramName = extractSingleBlockParamName(block);
    if (!paramName) return null;

    const bodyStmts = block.body?.body;
    if (!Array.isArray(bodyStmts) || bodyStmts.length !== 1) return null;

    const stmt = bodyStmts[0];
    if (
      stmt?.constructor?.name !== "CallNode" ||
      stmt.receiver?.constructor?.name !== "LocalVariableReadNode" ||
      stmt.receiver.name !== paramName ||
      stmt.block !== null ||
      typeof stmt.name !== "string"
    ) {
      return null;
    }

    // Case 2a: `.map { |x| x[:col] }` / `.map { |x| x['col'] }`
    if (stmt.name === "[]") {
      const args = stmt.arguments_?.arguments_;
      if (!Array.isArray(args) || args.length !== 1) return null;
      const keyArg = args[0];
      const keyType = keyArg?.constructor?.name;
      if (keyType !== "SymbolNode" && keyType !== "StringNode") return null;

      const keyText = ctx.nodeText({ location: keyArg.location });
      return { argDisplay: keyText };
    }

    // Case 2b: `.map { |x| x.attr }`
    if (stmt.arguments_ === null) {
      const attr = stmt.name;
      if (
        !VALID_COLUMN_IDENTIFIER.test(attr) ||
        NON_COLUMN_RUBY_METHODS.has(attr)
      ) {
        return null;
      }
      return { argDisplay: `:${attr}` };
    }
  }

  return null;
}

export const pluckRule: LintRule = {
  code: "Rails/Pluck",
  description:
    "Flags `.map(&:attr)`, `.collect(&:attr)`, `.map { |x| x.attr }`, and `.map { |x| x[:col] }` on ActiveRecord relations in favor of `.pluck`.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "rails/pluck",
  minRailsVersion: { major: 3, minor: 2 },
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "map" && node.name !== "collect") return;
    if (!node.messageLoc) return;
    if (!isPluckActiveRecordReceiver(node.receiver)) return;

    const match = extractPluckMatch(node.block, ctx);
    if (!match) return;

    const fixStart = node.messageLoc.startOffset;
    const fixEnd = node.location.startOffset + node.location.length;

    ctx.report({
      code: this.code,
      message: `Use \`pluck(${match.argDisplay})\` instead of \`${node.name}\` on ActiveRecord relations to select only the needed column in SQL.`,
      severity: this.defaultSeverity,
      startOffset: fixStart,
      length: fixEnd - fixStart,
      fix: {
        startOffset: fixStart,
        endOffset: fixEnd,
        newText: `pluck(${match.argDisplay})`,
        safe: false,
      },
    });
  },
};
