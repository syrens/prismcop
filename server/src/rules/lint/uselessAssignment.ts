import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintContext, LintRule } from "../../types.js";
import { collectParameters } from "./unusedMethodArgument.js";

const SCOPE_BOUNDARY_NODES = new Set([
  "DefNode",
  "ClassNode",
  "ModuleNode",
  "SingletonClassNode",
]);

const LOOP_NODE_TYPES = new Set(["WhileNode", "UntilNode", "ForNode"]);

const VAR_READ_NODE_TYPES = new Set([
  "LocalVariableReadNode",
  "LocalVariableOperatorWriteNode",
  "LocalVariableOrWriteNode",
  "LocalVariableAndWriteNode",
]);

const PURE_LITERAL_NODE_TYPES = new Set([
  "IntegerNode",
  "FloatNode",
  "RationalNode",
  "ImaginaryNode",
  "StringNode",
  "SymbolNode",
  "TrueNode",
  "FalseNode",
  "NilNode",
  "RegularExpressionNode",
]);

interface WriteInfo {
  name: string;
  startOffset: number;
  length: number;
  endOffset: number;
  inLoop: boolean;
  insideBlock: boolean;
  parentStatements: Node | null;
  stmtIndex: number;
  enclosingHandlers: readonly Node[];
}

function collectScopeStats(
  root: Node,
  skipRootBoundary: boolean
): {
  writes: WriteInfo[];
  readOffsetsByName: Map<string, number[]>;
  hasDynamicBinding: boolean;
} {
  const writes: WriteInfo[] = [];
  const readOffsetsByName = new Map<string, number[]>();
  let hasDynamicBinding = false;

  const recordRead = (name: string, offset: number): void => {
    let list = readOffsetsByName.get(name);
    if (!list) {
      list = [];
      readOffsetsByName.set(name, list);
    }
    list.push(offset);
  };

  const walk = (
    node: Node,
    parent: Node | null,
    stmtIndex: number,
    inLoop: boolean,
    insideBlock: boolean,
    enclosingHandlers: readonly Node[],
    isRoot: boolean
  ): void => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const n = node as any;
    const type = node.constructor.name;

    if (!isRoot && SCOPE_BOUNDARY_NODES.has(type)) {
      return;
    }

    if (VAR_READ_NODE_TYPES.has(type) && typeof n.name === "string") {
      recordRead(n.name, n.location.startOffset);
    } else if (
      type === "CallNode" &&
      n.receiver === null &&
      n.arguments_ === null &&
      n.block === null &&
      (n.name === "binding" || n.name === "local_variables")
    ) {
      hasDynamicBinding = true;
    } else if (type === "LocalVariableWriteNode" && typeof n.name === "string") {
      // Only flag standalone statement assignments (assignments inside conditions/args are consumed)
      if (parent?.constructor.name === "StatementsNode") {
        const loc = n.nameLoc ?? n.location;
        writes.push({
          name: n.name,
          startOffset: loc.startOffset,
          length: loc.length,
          endOffset: n.location.startOffset + n.location.length,
          inLoop,
          insideBlock,
          parentStatements: parent,
          stmtIndex,
          enclosingHandlers,
        });
      }
    }

    const nextInLoop = inLoop || LOOP_NODE_TYPES.has(type);
    const nextInsideBlock =
      insideBlock || (!isRoot && (type === "BlockNode" || type === "LambdaNode"));

    if (type === "BeginNode") {
      const bodyHandlers: Node[] = [...enclosingHandlers];
      if (n.rescueClause) bodyHandlers.push(n.rescueClause);
      if (n.ensureClause) bodyHandlers.push(n.ensureClause);
      const ensureHandlers: Node[] = n.ensureClause
        ? [...enclosingHandlers, n.ensureClause]
        : [...enclosingHandlers];

      if (n.statements) {
        walk(n.statements, node, -1, nextInLoop, nextInsideBlock, bodyHandlers, false);
      }
      if (n.rescueClause) {
        walk(n.rescueClause, node, -1, nextInLoop, nextInsideBlock, ensureHandlers, false);
      }
      if (n.elseClause) {
        walk(n.elseClause, node, -1, nextInLoop, nextInsideBlock, ensureHandlers, false);
      }
      if (n.ensureClause) {
        walk(n.ensureClause, node, -1, nextInLoop, nextInsideBlock, enclosingHandlers, false);
      }
      return;
    }

    if (type === "StatementsNode" && Array.isArray(n.body)) {
      for (let i = 0; i < n.body.length; i++) {
        const stmt = n.body[i];
        if (stmt) {
          walk(stmt, node, i, nextInLoop, nextInsideBlock, enclosingHandlers, false);
        }
      }
      return;
    }

    const children = node.compactChildNodes();
    for (const child of children) {
      if (child) {
        walk(child, node, -1, nextInLoop, nextInsideBlock, enclosingHandlers, false);
      }
    }
  };

  walk(root, null, -1, false, false, [], skipRootBoundary);
  return { writes, readOffsetsByName, hasDynamicBinding };
}

