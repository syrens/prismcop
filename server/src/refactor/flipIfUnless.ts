import type { Node } from "@ruby/prism";
import {
  type CodeAction,
  CodeActionKind,
  type Range,
  TextEdit,
} from "vscode-languageserver/node";
import type { ParsedRubyDocument } from "../parser.js";

const ASSIGNMENT_NODES = new Set([
  "LocalVariableWriteNode",
  "LocalVariableOrWriteNode",
  "LocalVariableAndWriteNode",
  "LocalVariableOperatorWriteNode",
  "InstanceVariableWriteNode",
  "InstanceVariableOrWriteNode",
  "InstanceVariableAndWriteNode",
  "InstanceVariableOperatorWriteNode",
  "ClassVariableWriteNode",
  "ClassVariableOrWriteNode",
  "ClassVariableAndWriteNode",
  "ClassVariableOperatorWriteNode",
  "GlobalVariableWriteNode",
  "GlobalVariableOrWriteNode",
  "GlobalVariableAndWriteNode",
  "GlobalVariableOperatorWriteNode",
  "ConstantWriteNode",
  "ConstantOrWriteNode",
  "ConstantAndWriteNode",
  "ConstantOperatorWriteNode",
  "ConstantPathWriteNode",
  "ConstantPathOrWriteNode",
  "ConstantPathAndWriteNode",
  "ConstantPathOperatorWriteNode",
  "MultiWriteNode",
  "CallOrWriteNode",
  "CallAndWriteNode",
  "CallOperatorWriteNode",
]);

const COMPARISON_METHODS = new Set([
  "==",
  "===",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "<=>",
  "=~",
  "!~",
]);

const NEEDS_PARENS_WHEN_NEGATED = new Set([
  "AndNode",
  "OrNode",
  "RangeNode",
  "IfNode",
  "UnlessNode",
  "RescueModifierNode",
  "DefinedNode",
]);

interface FlipMatch {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  node: any;
  kind: "if" | "unless";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  kwLoc: any;
  isDirectKeywordHit: boolean;
  spanLength: number;
}

function hasCommentInByteRange(
  parsed: ParsedRubyDocument,
  startOffset: number,
  endOffset: number
): boolean {
  for (const comment of parsed.result.comments) {
    const cStart = comment.location.startOffset;
    const cEnd = cStart + comment.location.length;
    if (cEnd > startOffset && cStart < endOffset) {
      return true;
    }
  }
  return false;
}

function hasUnsupportedPredicateConstruct(
  root: Node,
  parsed: ParsedRubyDocument
): boolean {
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const type = cur.constructor.name;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const n = cur as any;

    if (ASSIGNMENT_NODES.has(type)) {
      return true;
    }

    if (type === "AndNode" || type === "OrNode") {
      if (n.operatorLoc) {
        const op = parsed.mapper.sliceBytes(
          n.operatorLoc.startOffset,
          n.operatorLoc.length
        );
        if (op === "and" || op === "or") return true;
      }
    }

    if (type === "CallNode") {
      if (n.name === "!" && n.messageLoc) {
        const op = parsed.mapper.sliceBytes(
          n.messageLoc.startOffset,
          n.messageLoc.length
        );
        if (op === "not") return true;
      }
      if (
        typeof n.name === "string" &&
        n.name.endsWith("=") &&
        !COMPARISON_METHODS.has(n.name)
      ) {
        return true;
      }
    }

    for (const child of cur.compactChildNodes()) {
      if (child) stack.push(child);
    }
  }
  return false;
}

