import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const redundantReturnRule: LintRule = {
  code: "Style/RedundantReturn",
  description:
    "Flags redundant `return` keywords on the final single-value expression of a method body.",
  defaultSeverity: DiagnosticSeverity.Information,
  nodeTypes: ["DefNode"],
  check(node, ctx) {
    if (node.equalLoc) return;
    if (node.body?.constructor?.name !== "StatementsNode") return;

    const stmts = node.body.body;
    if (!Array.isArray(stmts) || stmts.length === 0) return;

    const lastStmt = stmts[stmts.length - 1];
    if (lastStmt?.constructor?.name !== "ReturnNode") return;

    const args = lastStmt.arguments_?.arguments_;
    if (!Array.isArray(args) || args.length !== 1) return;

    const arg = args[0];
    const argType = arg?.constructor?.name;
    // Do not strip `return` from splats (`return *arr`) or unbraced keyword hashes (`return a: 1`)
    if (argType === "SplatNode" || argType === "KeywordHashNode") return;

    const exprText = ctx.nodeText({ location: arg.location });
    const keywordLoc = lastStmt.keywordLoc ?? lastStmt.location;

    ctx.report({
      code: this.code,
      message:
        "Redundant `return` — Ruby implicitly returns the last evaluated expression; remove `return`.",
      severity: this.defaultSeverity,
      startOffset: keywordLoc.startOffset,
      length: keywordLoc.length,
      fix: {
        startOffset: lastStmt.location.startOffset,
        endOffset: lastStmt.location.startOffset + lastStmt.location.length,
        newText: exprText,
        safe: true,
      },
    });
  },
};
