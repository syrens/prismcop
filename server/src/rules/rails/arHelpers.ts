import type { Node } from "@ruby/prism";

const CORE_AR_QUERY_METHODS = new Set([
  "all",
  "where",
  "not",
  "unscoped",
  "includes",
  "preload",
  "eager_load",
  "joins",
  "left_joins",
  "left_outer_joins",
  "references",
]);

const DISQUALIFYING_CHAIN_METHODS = new Set([
  "order",
  "reorder",
  "limit",
  "offset",
  "group",
  "having",
  "scope",
  "to_a",
]);

const RETURN_PROPAGATING_CONTAINERS = new Set([
  "IfNode",
  "UnlessNode",
  "ElseNode",
  "CaseNode",
  "WhenNode",
  "CaseMatchNode",
  "InNode",
  "BeginNode",
  "RescueNode",
  "StatementsNode",
]);

const VOID_BLOCK_ITERATORS = new Set([
  "each",
  "find_each",
  "each_with_index",
  "tap",
  "transaction",
  "times",
]);

/**
 * Returns true if `receiver` is a CallNode invoking a core ActiveRecord
 * relation query method (excluding bare constants like `STATUSES`/`ENV` and
 * ordering/pagination scopes like `order`/`limit`/`offset`/`group`/`scope`
 * whose semantics break under `find_each` or `pluck`).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isActiveRecordReceiver(receiver: any): boolean {
  if (!receiver || receiver.constructor?.name !== "CallNode") {
    return false;
  }

  const name = receiver.name;
  if (typeof name !== "string" || !CORE_AR_QUERY_METHODS.has(name)) {
    return false;
  }

  // Avoid matching RSpec `all(...)` matcher with no receiver
  if (name === "all" && receiver.receiver === null) {
    return false;
  }

  // `not(...)` is only an ActiveRecord query method when chained as `where.not(...)`
  if (
    name === "not" &&
    !(
      receiver.receiver?.constructor?.name === "CallNode" &&
      receiver.receiver.name === "where"
    )
  ) {
    return false;
  }

  // Walk earlier calls in the chain to reject chains containing order/limit/offset/group/scope
  let cursor = receiver.receiver;
  while (cursor && cursor.constructor?.name === "CallNode") {
    if (
      typeof cursor.name === "string" &&
      DISQUALIFYING_CHAIN_METHODS.has(cursor.name)
    ) {
      return false;
    }
    cursor = cursor.receiver;
  }

  return true;
}

/**
 * Returns true if the final expression of `statementsNode` may be consumed as
 * an implicit return value of an enclosing `def`, lambda, or value-returning block.
 */
export function isImplicitReturnPosition(
  statementsNode: Node,
  ancestors: readonly Node[]
): boolean {
  for (let i = ancestors.length - 2; i >= 0; i--) {
    const ancestor = ancestors[i]!;
    const type = ancestor.constructor.name;

    if (type === "DefNode" || type === "LambdaNode") {
      return true;
    }

    if (type === "BlockNode") {
      const blockOwner = ancestors[i - 1];
      if (
        blockOwner?.constructor.name === "CallNode" &&
        VOID_BLOCK_ITERATORS.has((blockOwner as { name?: string }).name ?? "")
      ) {
        return false;
      }
      return true;
    }

    if (
      type === "ProgramNode" ||
      type === "ClassNode" ||
      type === "ModuleNode"
    ) {
      return false;
    }

    if (RETURN_PROPAGATING_CONTAINERS.has(type)) {
      if (type === "StatementsNode") {
        const body = (ancestor as { body?: Node[] }).body;
        const child = ancestors[i + 1];
        if (Array.isArray(body) && child && body[body.length - 1] !== child) {
          return false;
        }
      }
      continue;
    }

    return true;
  }

  void statementsNode;
  return false;
}

/**
 * Returns true when `node`'s return value is discarded (standalone statement in
 * void context rather than assigned, passed as an argument, or implicitly returned).
 */
export function isVoidStatementContext(
  node: Node,
  ancestors: readonly Node[]
): boolean {
  const parent = ancestors[ancestors.length - 1];
  if (!parent || parent.constructor.name !== "StatementsNode") {
    return false;
  }

  const body = (parent as { body?: Node[] }).body;
  if (!Array.isArray(body)) {
    return false;
  }

  const isLastStatement = body[body.length - 1] === node;
  if (isLastStatement && isImplicitReturnPosition(parent, ancestors)) {
    return false;
  }

  return true;
}