/**
 * Unwraps a `ParenthesesNode` when it encloses a single expression so
 * `!(a == b)` cleanly unwraps to `a == b`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function unwrapSingleParensText(expr: any, parsed: ParsedRubyDocument): string {
  if (expr?.constructor?.name === "ParenthesesNode") {
    const bodyStmts = expr.body?.body;
    if (Array.isArray(bodyStmts) && bodyStmts.length === 1 && bodyStmts[0]) {
      return parsed.mapper
        .sliceBytes(
          bodyStmts[0].location.startOffset,
          bodyStmts[0].location.length
        )
        .trim();
    }
  }
  return parsed.mapper
    .sliceBytes(expr.location.startOffset, expr.location.length)
    .trim();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function invertPredicate(pred: any, parsed: ParsedRubyDocument): string | null {
  const type = pred?.constructor?.name;
  if (!type || !pred.location) return null;

  // 1. Unary `!expr` -> unwrap cleanly
  if (
    type === "CallNode" &&
    pred.name === "!" &&
    pred.receiver !== null &&
    pred.arguments_ === null &&
    pred.block === null &&
    pred.messageLoc
  ) {
    const opText = parsed.mapper.sliceBytes(
      pred.messageLoc.startOffset,
      pred.messageLoc.length
    );
    if (opText === "!") {
      const unwrapped = unwrapSingleParensText(pred.receiver, parsed);
      return unwrapped.length > 0 ? unwrapped : null;
    }
  }

  // 2. Single top-level `a == b` <-> `a != b`
  if (
    type === "CallNode" &&
    (pred.name === "==" || pred.name === "!=") &&
    pred.receiver !== null &&
    pred.block === null &&
    pred.messageLoc &&
    Array.isArray(pred.arguments_?.arguments_) &&
    pred.arguments_.arguments_.length === 1
  ) {
    const flippedOp = pred.name === "==" ? "!=" : "==";
    const predStart = pred.location.startOffset;
    const predEnd = predStart + pred.location.length;
    const msgStart = pred.messageLoc.startOffset;
    const msgEnd = msgStart + pred.messageLoc.length;
    const before = parsed.mapper.sliceBytes(predStart, msgStart - predStart);
    const after = parsed.mapper.sliceBytes(msgEnd, predEnd - msgEnd);
    return `${before}${flippedOp}${after}`;
  }

  // 3. Simple non-negated predicate -> `!expr` (wrapping precedence-sensitive expressions)
  const raw = parsed.mapper
    .sliceBytes(pred.location.startOffset, pred.location.length)
    .trim();
  if (!raw) return null;

  if (type === "ParenthesesNode") {
    return `!${raw}`;
  }

  const isBinaryOrComparisonCall =
    type === "CallNode" &&
    pred.receiver !== null &&
    ((!pred.callOperatorLoc &&
      Array.isArray(pred.arguments_?.arguments_) &&
      pred.arguments_.arguments_.length >= 1) ||
      COMPARISON_METHODS.has(String(pred.name ?? "")));
  const isUnparenthesizedCallWithArgs =
    type === "CallNode" &&
    pred.arguments_ !== null &&
    !pred.openingLoc;

  if (
    NEEDS_PARENS_WHEN_NEGATED.has(type) ||
    isBinaryOrComparisonCall ||
    isUnparenthesizedCallWithArgs
  ) {
    return `!(${raw})`;
  }

  return `!${raw}`;
}

function findTargetIfUnless(
  parsed: ParsedRubyDocument,
  range: Range
): FlipMatch | null {
  const cursorStart = parsed.mapper.positionToByteOffset(range.start);
  const cursorEnd = parsed.mapper.positionToByteOffset(range.end);

  let best: FlipMatch | null = null;
  const stack: Node[] = [parsed.result.value];

  while (stack.length > 0) {
    const node = stack.pop()!;
    const type = node.constructor.name;

    if (type === "IfNode" || type === "UnlessNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const condNode = node as any;
      const kwLoc = condNode.ifKeywordLoc ?? condNode.unlessKeywordLoc;
      const hasElse =
        type === "IfNode"
          ? Boolean(condNode.subsequent)
          : Boolean(condNode.elseClause);
      if (kwLoc && !hasElse) {
        const kwStart = kwLoc.startOffset;
        const kwEnd = kwStart + kwLoc.length;
        const isDirectKeywordHit =
          cursorStart <= kwEnd && cursorEnd >= kwStart;
        const kwLine = parsed.mapper.byteOffsetToPosition(kwStart).line;
        const onKeywordLine =
          range.start.line === kwLine && range.end.line === kwLine;

        if (isDirectKeywordHit || onKeywordLine) {
          const spanLength = condNode.location.length;
          const isBetter =
            !best ||
            (isDirectKeywordHit && !best.isDirectKeywordHit) ||
            (isDirectKeywordHit === best.isDirectKeywordHit &&
              spanLength < best.spanLength);
          if (isBetter) {
            best = {
              node: condNode,
              kind: type === "IfNode" ? "if" : "unless",
              kwLoc,
              isDirectKeywordHit,
              spanLength,
            };
          }
        }
      }
    }

    for (const child of node.compactChildNodes()) {
      if (child) stack.push(child);
    }
  }

  return best;
}

/**
 * Computes a safe `CodeActionKind.RefactorRewrite` action to flip a simple
 * `if` ↔ `unless` conditional (rejecting `elsif`/`else`, assignments,
 * `and`/`or`/`not`, and multiline conditions with comments).
 */
export function getFlipIfUnlessAction(
  parsed: ParsedRubyDocument,
  range: Range,
  uri: string
): CodeAction | null {
  if (parsed.result.errors.length > 0) {
    return null;
  }

  const match = findTargetIfUnless(parsed, range);
  if (!match) return null;

  const { node, kind, kwLoc } = match;
  const pred: Node | null | undefined = node.predicate;
  if (!pred?.location) return null;

  const predStart = pred.location.startOffset;
  const predEnd = predStart + pred.location.length;
  const predText = parsed.mapper.sliceBytes(predStart, pred.location.length);
  if (predText.includes("\n") && hasCommentInByteRange(parsed, predStart, predEnd)) {
    return null;
  }

  if (hasUnsupportedPredicateConstruct(pred, parsed)) {
    return null;
  }

  const inverted = invertPredicate(pred, parsed);
  if (!inverted) return null;

  const targetKind = kind === "if" ? "unless" : "if";
  const kwRange = parsed.mapper.byteRangeToLspRange(
    kwLoc.startOffset,
    kwLoc.length
  );
  const predRange = parsed.mapper.byteRangeToLspRange(
    predStart,
    pred.location.length
  );

  return {
    title: `Flip \`${kind}\` to \`${targetKind}\``,
    kind: CodeActionKind.RefactorRewrite,
    edit: {
      changes: {
        [uri]: [
          TextEdit.replace(kwRange, targetKind),
          TextEdit.replace(predRange, inverted),
        ],
      },
    },
  };
}
