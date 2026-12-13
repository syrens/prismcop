import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractLiteralKey(node: any): string | null {
  if (!node) return null;
  switch (node.constructor?.name) {
    case "SymbolNode":
      return `sym:${node.unescaped?.value ?? ""}`;
    case "StringNode":
      return `str:${node.unescaped?.value ?? ""}`;
    case "IntegerNode":
      return `int:${String(node.value)}`;
    case "FloatNode":
      return `float:${String(node.value)}`;
    case "TrueNode":
      return "bool:true";
    case "FalseNode":
      return "bool:false";
    case "NilNode":
      return "nil";
    default:
      return null;
  }
}

export const duplicateHashKeyRule: LintRule = {
  code: "Lint/DuplicateHashKey",
  description: "Flags duplicate literal keys in hash literals.",
  defaultSeverity: DiagnosticSeverity.Warning,
  nodeTypes: ["HashNode", "KeywordHashNode"],
  check(node, ctx) {
    const elements = node.elements;
    if (!Array.isArray(elements) || elements.length < 2) return;

    const seen = new Set<string>();
    for (const element of elements) {
      if (element?.constructor?.name !== "AssocNode") continue;
      const key = extractLiteralKey(element.key);
      if (key === null) continue;

      if (seen.has(key)) {
        const keyText = ctx.nodeText({ location: element.key.location });
        ctx.report({
          code: this.code,
          message: `Duplicate hash key \`${keyText}\` — remove or rename the duplicate key to avoid silently overwriting earlier entries.`,
          severity: this.defaultSeverity,
          startOffset: element.key.location.startOffset,
          length: element.key.location.length,
        });
      } else {
        seen.add(key);
      }
    }
  },
};
