import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { FixEdit, LintRule } from "../../types.js";

const EXISTENCE_METHODS = new Set(["exists?", "any?", "present?"]);

const SAFE_EXISTS_SINGLE_ARG_TYPES = new Set([
  "KeywordHashNode",
  "HashNode",
  "ArrayNode",
]);

export const whereExistsRule: LintRule = {
  code: "Rails/WhereExists",
  description:
    "Flags `.where(...).exists?`, `.where(...).any?`, and `.where(...).present?` in favor of `.exists?(...)`.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "rails/where_exists",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (!EXISTENCE_METHODS.has(node.name)) return;
    if (node.arguments_ !== null || node.block !== null) return;
    if (!node.callOperatorLoc) return;
    if (ctx.nodeText({ location: node.callOperatorLoc }) !== ".") return;

    const inner = node.receiver;
    if (inner?.constructor?.name !== "CallNode") return;
    if (inner.name !== "where") return;
    if (inner.receiver === null || inner.block !== null) return;
    if (!inner.messageLoc || !inner.arguments_) return;

    const whereArgs = inner.arguments_.arguments_;
    if (!Array.isArray(whereArgs) || whereArgs.length === 0) return;

    const startOffset = inner.messageLoc.startOffset;
    const innerMsgEnd = startOffset + inner.messageLoc.length;
    const innerEnd = inner.location.startOffset + inner.location.length;
    const outerEnd = node.location.startOffset + node.location.length;

    const isExactExists = node.name === "exists?";
    let fix: FixEdit | undefined;

    if (
      whereArgs.length === 1 &&
      SAFE_EXISTS_SINGLE_ARG_TYPES.has(whereArgs[0]?.constructor?.name)
    ) {
      // Only Hash/KeywordHash/Array single args share identical semantics in ActiveRecord#exists?
      const argsSuffix = ctx.nodeText({
        location: { startOffset: innerMsgEnd, length: innerEnd - innerMsgEnd },
      });
      fix = {
        startOffset,
        endOffset: outerEnd,
        newText: `exists?${argsSuffix}`,
        safe: isExactExists,
      };
    } else if (
      whereArgs.length > 1 &&
      whereArgs[0]?.constructor?.name === "StringNode" &&
      whereArgs[0]?.location &&
      whereArgs[whereArgs.length - 1]?.location
    ) {
      // Multi-arg SQL templates (`where("age > ?", 18)`) must be wrapped in an Array for `exists?([...])`
      const firstLoc = whereArgs[0].location;
      const lastLoc = whereArgs[whereArgs.length - 1].location;
      const rawArgs = ctx.nodeText({
        location: {
          startOffset: firstLoc.startOffset,
          length: lastLoc.startOffset + lastLoc.length - firstLoc.startOffset,
        },
      });
      fix = {
        startOffset,
        endOffset: outerEnd,
        newText: `exists?([${rawArgs}])`,
        safe: false,
      };
    }

    ctx.report({
      code: this.code,
      message: `Use \`exists?(...)\` instead of \`where(...).${node.name}\` to run a lightweight \`SELECT 1\` query.`,
      severity: this.defaultSeverity,
      startOffset,
      length: outerEnd - startOffset,
      ...(fix ? { fix } : {}),
    });
  },
};
