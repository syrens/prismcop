import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const hashValueOmissionRule: LintRule = {
  code: "SyntaxCompat/HashValueOmission",
  description:
    "Flags hash value omission (`{ user: }`) introduced in Ruby 3.1, with quick-fix.",
  defaultSeverity: DiagnosticSeverity.Error,
  maxRubyVersion: { major: 3, minor: 0 },
  nodeTypes: ["AssocNode"],
  check(node, ctx) {
    if (node.value?.constructor?.name !== "ImplicitNode") return;

    // Key-only entries inside `in { name: }` pattern matching are valid since Ruby 2.7
    const parent = ctx.ancestors[ctx.ancestors.length - 1];
    if (parent?.constructor?.name === "HashPatternNode") return;

    const keyNode = node.key;
    const keyName =
      keyNode?.unescaped?.value ??
      ctx.nodeText({ location: keyNode.location }).replace(/:$/, "");

    const insertAt = keyNode.location.startOffset + keyNode.location.length;

    ctx.report({
      code: this.code,
      message: `Hash value omission \`${keyName}:\` requires Ruby 3.1+ (use \`${keyName}: ${keyName}\`).`,
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
      fix: {
        startOffset: insertAt,
        endOffset: insertAt,
        newText: ` ${keyName}`,
        safe: true,
      },
    });
  },
};
