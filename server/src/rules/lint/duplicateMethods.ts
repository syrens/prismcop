import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const VISIBILITY_WRAPPER_CALLS = new Set([
  "private",
  "protected",
  "public",
  "private_class_method",
  "public_class_method",
  "module_function",
]);

interface MethodDefEntry {
  key: string;
  displayName: string;
  startOffset: number;
  length: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function collectScopeMethodDefs(
  node: Node,
  inSingletonClass: boolean,
  out: MethodDefEntry[]
): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const n = node as any;
  const type = node.constructor.name;

  if (type === "DefNode") {
    const rawName = typeof n.name === "string" ? n.name : "";
    if (!rawName) return;

    const isSingleton = n.receiver !== null || inSingletonClass;
    const key = isSingleton ? `.${rawName}` : `#${rawName}`;
    const startOffset = n.defKeywordLoc?.startOffset ?? n.location.startOffset;
    const endOffset = n.nameLoc
      ? n.nameLoc.startOffset + n.nameLoc.length
      : startOffset + (n.defKeywordLoc?.length ?? n.location.length);

    out.push({
      key,
      displayName: key,
      startOffset,
      length: Math.max(1, endOffset - startOffset),
    });
    return;
  }

  if (type === "SingletonClassNode") {
    if (n.body) {
      collectScopeMethodDefs(n.body, true, out);
    }
    return;
  }

  if (type === "StatementsNode") {
    for (const stmt of n.body ?? []) {
      if (stmt) collectScopeMethodDefs(stmt, inSingletonClass, out);
    }
    return;
  }

  if (
    type === "CallNode" &&
    n.receiver === null &&
    VISIBILITY_WRAPPER_CALLS.has(n.name)
  ) {
    for (const arg of n.arguments_?.arguments_ ?? []) {
      if (arg?.constructor?.name === "DefNode") {
        collectScopeMethodDefs(arg, inSingletonClass, out);
      }
    }
  }
}

export const duplicateMethodsRule: LintRule = {
  code: "Lint/DuplicateMethods",
  description:
    "Flags duplicate method definitions (separating instance vs. singleton methods) within the same class or module scope.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/duplicate_methods",
  nodeTypes: ["ClassNode", "ModuleNode"],
  check(node, ctx) {
    if (!node.body) return;

    const defs: MethodDefEntry[] = [];
    collectScopeMethodDefs(node.body, false, defs);

    const seen = new Set<string>();
    const ownerName = node.constantPath?.location
      ? ctx.nodeText({ location: node.constantPath.location }).trim()
      : String(node.name ?? "");

    for (const def of defs) {
      if (seen.has(def.key)) {
        const label = ownerName
          ? `${ownerName}${def.displayName}`
          : def.displayName;
        ctx.report({
          code: this.code,
          message: `Method \`${label}\` is defined multiple times in the same scope — remove or rename the duplicate definition.`,
          severity: this.defaultSeverity,
          startOffset: def.startOffset,
          length: def.length,
        });
      } else {
        seen.add(def.key);
      }
    }
  },
};
