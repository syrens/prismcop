import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const NON_BOOLEAN_LITERAL_TYPES = new Set([
  "StringNode",
  "InterpolatedStringNode",
  "XStringNode",
  "InterpolatedXStringNode",
  "IntegerNode",
  "FloatNode",
  "RationalNode",
  "ImaginaryNode",
  "SymbolNode",
  "InterpolatedSymbolNode",
  "ArrayNode",
  "HashNode",
  "KeywordHashNode",
  "RangeNode",
  "RegularExpressionNode",
  "InterpolatedRegularExpressionNode",
  "LambdaNode",
]);

const BOOLEAN_COMPARISON_OPERATORS = new Set([
  "==",
  "!=",
  "===",
  "<",
  "<=",
  ">",
  ">=",
]);

const RUBY_OPERATOR_METHODS = new Set([
  "==",
  "!=",
  "===",
  "<=>",
  "<",
  "<=",
  ">",
  ">=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
  "+@",
  "-@",
  "~",
  "~@",
  "!",
  "!@",
  "!~",
  "=~",
  "&",
  "|",
  "^",
  "<<",
  ">>",
  "[]",
  "[]=",
  "`",
]);

const EXEMPT_COMMAND_METHODS = new Set([
  "initialize",
  "call",
  "perform",
  "execute",
  "run",
  "change",
  "up",
  "down",
  "save",
  "create",
  "update",
  "destroy",
  "validate",
]);

