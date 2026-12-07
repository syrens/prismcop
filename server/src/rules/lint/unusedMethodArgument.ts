import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const SCOPE_BOUNDARY_NODES = new Set([
  "DefNode",
  "ClassNode",
  "ModuleNode",
  "SingletonClassNode",
]);

const VAR_REFERENCE_NODE_TYPES = new Set([
  "LocalVariableReadNode",
  "LocalVariableOperatorWriteNode",
  "LocalVariableOrWriteNode",
  "LocalVariableAndWriteNode",
]);

export interface ExtractedParam {
  name: string;
  startOffset: number;
  length: number;
  isKeyword: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function collectParameters(paramsNode: any): ExtractedParam[] {
  if (!paramsNode) return [];
  const results: ExtractedParam[] = [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const addParam = (param: any, isKeyword = false): void => {
    if (!param) return;
    const type = param.constructor?.name;
    if (type === "MultiTargetNode") {
      for (const child of param.compactChildNodes?.() ?? []) {
        addParam(child, false);
      }
      return;
    }
    if (typeof param.name !== "string" || param.name.length === 0) return;
    const loc = param.nameLoc ?? param.location;
    if (!loc) return;
    results.push({
      name: param.name,
      startOffset: loc.startOffset,
      length: loc.length,
      isKeyword,
    });
  };

  for (const p of paramsNode.requireds ?? []) addParam(p, false);
  for (const p of paramsNode.optionals ?? []) addParam(p, false);
  if (paramsNode.rest) addParam(paramsNode.rest, false);
  for (const p of paramsNode.posts ?? []) addParam(p, false);
  for (const p of paramsNode.keywords ?? []) addParam(p, true);
  if (paramsNode.keywordRest) addParam(paramsNode.keywordRest, false);
  if (paramsNode.block) addParam(paramsNode.block, false);

  return results;
}

export function scanBodyReferences(root: Node | null | undefined): {
  referencedNames: Set<string>;
  hasForwardingSuper: boolean;
  hasDynamicBinding: boolean;
} {
  const referencedNames = new Set<string>();
  let hasForwardingSuper = false;
  let hasDynamicBinding = false;

  if (!root) {
    return { referencedNames, hasForwardingSuper, hasDynamicBinding };
  }

  const stack: Node[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const node = cur as any;
    const type = cur.constructor.name;

    if (SCOPE_BOUNDARY_NODES.has(type)) {
      continue;
    }

    if (type === "ForwardingSuperNode") {
      hasForwardingSuper = true;
    } else if (VAR_REFERENCE_NODE_TYPES.has(type) && typeof node.name === "string") {
      referencedNames.add(node.name);
    } else if (
      type === "CallNode" &&
      node.receiver === null &&
      node.arguments_ === null &&
      node.block === null &&
      (node.name === "binding" || node.name === "local_variables")
    ) {
      hasDynamicBinding = true;
    }

    const children = cur.compactChildNodes();
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) stack.push(child);
    }
  }

  return { referencedNames, hasForwardingSuper, hasDynamicBinding };
}

function isEmptyBody(body: Node | null | undefined): boolean {
  if (!body) return true;
  if (body.constructor.name === "StatementsNode") {
    const stmts = (body as unknown as { body?: Node[] }).body;
    return !Array.isArray(stmts) || stmts.length === 0;
  }
  return false;
}

export const unusedMethodArgumentRule: LintRule = {
  code: "Lint/UnusedMethodArgument",
  description:
    "Flags method parameters that are never referenced in the method body and prefixes `_` safely.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/unused_method_argument",
  nodeTypes: ["DefNode"],
  check(node, ctx) {
    if (!node.parameters || isEmptyBody(node.body)) return;

    const params = collectParameters(node.parameters);
    if (params.length === 0) return;

    const { referencedNames, hasForwardingSuper, hasDynamicBinding } =
      scanBodyReferences(node.body);

    if (hasForwardingSuper || hasDynamicBinding) return;

    // Also collect references used inside optional parameter default values (e.g. `def f(a, b = a)`)
    const defaultRefs = scanBodyReferences(node.parameters);
    for (const ref of defaultRefs.referencedNames) {
      referencedNames.add(ref);
    }

    for (const param of params) {
      if (param.name.startsWith("_")) continue;
      if (referencedNames.has(param.name)) continue;

      ctx.report({
        code: this.code,
        message: `Unused method argument - \`${param.name}\`. If it's necessary, use \`_\` or \`_${param.name}\` as an argument name to indicate that it won't be used.`,
        severity: this.defaultSeverity,
        startOffset: param.startOffset,
        length: param.length,
        fix: {
          startOffset: param.startOffset,
          endOffset: param.startOffset,
          newText: "_",
          // Renaming keyword parameters changes the public method signature (`foo(a: 1)`)
          safe: !param.isKeyword,
        },
      });
    }
  },
};
