import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { FixEdit, LintRule } from "../../types.js";

const BARE_DEBUGGER_CALLS = new Set([
  "byebug",
  "debugger",
  "save_and_open_page",
]);

const BINDING_DEBUGGER_METHODS = new Set(["pry", "irb"]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isPostfixModifierWrappingSoleCall(grandparent: any, parent: any, callNode: any): boolean {
  if (!grandparent) return false;
  const gpType = grandparent.constructor?.name;
  if (gpType !== "IfNode" && gpType !== "UnlessNode") return false;

  // Must have only this single statement in its body and no else/elsif branch
  if (!Array.isArray(parent.body) || parent.body.length !== 1) return false;
  if (grandparent.consequent) return false;

  if (gpType === "IfNode") {
    // Reject ternary (`ifKeywordLoc === null`) and block `if ... end` (`endKeywordLoc !== null`)
    if (!grandparent.ifKeywordLoc || grandparent.endKeywordLoc) return false;
    return grandparent.ifKeywordLoc.startOffset > callNode.location.startOffset;
  }

  // UnlessNode postfix modifier
  if (!grandparent.unlessKeywordLoc || grandparent.endKeywordLoc) return false;
  return (
    grandparent.unlessKeywordLoc.startOffset > callNode.location.startOffset
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isUnsafeStatementsOwner(owner: any): boolean {
  if (!owner) return false;
  const type = owner.constructor?.name;
  // Ternary expression branch (`cond ? binding.pry : nil`)
  if (type === "IfNode" && !owner.ifKeywordLoc) return true;
  // Endless method body (`def dbg = binding.irb`)
  if (type === "DefNode" && owner.equalLoc) return true;
  // String interpolation (`"#{binding.pry}"`) or parenthesized subexpression (`x = (binding.pry)`)
  if (type === "EmbeddedStatementsNode" || type === "ParenthesesNode") {
    return true;
  }
  return false;
}

function resolveDeletableStatementNode(
  callNode: Node,
  ancestors: readonly Node[]
): Node | null {
  const parent = ancestors[ancestors.length - 1];
  if (!parent || parent.constructor.name !== "StatementsNode") {
    return null;
  }

  const grandparent = ancestors[ancestors.length - 2];
  if (isPostfixModifierWrappingSoleCall(grandparent, parent, callNode)) {
    const outerParent = ancestors[ancestors.length - 3];
    const outerGrandparent = ancestors[ancestors.length - 4];
    if (!outerParent || outerParent.constructor.name !== "StatementsNode") {
      return null;
    }
    if (isUnsafeStatementsOwner(outerGrandparent)) {
      return null;
    }
    return grandparent!;
  }

  if (isUnsafeStatementsOwner(grandparent)) {
    return null;
  }

  // If inside a postfix modifier with multiple statements or an else branch, do not auto-fix
  if (
    (grandparent?.constructor.name === "IfNode" ||
      grandparent?.constructor.name === "UnlessNode") &&
    !(grandparent as unknown as { endKeywordLoc?: unknown }).endKeywordLoc
  ) {
    return null;
  }

  return callNode;
}

function buildRemoveStatementFix(
  buf: Buffer,
  startOffset: number,
  length: number
): FixEdit | undefined {
  const nodeEnd = startOffset + length;

  // Walk backwards to start of line
  let lineStart = startOffset;
  while (lineStart > 0 && buf[lineStart - 1] !== 0x0a) {
    lineStart--;
  }

  // Walk forwards to end of line
  let lineEnd = nodeEnd;
  while (lineEnd < buf.length && buf[lineEnd] !== 0x0a) {
    lineEnd++;
  }

  const beforeOnLine = buf.subarray(lineStart, startOffset).toString("utf8");
  const afterRaw = buf.subarray(nodeEnd, lineEnd).toString("utf8");
  const afterOnLine = afterRaw.replace(/\r$/, "");
  const afterTrimmed = afterOnLine.trim();
  const nothingMeaningfulAfter =
    afterTrimmed.length === 0 || afterTrimmed.startsWith("#");

  // Full-line removal when nothing else (except indentation / trailing comment) is on the line
  if (beforeOnLine.trim().length === 0 && nothingMeaningfulAfter) {
    const deleteEnd =
      lineEnd < buf.length && buf[lineEnd] === 0x0a ? lineEnd + 1 : lineEnd;
    return {
      startOffset: lineStart,
      endOffset: deleteEnd,
      newText: "",
      safe: true,
    };
  }

  // Semicolon-separated trailing statement on a multi-statement line: `foo; binding.pry`
  const trailingSemiMatch = beforeOnLine.match(/([ \t]*;[ \t]*)$/);
  if (trailingSemiMatch?.[1] && nothingMeaningfulAfter) {
    const semiBytes = Buffer.byteLength(trailingSemiMatch[1], "utf8");
    return {
      startOffset: startOffset - semiBytes,
      endOffset: nodeEnd,
      newText: "",
      safe: true,
    };
  }

  // Semicolon-separated leading statement on a multi-statement line: `binding.pry; foo`
  const leadingSemiMatch = afterOnLine.match(/^([ \t]*;[ \t]*)\S/);
  if (beforeOnLine.trim().length === 0 && leadingSemiMatch?.[1]) {
    const semiBytes = Buffer.byteLength(leadingSemiMatch[1], "utf8");
    return {
      startOffset,
      endOffset: nodeEnd + semiBytes,
      newText: "",
      safe: true,
    };
  }

  return undefined;
}

export const debuggerRule: LintRule = {
  code: "Lint/Debugger",
  description:
    "Flags leftover debugger calls (binding.pry, binding.irb, byebug, debugger, save_and_open_page).",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/debugger",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    let matched = false;

    if (node.receiver === null && BARE_DEBUGGER_CALLS.has(node.name)) {
      matched = true;
    } else if (
      node.receiver?.constructor?.name === "CallNode" &&
      node.receiver.receiver === null &&
      node.receiver.name === "binding" &&
      BINDING_DEBUGGER_METHODS.has(node.name)
    ) {
      matched = true;
    }

    if (!matched) return;

    const deletableNode = resolveDeletableStatementNode(node, ctx.ancestors);
    const fix = deletableNode
      ? buildRemoveStatementFix(
          ctx.buffer,
          deletableNode.location.startOffset,
          deletableNode.location.length
        )
      : undefined;

    const text = ctx.nodeText(node);
    ctx.report({
      code: this.code,
      message: `Debugger call \`${text}\` — remove debug breakpoints before committing.`,
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
      fix,
    });
  },
};
