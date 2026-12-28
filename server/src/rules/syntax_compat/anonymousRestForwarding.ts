import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const anonymousRestForwardingRule: LintRule = {
  code: "SyntaxCompat/AnonymousRestForwarding",
  description:
    "Flags anonymous positional/keyword forwarding (`foo(*)` / `foo(**)` / `foo(a: 1, **)`) introduced in Ruby 3.2.",
  defaultSeverity: DiagnosticSeverity.Error,
  maxRubyVersion: { major: 3, minor: 1 },
  nodeTypes: ["SplatNode", "AssocSplatNode"],
  check(node, ctx) {
    const type = node.constructor.name;
    const parent = ctx.ancestors[ctx.ancestors.length - 1];
    const grandparent = ctx.ancestors[ctx.ancestors.length - 2];

    let kind: "*" | "**";
    if (type === "SplatNode") {
      if (node.expression !== null) return;
      if (parent?.constructor?.name !== "ArgumentsNode") return;
      kind = "*";
    } else if (type === "AssocSplatNode") {
      if (node.value !== null) return;
      const directInArgs = parent?.constructor?.name === "ArgumentsNode";
      const inKeywordHashInArgs =
        parent?.constructor?.name === "KeywordHashNode" &&
        grandparent?.constructor?.name === "ArgumentsNode";
      if (!directInArgs && !inKeywordHashInArgs) return;
      kind = "**";
    } else {
      return;
    }

    ctx.report({
      code: this.code,
      message: `Anonymous \`${kind}\` forwarding requires Ruby 3.2+ — name the parameter explicitly (e.g., \`*args\` / \`**kwargs\`).`,
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
