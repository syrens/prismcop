import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintContext, LintRule } from "../../types.js";

const ASSOCIATION_METHODS = new Set([
  "has_many",
  "has_one",
  "belongs_to",
  "has_and_belongs_to_many",
]);

const NESTED_SCOPE_NODES = new Set([
  "ClassNode",
  "ModuleNode",
  "SingletonClassNode",
  "DefNode",
]);

const ANONYMOUS_CLASS_BUILDERS = new Set([
  "Class",
  "Module",
  "Struct",
  "Data",
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isAnonymousClassBuilderCall(call: any): boolean {
  if (!call.block) return false;
  if (call.name !== "new" && call.name !== "define") return false;
  const recv = call.receiver;
  if (!recv) return false;
  const rType = recv.constructor?.name;
  if (rType === "ConstantReadNode") {
    return ANONYMOUS_CLASS_BUILDERS.has(String(recv.name ?? ""));
  }
  if (rType === "ConstantPathNode" && recv.parent === null) {
    return ANONYMOUS_CLASS_BUILDERS.has(String(recv.name ?? ""));
  }
  return false;
}

function byteOffsetToOneBasedLine(buffer: Buffer, offset: number): number {
  let line = 1;
  const end = Math.min(offset, buffer.length);
  for (let i = 0; i < end; i++) {
    if (buffer[i] === 0x0a) line++;
  }
  return line;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isActiveRecordSubclass(node: any, ctx: LintContext): boolean {
  if (node.constructor?.name !== "ClassNode" || !node.superclass?.location) {
    return false;
  }
  const supText = ctx
    .nodeText({ location: node.superclass.location })
    .replace(/\s+/g, "")
    .replace(/^::/, "");
  return supText === "ApplicationRecord" || supText === "ActiveRecord::Base";
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readAssocName(arg: any): string | null {
  if (!arg) return null;
  const type = arg.constructor?.name;
  if (type === "SymbolNode" || type === "StringNode") {
    const val = arg.unescaped?.value;
    return typeof val === "string" && val.length > 0 ? val : null;
  }
  return null;
}

export const duplicateAssociationRule: LintRule = {
  code: "Rails/DuplicateAssociation",
  description:
    "Flags duplicate ActiveRecord association declarations with the same name in a model class/module.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "rails/duplicate_association",
  nodeTypes: ["ClassNode", "ModuleNode"],
  check(node, ctx) {
    if (!node.body) return;

    const rel = ctx.relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
    const inModelsDir = rel.startsWith("app/models/");
    if (!inModelsDir && !isActiveRecordSubclass(node, ctx)) {
      return;
    }

    const walkDirect = (cur: Node, seen: Map<string, number>): void => {
      const type = cur.constructor.name;
      if (NESTED_SCOPE_NODES.has(type)) {
        return;
      }

      const mergeBranchMaps = (
        branchMaps: readonly Map<string, number>[]
      ): void => {
        for (const bm of branchMaps) {
          for (const [k, line] of bm) {
            const existing = seen.get(k);
            if (existing === undefined || line < existing) {
              seen.set(k, line);
            }
          }
        }
      };

      // M3 + VM1: Isolate mutually exclusive conditional branches (`if`/`elsif`/`else`,
      // `unless`/`else`, `case`/`when`/`in`/`else`) from each other, then union their
      // declarations back into `seen` so subsequent statements after the block are checked.
      if (type === "IfNode") {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let branch: any = cur;
        let guard = 0;
        const branchMaps: Map<string, number>[] = [];
        while (branch && guard < 128) {
          guard++;
          const bType = branch.constructor?.name;
          if (bType === "IfNode") {
            if (branch.statements) {
              const bSeen = new Map(seen);
              walkDirect(branch.statements, bSeen);
              branchMaps.push(bSeen);
            }
            branch = branch.subsequent;
          } else if (bType === "ElseNode") {
            if (branch.statements) {
              const bSeen = new Map(seen);
              walkDirect(branch.statements, bSeen);
              branchMaps.push(bSeen);
            }
            break;
          } else {
            break;
          }
        }
        mergeBranchMaps(branchMaps);
        return;
      }

      if (type === "UnlessNode") {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const u = cur as any;
        const branchMaps: Map<string, number>[] = [];
        if (u.statements) {
          const bSeen = new Map(seen);
          walkDirect(u.statements, bSeen);
          branchMaps.push(bSeen);
        }
        if (u.elseClause?.statements) {
          const bSeen = new Map(seen);
          walkDirect(u.elseClause.statements, bSeen);
          branchMaps.push(bSeen);
        }
        mergeBranchMaps(branchMaps);
        return;
      }

      if (type === "CaseNode" || type === "CaseMatchNode") {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const c = cur as any;
        const branchMaps: Map<string, number>[] = [];
        for (const cond of c.conditions ?? []) {
          if (cond?.statements) {
            const bSeen = new Map(seen);
            walkDirect(cond.statements, bSeen);
            branchMaps.push(bSeen);
          }
        }
        if (c.elseClause?.statements) {
          const bSeen = new Map(seen);
          walkDirect(c.elseClause.statements, bSeen);
          branchMaps.push(bSeen);
        }
        mergeBranchMaps(branchMaps);
        return;
      }

      if (type === "CallNode") {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const call = cur as any;
        if (isAnonymousClassBuilderCall(call)) {
          return;
        }
        if (
          call.receiver === null &&
          typeof call.name === "string" &&
          ASSOCIATION_METHODS.has(call.name)
        ) {
          const args = call.arguments_?.arguments_;
          if (Array.isArray(args) && args.length > 0) {
            const assocName = readAssocName(args[0]);
            if (assocName) {
              const lineNum = byteOffsetToOneBasedLine(
                ctx.buffer,
                call.location.startOffset
              );
              const firstLine = seen.get(assocName);
              if (firstLine !== undefined) {
                ctx.report({
                  code: this.code,
                  message: `Duplicate association \`:${assocName}\` — later declaration silently overrides the earlier one on line ${firstLine}; merge or remove one.`,
                  severity: this.defaultSeverity,
                  startOffset: call.location.startOffset,
                  length: call.location.length,
                });
              } else {
                seen.set(assocName, lineNum);
              }
            }
          }
          return;
        }
      }

      for (const child of cur.compactChildNodes()) {
        if (child) walkDirect(child, seen);
      }
    };

    walkDirect(node.body, new Map<string, number>());
  },
};