function subtreeReadsVariable(root: Node, varName: string): boolean {
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const n = cur as any;
    const type = cur.constructor.name;
    if (SCOPE_BOUNDARY_NODES.has(type)) continue;
    if (VAR_READ_NODE_TYPES.has(type) && n.name === varName) {
      return true;
    }
    const children = cur.compactChildNodes();
    for (let i = children.length - 1; i >= 0; i--) {
      if (children[i]) stack.push(children[i]!);
    }
  }
  return false;
}

function checkScopeBody(
  body: Node,
  paramNames: Set<string>,
  ctx: LintContext,
  ruleCode: string,
  severity: DiagnosticSeverity
): void {
  const { writes, readOffsetsByName, hasDynamicBinding } = collectScopeStats(
    body,
    true
  );
  if (hasDynamicBinding || writes.length === 0) return;

  // Track variables declared outside any block so closures modifying outer locals aren't false positives
  const outerDeclared = new Set<string>(paramNames);
  for (const w of writes) {
    if (!w.insideBlock) {
      outerDeclared.add(w.name);
    }
  }

  for (const write of writes) {
    if (write.name.startsWith("_")) continue;

    const readOffsets = readOffsetsByName.get(write.name) ?? [];

    // 1. Check sequential overwrite before any read within the same StatementsNode
    if (write.parentStatements && write.stmtIndex >= 0) {
      const stmts = (write.parentStatements as unknown as { body?: Node[] }).body;
      if (Array.isArray(stmts)) {
        let overwrittenBeforeRead = false;
        for (let j = write.stmtIndex + 1; j < stmts.length; j++) {
          const nextStmt = stmts[j]!;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const nextAny = nextStmt as any;
          if (
            nextStmt.constructor.name === "LocalVariableWriteNode" &&
            nextAny.name === write.name
          ) {
            // If RHS of reassignment reads `write.name` (e.g. `x = x + 1`), it was read!
            if (nextAny.value && subtreeReadsVariable(nextAny.value, write.name)) {
              break;
            }
            // Inside `begin ... rescue/ensure`, an intervening statement or non-literal RHS
            // may raise an exception into a handler that reads `write.name`
            const rhsIsPureLiteral =
              nextAny.value &&
              PURE_LITERAL_NODE_TYPES.has(nextAny.value.constructor?.name);
            if (
              (j > write.stmtIndex + 1 || !rhsIsPureLiteral) &&
              write.enclosingHandlers.some((h) =>
                subtreeReadsVariable(h, write.name)
              )
            ) {
              break;
            }
            overwrittenBeforeRead = true;
            break;
          }
          if (subtreeReadsVariable(nextStmt, write.name)) {
            break;
          }
        }
        if (overwrittenBeforeRead) {
          ctx.report({
            code: ruleCode,
            message: `Useless assignment to variable \`${write.name}\` (reassigned before being read) — remove the dead assignment.`,
            severity,
            startOffset: write.startOffset,
            length: write.length,
          });
          continue;
        }
      }
    }

    // 2. Check if read anywhere after this assignment (or anywhere in loop / outer scope)
    const hasReadAfter = readOffsets.some((off) => off >= write.endOffset);
    if (hasReadAfter) continue;

    // Inside a loop or modifying an outer-scope variable inside a block: any read in scope counts
    if (
      (write.inLoop || (write.insideBlock && outerDeclared.has(write.name))) &&
      readOffsets.length > 0
    ) {
      continue;
    }

    ctx.report({
      code: ruleCode,
      message: `Useless assignment to variable \`${write.name}\` — remove the unused variable or prefix with \`_\`.`,
      severity,
      startOffset: write.startOffset,
      length: write.length,
    });
  }
}

export const uselessAssignmentRule: LintRule = {
  code: "Lint/UselessAssignment",
  description:
    "Flags local variable assignments inside methods or blocks whose value is never read before scope exit or reassignment.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/useless_assignment",
  nodeTypes: ["DefNode", "BlockNode", "LambdaNode"],
  check(node, ctx) {
    if (!node.body) return;

    const nodeType = node.constructor.name;
    if (nodeType === "BlockNode" || nodeType === "LambdaNode") {
      // Blocks inside a DefNode or outer block are analyzed by their enclosing scope
      const hasEnclosingScope = ctx.ancestors.some((a) => {
        const t = a.constructor.name;
        return t === "DefNode" || t === "BlockNode" || t === "LambdaNode";
      });
      if (hasEnclosingScope) return;
      const paramsNode =
        node.parameters?.constructor?.name === "BlockParametersNode"
          ? node.parameters.parameters
          : null;
      const paramNames = new Set(
        collectParameters(paramsNode).map((p) => p.name)
      );
      checkScopeBody(node.body, paramNames, ctx, this.code, this.defaultSeverity);
      return;
    }

    const paramNames = new Set(
      collectParameters(node.parameters).map((p) => p.name)
    );
    checkScopeBody(node.body, paramNames, ctx, this.code, this.defaultSeverity);
  },
};
