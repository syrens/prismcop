import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const ruby2KeywordsRule: LintRule = {
  code: "Lint/Ruby2Keywords",
  description:
    "Flags `ruby2_keywords` calls on Ruby >= 3.0 (deprecated in Ruby 4.1 and scheduled for removal in Ruby 4.4).",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/ruby2_keywords",
  minRubyVersion: { major: 3, minor: 0 },
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "ruby2_keywords") return;
    if (
      node.receiver !== null &&
      node.receiver.constructor?.name !== "SelfNode"
    ) {
      return;
    }
    const args = node.arguments_?.arguments_;
    if (!Array.isArray(args) || args.length === 0) return;

    ctx.report({
      code: this.code,
      message:
        "Avoid `ruby2_keywords` on Ruby 3+ — deprecated in Ruby 4.1 and planned for removal in Ruby 4.4. Use explicit `...` forwarding or `(*args, **kwargs)` instead.",
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
