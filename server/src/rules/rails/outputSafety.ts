import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const outputSafetyRule: LintRule = {
  code: "Rails/OutputSafety",
  description:
    "Flags `.html_safe` and `raw(...)` calls which bypass Rails HTML escaping and risk XSS vulnerabilities.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "rails/output_safety",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    const isHtmlSafe = node.name === "html_safe" && node.receiver !== null;
    const isRaw =
      node.name === "raw" &&
      node.receiver === null &&
      (node.arguments_?.arguments_?.length ?? 0) >= 1;

    if (!isHtmlSafe && !isRaw) return;

    const loc = node.messageLoc ?? node.location;
    ctx.report({
      code: this.code,
      message:
        "Avoid `.html_safe` and `raw`; use `sanitize` or `safe_join` to prevent Cross-Site Scripting (XSS) vulnerabilities.",
      severity: this.defaultSeverity,
      startOffset: loc.startOffset,
      length: loc.length,
    });
  },
};
