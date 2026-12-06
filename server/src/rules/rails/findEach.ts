import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";
import {
  isActiveRecordReceiver,
  isVoidStatementContext,
} from "./arHelpers.js";

export const findEachRule: LintRule = {
  code: "Rails/FindEach",
  description:
    "Flags `.each` chained on ActiveRecord queries (e.g. `.all.each`, `.where(...).each`) in favor of `.find_each`.",
  defaultSeverity: DiagnosticSeverity.Warning,
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "each") return;
    if (!node.messageLoc) return;
    if (!isActiveRecordReceiver(node.receiver)) return;
    if (!isVoidStatementContext(node, ctx.ancestors)) return;

    ctx.report({
      code: this.code,
      message:
        "Use `find_each` instead of `each` on ActiveRecord relations to avoid loading all records into memory.",
      severity: this.defaultSeverity,
      startOffset: node.messageLoc.startOffset,
      length: node.messageLoc.length,
      fix: {
        startOffset: node.messageLoc.startOffset,
        endOffset: node.messageLoc.startOffset + node.messageLoc.length,
        newText: "find_each",
        safe: false,
      },
    });
  },
};
