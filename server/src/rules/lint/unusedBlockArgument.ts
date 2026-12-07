import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";
import { collectParameters, scanBodyReferences } from "./unusedMethodArgument.js";

function isEmptyBody(body: Node | null | undefined): boolean {
  if (!body) return true;
  if (body.constructor.name === "StatementsNode") {
    const stmts = (body as unknown as { body?: Node[] }).body;
    return !Array.isArray(stmts) || stmts.length === 0;
  }
  return false;
}

export const unusedBlockArgumentRule: LintRule = {
  code: "Lint/UnusedBlockArgument",
  description:
    "Flags block parameters (`|x|`) that are never referenced in the block body and prefixes `_` safely.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/unused_block_argument",
  nodeTypes: ["BlockNode", "LambdaNode"],
  check(node, ctx) {
    if (isEmptyBody(node.body)) return;

    const blockParams = node.parameters;
    if (blockParams?.constructor?.name !== "BlockParametersNode") return;
    if (!blockParams.parameters) return;

    const params = collectParameters(blockParams.parameters);
    if (params.length === 0) return;

    const { referencedNames, hasDynamicBinding } = scanBodyReferences(node.body);
    if (hasDynamicBinding) return;

    const defaultRefs = scanBodyReferences(blockParams.parameters);
    for (const ref of defaultRefs.referencedNames) {
      referencedNames.add(ref);
    }

    for (const param of params) {
      if (param.name.startsWith("_")) continue;
      if (referencedNames.has(param.name)) continue;

      ctx.report({
        code: this.code,
        message: `Unused block argument - \`${param.name}\`. Prefix with \`_\` if it is intentionally unused.`,
        severity: this.defaultSeverity,
        startOffset: param.startOffset,
        length: param.length,
        fix: {
          startOffset: param.startOffset,
          endOffset: param.startOffset,
          newText: "_",
          safe: !param.isKeyword,
        },
      });
    }
  },
};
