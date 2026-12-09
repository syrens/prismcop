import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";
import { collectParameters } from "./unusedMethodArgument.js";

const LOCAL_ASSIGN_NODES = new Set([
  "LocalVariableWriteNode",
  "LocalVariableTargetNode",
  "LocalVariableOperatorWriteNode",
  "LocalVariableOrWriteNode",
  "LocalVariableAndWriteNode",
]);

export const shadowingOuterLocalVariableRule: LintRule = {
  code: "Lint/ShadowingOuterLocalVariable",
  description:
    "Flags block parameters that shadow an outer local variable in the enclosing scope.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/shadowing_outer_local_variable",
  nodeTypes: ["ProgramNode"],
  check(programNode, ctx) {
    const walk = (node: Node, outerVars: Set<string>): void => {
      const type = node.constructor.name;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const n = node as any;

      // Hard Ruby scope boundaries start a fresh local variable scope
      if (
        type === "ClassNode" ||
        type === "ModuleNode" ||
        type === "SingletonClassNode"
      ) {
        if (type === "ClassNode" && n.superclass) {
          walk(n.superclass, outerVars);
        }
        if (type === "SingletonClassNode" && n.expression) {
          walk(n.expression, outerVars);
        }
        if (n.body) {
          walk(n.body, new Set());
        }
        return;
      }

      if (type === "DefNode") {
        if (n.receiver) {
          walk(n.receiver, outerVars);
        }
        const defScope = new Set<string>();
        if (n.parameters) {
          for (const p of collectParameters(n.parameters)) {
            defScope.add(p.name);
          }
          walk(n.parameters, defScope);
        }
        if (n.body) {
          walk(n.body, defScope);
        }
        return;
      }

      if (type === "BlockNode" || type === "LambdaNode") {
        const blockScope = new Set<string>(outerVars);
        const blockParams = n.parameters;

        if (blockParams?.constructor?.name === "BlockParametersNode") {
          // Walk parameter default value expressions in outer scope first
          if (blockParams.parameters) {
            for (const opt of blockParams.parameters.optionals ?? []) {
              if (opt?.value) {
                walk(opt.value, outerVars);
              }
            }
            for (const kw of blockParams.parameters.keywords ?? []) {
              if (
                kw?.constructor?.name === "OptionalKeywordParameterNode" &&
                kw?.value
              ) {
                walk(kw.value, outerVars);
              }
            }
            for (const p of collectParameters(blockParams.parameters)) {
              if (!p.name.startsWith("_") && outerVars.has(p.name)) {
                ctx.report({
                  code: this.code,
                  message: `Shadowing outer local variable - \`${p.name}\`. Rename the block parameter to avoid confusion.`,
                  severity: this.defaultSeverity,
                  startOffset: p.startOffset,
                  length: p.length,
                });
              }
              blockScope.add(p.name);
            }
          }
          for (const localNode of blockParams.locals ?? []) {
            if (
              typeof localNode?.name === "string" &&
              localNode.name.length > 0
            ) {
              const loc = localNode.location;
              if (
                !localNode.name.startsWith("_") &&
                outerVars.has(localNode.name) &&
                loc
              ) {
                ctx.report({
                  code: this.code,
                  message: `Shadowing outer local variable - \`${localNode.name}\`. Rename the block-local variable to avoid confusion.`,
                  severity: this.defaultSeverity,
                  startOffset: loc.startOffset,
                  length: loc.length,
                });
              }
              blockScope.add(localNode.name);
            }
          }
        }

        if (n.body) {
          walk(n.body, blockScope);
        }
        return;
      }

      if (LOCAL_ASSIGN_NODES.has(type)) {
        if (n.value) {
          walk(n.value, outerVars);
        }
        if (typeof n.name === "string" && n.name.length > 0) {
          outerVars.add(n.name);
        }
        return;
      }

      for (const child of node.compactChildNodes()) {
        if (child) {
          walk(child, outerVars);
        }
      }
    };

    walk(programNode, new Set());
  },
};
