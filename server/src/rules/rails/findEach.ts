import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { FixEdit, LintRule } from "../../types.js";
import {
  isActiveRecordReceiver,
  isVoidStatementContext,
} from "./arHelpers.js";

export const findEachRule: LintRule = {
  code: "Rails/FindEach",
  description:
    "Flags `.each` chained on ActiveRecord queries (e.g. `.all.each`, `.where(...).each`) in favor of `.find_each`.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "rails/find_each",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "each") return;
    if (node.arguments_ !== null || node.block === null) return;
    if (!node.messageLoc) return;
    if (!isActiveRecordReceiver(node.receiver)) return;
    if (!isVoidStatementContext(node, ctx.ancestors)) return;

    const receiver = node.receiver;
    const isDirectAll =
      receiver.name === "all" &&
      receiver.arguments_ === null &&
      receiver.block === null &&
      receiver.messageLoc !== null;

    let startOffset = node.messageLoc.startOffset;
    const endOffset = node.messageLoc.startOffset + node.messageLoc.length;
    let fix: FixEdit;

    if (isDirectAll) {
      startOffset = receiver.messageLoc.startOffset;
      fix = {
        startOffset,
        endOffset,
        newText: "find_each",
        safe: true,
      };
    } else {
      fix = {
        startOffset,
        endOffset,
        newText: "find_each",
        safe: false,
      };
    }

    ctx.report({
      code: this.code,
      message:
        "Use `find_each` instead of `each` to load records in batches and prevent memory spikes.",
      severity: this.defaultSeverity,
      startOffset,
      length: endOffset - startOffset,
      fix,
    });
  },
};
