import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const LOCAL_WRITE_NODES = new Set([
  "LocalVariableWriteNode",
  "LocalVariableOrWriteNode",
  "LocalVariableAndWriteNode",
  "LocalVariableOperatorWriteNode",
  "LocalVariableTargetNode",
]);

const HARD_SCOPE_NODES = new Set([
  "DefNode",
  "ClassNode",
  "ModuleNode",
  "SingletonClassNode",
  "ProgramNode",
]);

const SPEC_OR_ATTR_HELPERS = new Set([
  "let",
  "let!",
  "subject",
  "attr_reader",
  "attr_accessor",
  "helper_method",
  "alias_method",
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readSymbolOrString(node: any): string | null {
  if (!node) return null;
  const type = node.constructor?.name;
  if (type === "SymbolNode" || type === "StringNode") {
    const val = node.unescaped?.value;
    return typeof val === "string" ? val : null;
  }
  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function paramsContainName(paramsHolder: any, targetName: string): boolean {
  if (!paramsHolder) return false;
  const inner =
    paramsHolder.constructor?.name === "BlockParametersNode"
      ? paramsHolder.parameters
      : paramsHolder;

  const checkNode = (n: Node | null | undefined): boolean => {
    if (!n) return false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const anyN = n as any;
    if (anyN.constructor?.name === "MultiTargetNode") {
      return (anyN.compactChildNodes?.() ?? []).some(checkNode);
    }
    return anyN.name === targetName;
  };

  if (inner) {
    for (const list of [
      inner.requireds,
      inner.optionals,
      inner.posts,
      inner.keywords,
    ]) {
      if (Array.isArray(list) && list.some(checkNode)) return true;
    }
    if (checkNode(inner.rest)) return true;
    if (checkNode(inner.keywordRest)) return true;
    if (checkNode(inner.block)) return true;
  }

  if (
    paramsHolder.constructor?.name === "BlockParametersNode" &&
    Array.isArray(paramsHolder.locals) &&
    paramsHolder.locals.some(checkNode)
  ) {
    return true;
  }

  return false;
}

/**
 * Checks whether `targetName` is assigned as a local variable directly within
 * `scopeNode` before `beforeOffset` (stopping at nested hard scope boundaries
 * `def`/`class`/`module` and child `BlockNode`/`LambdaNode` scopes; `ForNode`
 * is still traversed because Ruby `for` leaks locals into the enclosing scope).
 */
function scopeDefinesLocal(
  scopeNode: Node,
  targetName: string,
  beforeOffset: number
): boolean {
  const stack: Node[] = [];
  for (const child of scopeNode.compactChildNodes()) {
    if (child) stack.push(child);
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const type = cur.constructor.name;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const anyCur = cur as any;
    if (
      HARD_SCOPE_NODES.has(type) ||
      type === "BlockNode" ||
      type === "LambdaNode"
    ) {
      continue;
    }
    if (
      LOCAL_WRITE_NODES.has(type) &&
      anyCur.name === targetName &&
      cur.location.startOffset < beforeOffset
    ) {
      return true;
    }
    for (const child of cur.compactChildNodes()) {
      if (child) stack.push(child);
    }
  }
  return false;
}

/**
 * Checks whether a class/module/program/describe-block scope defines a method
 * `def it` or DSL helper (`let(:it)`, `let!(:it)`, `subject(:it)`, `attr_reader :it`,
 * `attr_accessor :it`, `helper_method :it`, `alias_method :it, ...`).
 */
function containerDefinesHelper(container: Node, targetName: string): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const body = (container as any).body;
  if (!body) return false;

  const stmts: Node[] =
    body.constructor?.name === "StatementsNode" && Array.isArray(body.body)
      ? body.body
      : [body];

  for (const stmt of stmts) {
    if (!stmt) continue;
    const type = stmt.constructor.name;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = stmt as any;

    if (type === "DefNode" && s.name === targetName) {
      return true;
    }

    if (
      type === "CallNode" &&
      s.receiver === null &&
      typeof s.name === "string" &&
      SPEC_OR_ATTR_HELPERS.has(s.name)
    ) {
      const args: unknown[] = Array.isArray(s.arguments_?.arguments_)
        ? s.arguments_.arguments_
        : [];
      if (
        s.name === "attr_reader" ||
        s.name === "attr_accessor" ||
        s.name === "helper_method"
      ) {
        if (args.some((a) => readSymbolOrString(a) === targetName)) {
          return true;
        }
      } else if (args.length > 0 && readSymbolOrString(args[0]) === targetName) {
        return true;
      }
    }

    // Descend through `BeginNode` / `StatementsNode` inside container bodies
    if (type === "BeginNode" && s.statements) {
      if (containerDefinesHelper({ body: s.statements } as unknown as Node, targetName)) {
        return true;
      }
    }
  }
  return false;
}

export const itBlockParameterRule: LintRule = {
  code: "SyntaxCompat/ItBlockParameter",
  description:
    "Flags Ruby 3.4+ implicit `it` block parameter usage on Ruby <= 3.3 (including Prism's `version: \"3.3\"` `CallNode(\"it\")` parse path).",
  defaultSeverity: DiagnosticSeverity.Error,
  maxRubyVersion: { major: 3, minor: 3 },
  nodeTypes: ["ItParametersNode", "CallNode"],
  check(node, ctx) {
    // 1. Direct `ItParametersNode` path (e.g., when parsed under Ruby 3.4+ grammar)
    if (node.constructor.name === "ItParametersNode") {
      ctx.report({
        code: this.code,
        message:
          "Implicit `it` block parameter requires Ruby 3.4+ — declare an explicit block parameter (e.g., `{ |item| ... }`).",
        severity: this.defaultSeverity,
        startOffset: node.location.startOffset,
        length: node.location.length,
      });
      return;
    }

    // 2. Prism `version: "3.3"` fallback path: receiverless, argless `CallNode("it")`
    if (node.name !== "it") return;
    if (node.receiver !== null) return;
    if (node.arguments_ !== null) return;
    if (node.block !== null) return;
    if (node.openingLoc !== null && node.openingLoc !== undefined) return;

    // Locate nearest enclosing `BlockNode` or `LambdaNode` before a hard boundary
    let enclosingBlockIdx = -1;
    for (let i = ctx.ancestors.length - 1; i >= 0; i--) {
      const anc = ctx.ancestors[i]!;
      const type = anc.constructor.name;
      if (type === "BlockNode" || type === "LambdaNode") {
        enclosingBlockIdx = i;
        break;
      }
      if (
        type === "DefNode" ||
        type === "ClassNode" ||
        type === "ModuleNode" ||
        type === "SingletonClassNode"
      ) {
        return;
      }
    }
    if (enclosingBlockIdx < 0) return;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const enclosingBlock = ctx.ancestors[enclosingBlockIdx] as any;
    // Skip blocks/lambdas with explicit parameters (`{ |x| ... }`, `{ || ... }`) or `_1`
    if (enclosingBlock.parameters !== null) return;

    // Check enclosing scopes for local variables, params, `def it`, or spec/DSL helpers named `it`
    let hitHardBoundary = false;
    for (let i = enclosingBlockIdx - 1; i >= 0; i--) {
      const anc = ctx.ancestors[i]!;
      const type = anc.constructor.name;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const anyAnc = anc as any;

      if (!hitHardBoundary) {
        if (
          (type === "BlockNode" || type === "LambdaNode" || type === "DefNode") &&
          paramsContainName(anyAnc.parameters, "it")
        ) {
          return;
        }
        if (
          (type === "BlockNode" ||
            type === "LambdaNode" ||
            type === "DefNode" ||
            type === "ProgramNode") &&
          scopeDefinesLocal(anc, "it", node.location.startOffset)
        ) {
          return;
        }
      }

      if (
        type === "BlockNode" ||
        type === "ClassNode" ||
        type === "ModuleNode" ||
        type === "SingletonClassNode" ||
        type === "ProgramNode"
      ) {
        if (containerDefinesHelper(anc, "it")) {
          return;
        }
      }

      if (
        type === "DefNode" ||
        type === "ClassNode" ||
        type === "ModuleNode" ||
        type === "SingletonClassNode"
      ) {
        hitHardBoundary = true;
      }
    }

    ctx.report({
      code: this.code,
      message:
        "Implicit `it` block parameter requires Ruby 3.4+ — declare an explicit block parameter (e.g., `{ |item| ... }`).",
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