const NESTED_RETURN_BOUNDARY_NODES = new Set([
  "DefNode",
  "ClassNode",
  "ModuleNode",
  "SingletonClassNode",
  "LambdaNode",
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function unwrapParentheses(node: any): any {
  let cur = node;
  while (
    cur?.constructor?.name === "ParenthesesNode" &&
    cur.body?.constructor?.name === "StatementsNode" &&
    cur.body.body?.length === 1
  ) {
    cur = cur.body.body[0];
  }
  return cur;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isGuaranteedBooleanExpr(rawNode: any): boolean {
  const node = unwrapParentheses(rawNode);
  if (!node) return false;
  const type = node.constructor?.name;
  if (type === "TrueNode" || type === "FalseNode") return true;
  if (type === "CallNode") {
    if (node.name === "!" && node.callOperatorLoc === null) return true;
    if (
      BOOLEAN_COMPARISON_OPERATORS.has(node.name) &&
      node.receiver !== null &&
      (node.arguments_?.arguments_?.length ?? 0) === 1
    ) {
      return true;
    }
    if (
      typeof node.name === "string" &&
      node.name.endsWith("?") &&
      node.block === null
    ) {
      return true;
    }
  }
  return false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isGuaranteedNonBooleanExpr(rawNode: any): boolean {
  const node = unwrapParentheses(rawNode);
  if (!node) return false;
  return NON_BOOLEAN_LITERAL_TYPES.has(node.constructor?.name);
}

/**
 * Collects all explicit `return <expr>` expressions within `body` (stopping at
 * nested `def` / `lambda` / `class` / `module` boundaries).
 */
function collectExplicitReturnExprs(body: Node): Node[] {
  const exprs: Node[] = [];
  const stack: Node[] = [body];

  while (stack.length > 0) {
    const cur = stack.pop()!;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const n = cur as any;
    const type = cur.constructor.name;

    if (NESTED_RETURN_BOUNDARY_NODES.has(type)) {
      continue;
    }

    if (type === "ReturnNode") {
      const args = n.arguments_?.arguments_;
      if (Array.isArray(args) && args.length === 1 && args[0]) {
        exprs.push(args[0]);
      }
      continue;
    }

    const children = cur.compactChildNodes();
    for (let i = children.length - 1; i >= 0; i--) {
      if (children[i]) stack.push(children[i]!);
    }
  }

  return exprs;
}

/**
 * Collects implicit tail expressions from a method body across `StatementsNode`,
 * `IfNode`, `UnlessNode`, `ElseNode`, `CaseNode`, `WhenNode`, `CaseMatchNode`,
 * `InNode`, `BeginNode`, and `RescueNode`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function collectTailExprs(node: any, out: Array<Node | null>): void {
  if (!node) return;
  const type = node.constructor?.name;

  if (type === "StatementsNode") {
    const body = node.body;
    if (Array.isArray(body) && body.length > 0) {
      collectTailExprs(body[body.length - 1], out);
    }
    return;
  }

  if (type === "ReturnNode") {
    // Already collected via collectExplicitReturnExprs
    return;
  }

  if (type === "IfNode") {
    collectTailExprs(node.statements, out);
    if (node.subsequent) {
      collectTailExprs(node.subsequent, out);
    } else {
      // Missing `else` branch implicitly returns `nil` (non-boolean)
      out.push(null);
    }
    return;
  }

  if (type === "UnlessNode") {
    collectTailExprs(node.statements, out);
    if (node.elseClause) {
      collectTailExprs(node.elseClause, out);
    } else {
      // Missing `else` branch implicitly returns `nil` (non-boolean)
      out.push(null);
    }
    return;
  }

  if (type === "ElseNode") {
    collectTailExprs(node.statements, out);
    return;
  }

  if (type === "CaseNode" || type === "CaseMatchNode") {
    for (const cond of node.conditions ?? []) {
      collectTailExprs(cond, out);
    }
    if (node.elseClause) {
      collectTailExprs(node.elseClause, out);
    } else if (type === "CaseNode") {
      // `case` without `else` implicitly returns `nil` when no `when` matches
      out.push(null);
    }
    return;
  }

  if (type === "WhenNode" || type === "InNode") {
    collectTailExprs(node.statements, out);
    return;
  }

  if (type === "BeginNode") {
    collectTailExprs(node.statements, out);
    let rescue = node.rescueClause;
    while (rescue) {
      collectTailExprs(rescue.statements, out);
      rescue = rescue.subsequent;
    }
    if (node.elseClause) {
      collectTailExprs(node.elseClause, out);
    }
    return;
  }

  out.push(node);
}

/**
 * Returns true if `body` is a pure predicate expression structure (no arbitrary
 * non-return side-effect statements before the final boolean expression).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isPureBooleanBody(body: any): boolean {
  if (!body) return false;
  const type = body.constructor?.name;
  if (type !== "StatementsNode") {
    return true;
  }
  const stmts = body.body;
  if (!Array.isArray(stmts) || stmts.length === 0) return false;
  if (stmts.length === 1) return true;

  // Multiple statements: allow only leading guard-return statements (`return true if ...`)
  for (let i = 0; i < stmts.length - 1; i++) {
    const stmt = stmts[i];
    const stype = stmt?.constructor?.name;
    if (stype === "IfNode" || stype === "UnlessNode") {
      const innerStmts = stmt.statements?.body;
      if (
        Array.isArray(innerStmts) &&
        innerStmts.length === 1 &&
        innerStmts[0]?.constructor?.name === "ReturnNode"
      ) {
        continue;
      }
    }
    return false;
  }
  return true;
}

export const predicateReturnRule: LintRule = {
  code: "Lint/PredicateReturn",
  description:
    "Flags predicate methods (`def foo?`) returning non-boolean literals and pure boolean methods (`def foo`) missing a `?` suffix.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/predicate_return",
  nodeTypes: ["DefNode"],
  check(node, ctx) {
    const name = typeof node.name === "string" ? node.name : "";
    if (!name || !node.body) return;

    const explicitReturns = collectExplicitReturnExprs(node.body);
    const tailExprs: Array<Node | null> = [];
    collectTailExprs(node.body, tailExprs);
    const allReturns: Array<Node | null> = [...explicitReturns, ...tailExprs];
    if (allReturns.length === 0) return;

    // Direction 1: Predicate method (`def sample?`) returning a non-boolean literal
    if (name.endsWith("?")) {
      for (const retExpr of allReturns) {
        if (!retExpr || !isGuaranteedNonBooleanExpr(retExpr)) continue;
        const rawText = ctx
          .nodeText({ location: retExpr.location })
          .split(/\r?\n/)[0]!
          .trim();
        ctx.report({
          code: this.code,
          message: `Predicate method \`${name}\` returns a non-boolean value (\`${rawText}\`). Return \`true\`/\`false\` or remove the \`?\` suffix.`,
          severity: this.defaultSeverity,
          startOffset: retExpr.location.startOffset,
          length: retExpr.location.length,
        });
      }
      return;
    }

    // Direction 2 (vice-versa): Non-predicate method returning only boolean values
    if (name.endsWith("!") || name.endsWith("=")) return;
    if (RUBY_OPERATOR_METHODS.has(name)) return;
    if (EXEMPT_COMMAND_METHODS.has(name)) return;
    if (!isPureBooleanBody(node.body)) return;

    if (allReturns.every((expr) => expr !== null && isGuaranteedBooleanExpr(expr))) {
      const loc = node.nameLoc ?? node.location;
      ctx.report({
        code: this.code,
        message: `Method \`${name}\` only returns boolean values. Consider renaming it to \`${name}?\`.`,
        severity: this.defaultSeverity,
        startOffset: loc.startOffset,
        length: loc.length,
      });
    }
  },
};
