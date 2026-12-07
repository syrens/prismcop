import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const guardClauseRule: LintRule = {
  code: "Style/GuardClause",
  description:
    "Flags methods whose entire body is wrapped in a single `if` or `unless` block without an `else` branch.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "style/guard_clause",
  nodeTypes: ["DefNode"],
  check(node, ctx) {
    // Skip endless methods (`def foo = bar`)
    if (node.equalLoc) return;

    const body = node.body;
    if (body?.constructor?.name !== "StatementsNode") return;
    if (!Array.isArray(body.body) || body.body.length !== 1) return;

    const sole = body.body[0];
    const type = sole?.constructor?.name;
    if (type !== "IfNode" && type !== "UnlessNode") return;

    // Must be a block `if ... end` / `unless ... end` (not ternary or postfix modifier)
    if (!sole.endKeywordLoc) return;
    // Must not have an `else` or `elsif` branch
    const hasElseBranch =
      type === "IfNode"
        ? sole.subsequent !== null && sole.subsequent !== undefined
        : sole.elseClause !== null && sole.elseClause !== undefined;
    if (hasElseBranch) return;
    // Must have a non-empty conditional body
    if (!Array.isArray(sole.statements?.body) || sole.statements.body.length === 0) {
      return;
    }

    const keywordLoc =
      type === "IfNode" ? sole.ifKeywordLoc : sole.unlessKeywordLoc;
    if (!keywordLoc) return;

    // Require multi-line conditional block (skip compact one-line `if x; y; end`)
    const conditionalSlice = ctx.nodeText({ location: sole.location });
    if (!conditionalSlice.includes("\n")) return;

    const guardKeyword = type === "IfNode" ? "unless" : "if";
    ctx.report({
      code: this.code,
      message: `Use a guard clause (\`return ${guardKeyword} ...\`) instead of wrapping the entire method body in a conditional.`,
      severity: this.defaultSeverity,
      startOffset: keywordLoc.startOffset,
      length: keywordLoc.length,
    });
  },
};
