import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const numberedParametersRule: LintRule = {
  code: "SyntaxCompat/NumberedParameters",
  description:
    "Flags numbered block parameters (_1.._9) introduced in Ruby 2.7.",
  defaultSeverity: DiagnosticSeverity.Error,
  maxRubyVersion: { major: 2, minor: 6 },
  nodeTypes: ["NumberedParametersNode"],
  check(node, ctx) {
    // Report on the enclosing BlockNode / LambdaNode if available for clearer highlighting
    const parent = ctx.ancestors[ctx.ancestors.length - 1];
    const loc = parent?.location ?? node.location;

    ctx.report({
      code: this.code,
      message:
        "Numbered block parameters (`_1`..`_9`) require Ruby 2.7+ (incompatible with target Ruby version).",
      severity: this.defaultSeverity,
      startOffset: loc.startOffset,
      length: loc.length,
    });
  },
};
