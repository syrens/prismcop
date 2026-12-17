import { DiagnosticSeverity } from "vscode-languageserver/node";
import { isRailsContext } from "../../config.js";
import type { FixEdit, LintRule } from "../../types.js";

const TARGET_METHODS = new Set(["first", "take"]);
const ORDERING_METHODS = new Set(["order", "reorder"]);

const SAFE_WHERE_ARG_TYPES = new Set([
  "KeywordHashNode",
  "HashNode",
  "StringNode",
  "InterpolatedStringNode",
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function chainHasOrdering(receiver: any): boolean {
  let cur = receiver;
  let guard = 0;
  while (cur && cur.constructor?.name === "CallNode" && guard < 32) {
    guard++;
    if (ORDERING_METHODS.has(cur.name)) {
      return true;
    }
    cur = cur.receiver;
  }
  return false;
}

export const findByRule: LintRule = {
  code: "Rails/FindBy",
  description:
    "Flags `.where(...).first` and `.where(...).take` in favor of `.find_by(...)` with a safe auto-fix.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "rails/find_by",
  minRailsVersion: { major: 4, minor: 0 },
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (!isRailsContext(ctx)) return;
    if (!TARGET_METHODS.has(node.name)) return;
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

    // `.first` depends on explicit ordering (`order(:created_at).where(...).first`); skip ordered chains
    if (chainHasOrdering(inner.receiver)) return;

    const startOffset = inner.messageLoc.startOffset;
    const innerMsgEnd = startOffset + inner.messageLoc.length;
    const innerEnd = inner.location.startOffset + inner.location.length;
    const outerEnd = node.location.startOffset + node.location.length;

    const firstArgType = whereArgs[0]?.constructor?.name;
    const gapLen = node.callOperatorLoc.startOffset - innerEnd;
    const gapHasComment =
      gapLen > 0 &&
      ctx
        .nodeText({ location: { startOffset: innerEnd, length: gapLen } })
        .includes("#");
    const isSafeFix =
      !gapHasComment &&
      ((whereArgs.length === 1 && SAFE_WHERE_ARG_TYPES.has(firstArgType)) ||
        (whereArgs.length > 1 &&
          (firstArgType === "StringNode" ||
            firstArgType === "InterpolatedStringNode")));

    let fix: FixEdit | undefined;
    if (isSafeFix) {
      const argsSuffix = ctx.nodeText({
        location: { startOffset: innerMsgEnd, length: innerEnd - innerMsgEnd },
      });
      fix = {
        startOffset,
        endOffset: outerEnd,
        newText: `find_by${argsSuffix}`,
        safe: true,
      };
    }

    ctx.report({
      code: this.code,
      message: `Use \`find_by(...)\` instead of \`where(...).${node.name}\`.`,
      severity: this.defaultSeverity,
      startOffset,
      length: outerEnd - startOffset,
      ...(fix ? { fix } : {}),
    });
  },
};
