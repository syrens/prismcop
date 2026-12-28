import { DiagnosticSeverity } from "vscode-languageserver/node";
import { isRailsContext } from "../../config.js";
import type { LintRule } from "../../types.js";

const SQL_QUERY_METHODS = new Set([
  "where",
  "order",
  "reorder",
  "group",
  "having",
  "select",
  "find_by_sql",
  "execute",
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isArelSqlCall(node: any): boolean {
  if (!node || node.constructor?.name !== "CallNode" || node.name !== "sql") {
    return false;
  }
  const recv = node.receiver;
  if (!recv) return false;
  const rType = recv.constructor?.name;
  return (
    (rType === "ConstantReadNode" && recv.name === "Arel") ||
    (rType === "ConstantPathNode" && recv.parent === null && recv.name === "Arel")
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function unwrapSingleExpr(node: any): any {
  let cur = node;
  while (cur) {
    const type = cur.constructor?.name;
    if (
      type === "ParenthesesNode" &&
      cur.body?.constructor?.name === "StatementsNode" &&
      cur.body.body?.length === 1
    ) {
      cur = cur.body.body[0];
      continue;
    }
    if (type === "StatementsNode" && cur.body?.length === 1) {
      cur = cur.body[0];
      continue;
    }
    break;
  }
  return cur;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isSafeSqlInterpolationExpr(rawExpr: any): boolean {
  const expr = unwrapSingleExpr(rawExpr);
  if (!expr) return false;
  const type = expr.constructor?.name;

  if (
    type === "IntegerNode" ||
    type === "FloatNode" ||
    type === "SymbolNode"
  ) {
    return true;
  }

  if (type === "CallNode" && typeof expr.name === "string") {
    const name: string = expr.name;
    if (
      name === "quote" ||
      name === "quote_column_name" ||
      name === "table_name" ||
      name === "quoted_table_name" ||
      name.startsWith("sanitize_sql")
    ) {
      return true;
    }
  }

  return false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function hasUnsafeInterpolatedPart(node: any): boolean {
  if (!node || node.constructor?.name !== "InterpolatedStringNode") {
    return false;
  }
  const parts = Array.isArray(node.parts) ? node.parts : [];
  for (const part of parts) {
    if (part?.constructor?.name !== "EmbeddedStatementsNode") continue;
    const body = part.statements?.body;
    if (!Array.isArray(body) || body.length !== 1) {
      return true;
    }
    if (!isSafeSqlInterpolationExpr(body[0])) {
      return true;
    }
  }
  return false;
}

export const sqlInjectionRule: LintRule = {
  code: "Rails/SqlInjection",
  description:
    "PrismCop-native SQL injection check flagging unsafe string interpolation in ActiveRecord query methods and `Arel.sql`.",
  defaultSeverity: DiagnosticSeverity.Error,
  docSlug: "rails/sql_injection",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (!isRailsContext(ctx)) return;

    const isArelSql = isArelSqlCall(node);
    const isWhereNot =
      node.name === "not" &&
      node.receiver?.constructor?.name === "CallNode" &&
      node.receiver.name === "where";
    const isTargetMethod =
      typeof node.name === "string" && SQL_QUERY_METHODS.has(node.name);

    if (!isArelSql && !isWhereNot && !isTargetMethod) return;

    const args: unknown[] = Array.isArray(node.arguments_?.arguments_)
      ? node.arguments_.arguments_
      : [];
    if (args.length === 0) return;

    const displayMethod = isArelSql
      ? "Arel.sql"
      : isWhereNot
        ? "where.not"
        : String(node.name);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const inspectCandidate = (arg: any): void => {
      if (!arg) return;
      // Avoid double-reporting `order(Arel.sql("... #{x}"))` — `Arel.sql` has its own CallNode visit
      if (isArelSqlCall(arg)) return;

      const type = arg.constructor?.name;
      if (type === "InterpolatedStringNode" && hasUnsafeInterpolatedPart(arg)) {
        ctx.report({
          code: this.code,
          message: `Possible SQL injection via string interpolation in \`${displayMethod}\` — use parameterized placeholders (\`?\` / named binds) or explicit \`connection.quote\` / \`sanitize_sql_*\`.`,
          severity: this.defaultSeverity,
          startOffset: arg.location.startOffset,
          length: arg.location.length,
        });
        return;
      }

      if (type === "ArrayNode" && Array.isArray(arg.elements)) {
        for (const el of arg.elements) {
          if (
            el?.constructor?.name === "InterpolatedStringNode" &&
            hasUnsafeInterpolatedPart(el)
          ) {
            ctx.report({
              code: this.code,
              message: `Possible SQL injection via string interpolation in \`${displayMethod}\` — use parameterized placeholders (\`?\` / named binds) or explicit \`connection.quote\` / \`sanitize_sql_*\`.`,
              severity: this.defaultSeverity,
              startOffset: el.location.startOffset,
              length: el.location.length,
            });
          }
        }
      }
    };

    for (const arg of args) {
      inspectCandidate(arg);
    }
  },
};
