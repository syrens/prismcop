import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const OUTPUT_METHODS = new Set(["puts", "p", "pp", "print"]);

export const outputRule: LintRule = {
  code: "Rails/Output",
  description:
    "Flags `puts`, `p`, `pp`, and `print` calls inside `app/` files (quick-fix: `Rails.logger.info`).",
  defaultSeverity: DiagnosticSeverity.Warning,
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (!ctx.relativePath.startsWith("app/")) return;
    if (node.receiver !== null) return;
    if (node.block !== null) return;
    if (!OUTPUT_METHODS.has(node.name)) return;
    if (!node.messageLoc) return;

    const args = node.arguments_?.arguments_;
    if (!Array.isArray(args) || args.length < 1) return;

    ctx.report({
      code: this.code,
      message: `Do not write to stdout with \`${node.name}\` in \`app/\`; use \`Rails.logger.info\` instead.`,
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
      fix:
        args.length === 1
          ? {
              startOffset: node.messageLoc.startOffset,
              endOffset: node.messageLoc.startOffset + node.messageLoc.length,
              newText: "Rails.logger.info",
              safe: false,
            }
          : undefined,
    });
  },
};
