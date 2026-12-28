import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const anonymousBlockForwardingRule: LintRule = {
  code: "SyntaxCompat/AnonymousBlockForwarding",
  description:
    "Flags anonymous block forwarding (`def m(&)` / `foo(&)`) introduced in Ruby 3.1.",
  defaultSeverity: DiagnosticSeverity.Error,
  maxRubyVersion: { major: 3, minor: 0 },
  nodeTypes: ["BlockParameterNode", "BlockArgumentNode"],
  check(node, ctx) {
    const type = node.constructor.name;
    if (type === "BlockParameterNode") {
      if (node.name !== null) return;
    } else if (type === "BlockArgumentNode") {
      if (node.expression !== null) return;
    } else {
      return;
    }

    ctx.report({
      code: this.code,
      message:
        "Anonymous block forwarding (`&`) requires Ruby 3.1+ — name the block parameter explicitly (e.g., `def m(&block)` / `foo(&block)`).",
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
