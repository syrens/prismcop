import type { Node } from "@ruby/prism";
import {
  type CodeAction,
  CodeActionKind,
  type Range,
  TextEdit,
} from "vscode-languageserver/node";
import type { ParsedRubyDocument } from "../parser.js";

const MAX_SINGLE_LINE_BLOCK_LENGTH = 120;

const UNSAFE_TO_BRACE_NODES = new Set([
  "BeginNode",
  "RescueNode",
  "EnsureNode",
]);

const HEREDOC_NODES = new Set([
  "StringNode",
  "InterpolatedStringNode",
  "XStringNode",
  "InterpolatedXStringNode",
]);

const TRANSPARENT_ARG_WRAPPERS = new Set([
  "ArgumentsNode",
  "KeywordHashNode",
  "AssocNode",
  "SplatNode",
  "AssocSplatNode",
]);

const PRECEDENCE_SENSITIVE_PARENTS = new Set([
  "AndNode",
  "OrNode",
  "RangeNode",
]);

interface BlockMatch {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  block: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  owner: any;
  ancestors: readonly Node[];
  isDirectDelimiterHit: boolean;
  ownerSpanLength: number;
  spanLength: number;
}

function getLineIndent(buf: Buffer, byteOffset: number): string {
  let lineStart = Math.min(byteOffset, buf.length);
  while (lineStart > 0 && buf[lineStart - 1] !== 0x0a) {
    lineStart--;
  }
  const prefix = buf.subarray(lineStart, byteOffset).toString("utf8");
  const match = prefix.match(/^([ \t]*)/);
  return match?.[1] ?? "";
}

function getLineBounds(buf: Buffer, byteOffset: number): {
  lineStart: number;
  lineEnd: number;
} {
  let lineStart = Math.min(byteOffset, buf.length);
  while (lineStart > 0 && buf[lineStart - 1] !== 0x0a) {
    lineStart--;
  }
  let lineEnd = Math.min(byteOffset, buf.length);
  while (lineEnd < buf.length && buf[lineEnd] !== 0x0a) {
    lineEnd++;
  }
  if (lineEnd > lineStart && buf[lineEnd - 1] === 0x0d) {
    lineEnd--;
  }
  return { lineStart, lineEnd };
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

function subtreeHasUnsafeBraceConstruct(
  root: Node,
  parsed: ParsedRubyDocument
): boolean {
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const type = cur.constructor.name;
    if (UNSAFE_TO_BRACE_NODES.has(type)) {
      return true;
    }
    if (HEREDOC_NODES.has(type)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const n = cur as any;
      if (n.openingLoc && typeof n.openingLoc.startOffset === "number") {
        const opener = parsed.mapper.sliceBytes(
          n.openingLoc.startOffset,
          n.openingLoc.length
        );
        if (opener.startsWith("<<")) {
          return true;
        }
      }
    }
    for (const child of cur.compactChildNodes()) {
      if (child) stack.push(child);
    }
  }
  return false;
}

/**
 * Returns true if converting `{ ... }` to `do ... end` on `owner` would alter
 * Ruby operator/call precedence (e.g., `foo bar { |x| x }` or `a + b.map { |x| x }`).
 */
function hasPrecedenceConflictForDoEnd(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  owner: any,
  ancestors: readonly Node[]
): boolean {
  // `ancestors` ends at `owner` (block's direct parent)
  const ownerIdx = ancestors.length - 1;
  if (ownerIdx <= 0) return false;

  let child: Node = owner;
  for (let i = ownerIdx - 1; i >= 0; i--) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const anc = ancestors[i] as any;
    const type = anc.constructor.name;

    if (TRANSPARENT_ARG_WRAPPERS.has(type)) {
      child = anc;
      continue;
    }

    if (type === "CallNode") {
      // If our expression is inside `anc`'s arguments (directly or via ArgumentsNode/KeywordHashNode)
      // and `anc` has no parentheses, `do ... end` binds to `anc` instead of `owner`!
      if (anc.arguments_ === child) {
        if (!anc.openingLoc) {
          return true;
        }
        return false;
      }
      // If our expression is the receiver of a unary/binary operator without `.` or parens
      // (e.g. `!items.any? { ... }`), reject.
      if (anc.receiver === child && !anc.callOperatorLoc && !anc.openingLoc) {
        return true;
      }
      // Chained method call (`a + b.map { ... }.first`): keep walking upward
      // in case the chain itself is inside an unparenthesized outer call/operator.
      if (anc.receiver === child) {
        child = anc;
        continue;
      }
      return false;
    }

    if (type === "SuperNode" || type === "YieldNode") {
      if (anc.arguments_ === child && !anc.lparenLoc && !anc.openingLoc) {
        return true;
      }
      return false;
    }

    if (PRECEDENCE_SENSITIVE_PARENTS.has(type)) {
      return true;
    }

    // Ternary `cond ? a : b.map { ... }`
    if (type === "IfNode" && !anc.ifKeywordLoc) {
      return true;
    }

    // Loop headers (`while`/`until` predicate and `for` collection) accept an optional
    // `do` delimiter, so converting `{ ... }` -> `do ... end` causes Ruby to consume `do`
    // as the loop body opener.
    if (
      (type === "WhileNode" || type === "UntilNode") &&
      anc.predicate === child
    ) {
      return true;
    }
    if (type === "ForNode" && anc.collection === child) {
      return true;
    }

    // Any enclosing ParenthesesNode, StatementsNode, ArrayNode, HashNode,
    // assignment, DefNode, etc. safely delimits precedence.
    return false;
  }

  return false;
}

/**
 * Returns true if any heredoc opener (`<<`, `<<-`, `<<~`) starts on `openLine`
 * at or before `openStart` and closes after `closeEnd`, in which case inserting
 * newlines for `do ... end` would split the opener line and pull following code
 * into the heredoc body.
 */
function hasPendingHeredocOnLine(
  parsed: ParsedRubyDocument,
  openLine: number,
  openStart: number,
  closeEnd: number
): boolean {
  const stack: Node[] = [parsed.result.value];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const type = cur.constructor.name;
    if (HEREDOC_NODES.has(type)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const n = cur as any;
      if (n.openingLoc && typeof n.openingLoc.startOffset === "number") {
        const opener = parsed.mapper.sliceBytes(
          n.openingLoc.startOffset,
          n.openingLoc.length
        );
        if (opener.startsWith("<<")) {
          const heredocOpenLine = parsed.mapper.byteOffsetToPosition(
            n.openingLoc.startOffset
          ).line;
          const heredocEnd = n.closingLoc
            ? n.closingLoc.startOffset + n.closingLoc.length
            : n.location.startOffset + n.location.length;
          if (
            heredocOpenLine === openLine &&
            n.openingLoc.startOffset <= openStart &&
            heredocEnd > closeEnd
          ) {
            return true;
          }
        }
      }
    }
    for (const child of cur.compactChildNodes()) {
      if (child) stack.push(child);
    }
  }
  return false;
}

/**
 * Returns true if the owning CallNode/SuperNode has unparenthesized arguments
 * (e.g. `foo bar do |x| x end`), where converting to `{ ... }` would re-bind
 * the block to the last argument `bar`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function ownerHasUnparenthesizedArguments(owner: any): boolean {
  if (!owner) return false;
  const type = owner.constructor?.name;
  if (type === "CallNode") {
    return owner.arguments_ !== null && owner.openingLoc === null;
  }
  if (type === "SuperNode") {
    return owner.arguments_ !== null && !owner.lparenLoc && !owner.openingLoc;
  }
  return false;
}

function findTargetBlock(
  parsed: ParsedRubyDocument,
  range: Range
): BlockMatch | null {
  const cursorStart = parsed.mapper.positionToByteOffset(range.start);
  const cursorEnd = parsed.mapper.positionToByteOffset(range.end);

  let best: BlockMatch | null = null;
  const ancestors: Node[] = [];

  type WalkFrame =
    | { readonly enter: true; readonly node: Node }
    | { readonly enter: false };

  const stack: WalkFrame[] = [{ enter: true, node: parsed.result.value }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (!frame.enter) {
      ancestors.pop();
      continue;
    }

    const node = frame.node;
    const type = node.constructor.name;

    if (type === "BlockNode" && ancestors.length > 0) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const block = node as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const owner = ancestors[ancestors.length - 1] as any;
      const ownerType = owner?.constructor?.name;

      if (
        (ownerType === "CallNode" ||
          ownerType === "SuperNode" ||
          ownerType === "ForwardingSuperNode") &&
        owner.block === block &&
        block.openingLoc &&
        block.closingLoc
      ) {
        const openStart = block.openingLoc.startOffset;
        const openEnd = openStart + block.openingLoc.length;
        const closeStart = block.closingLoc.startOffset;
        const closeEnd = closeStart + block.closingLoc.length;
        const ownerStart = owner.location.startOffset;

        const onOpening = cursorStart <= openEnd && cursorEnd >= openStart;
        const onClosing = cursorStart <= closeEnd && cursorEnd >= closeStart;

        const openLine = parsed.mapper.byteOffsetToPosition(openStart).line;
        // Anchor chained calls (`User\n  .where(...)\n  .each do`) to the `.each`
        // call header rather than the start of a multi-line receiver chain.
        let headerStart = ownerStart;
        if (ownerType === "CallNode" && owner.receiver?.location) {
          const receiverEndLine = parsed.mapper.byteOffsetToPosition(
            owner.receiver.location.startOffset + owner.receiver.location.length
          ).line;
          if (receiverEndLine < openLine) {
            headerStart =
              owner.callOperatorLoc?.startOffset ??
              owner.messageLoc?.startOffset ??
              ownerStart;
          }
        }
        const headerStartLine = parsed.mapper.byteOffsetToPosition(headerStart).line;
        const onOwnerHeaderLine =
          range.start.line >= headerStartLine &&
          range.end.line <= openLine &&
          cursorStart >= headerStart &&
          cursorEnd <= openEnd;

        if (onOpening || onClosing || onOwnerHeaderLine) {
          const isDirectDelimiterHit = onOpening || onClosing;
          const ownerSpanLength = owner.location.length;
          const spanLength = block.location.length;
          const isBetter =
            !best ||
            (isDirectDelimiterHit && !best.isDirectDelimiterHit) ||
            (isDirectDelimiterHit === best.isDirectDelimiterHit &&
              (ownerSpanLength < best.ownerSpanLength ||
                (ownerSpanLength === best.ownerSpanLength &&
                  spanLength < best.spanLength)));
          if (isBetter) {
            best = {
              block,
              owner,
              ancestors: [...ancestors],
              isDirectDelimiterHit,
              ownerSpanLength,
              spanLength,
            };
          }
        }
      }
    }

    const children = node.compactChildNodes();
    if (children.length > 0) {
      ancestors.push(node);
      stack.push({ enter: false });
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child) {
          stack.push({ enter: true, node: child });
        }
      }
    }
  }

  return best;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractBlockParamsText(block: any, parsed: ParsedRubyDocument): string {
  const params = block.parameters;
  if (params?.constructor?.name !== "BlockParametersNode") {
    return "";
  }
  return parsed.mapper
    .sliceBytes(params.location.startOffset, params.location.length)
    .trim();
}

function reindentMultilineBody(
  rawBody: string,
  targetIndent: string,
  eol: string
): string {
  const rawLines = rawBody.split(/\r?\n/);
  // Trim leading and trailing blank lines
  while (rawLines.length > 0 && rawLines[0]!.trim().length === 0) {
    rawLines.shift();
  }
  while (
    rawLines.length > 0 &&
    rawLines[rawLines.length - 1]!.trim().length === 0
  ) {
    rawLines.pop();
  }
  if (rawLines.length === 0) return "";

  let minIndent = Infinity;
  for (const line of rawLines) {
    if (line.trim().length === 0) continue;
    const match = line.match(/^([ \t]*)/);
    const len = match?.[1]?.length ?? 0;
    if (len < minIndent) minIndent = len;
  }
  if (!Number.isFinite(minIndent)) minIndent = 0;

  return rawLines
    .map((line) => {
      if (line.trim().length === 0) return "";
      return `${targetIndent}${line.slice(minIndent)}`;
    })
    .join(eol);
}

/**
 * Computes a precedence- and comment-safe `CodeActionKind.RefactorRewrite`
 * action to convert a Ruby block between `{ ... }` and `do ... end` when the
 * cursor sits on the block opener, closer, or owning call's header line.
 */
export function getToggleBlockStyleAction(
  parsed: ParsedRubyDocument,
  source: string,
  range: Range,
  uri: string
): CodeAction | null {
  if (parsed.result.errors.length > 0) {
    return null;
  }

  const match = findTargetBlock(parsed, range);
  if (!match) return null;

  const { block, owner, ancestors } = match;
  const openStart = block.openingLoc.startOffset;
  const openEnd = openStart + block.openingLoc.length;
  const closeStart = block.closingLoc.startOffset;
  const closeEnd = closeStart + block.closingLoc.length;

  const openerText = parsed.mapper.sliceBytes(openStart, block.openingLoc.length);
  const closerText = parsed.mapper.sliceBytes(closeStart, block.closingLoc.length);

  const blockRange = parsed.mapper.byteRangeToLspRange(
    openStart,
    closeEnd - openStart
  );
  const paramsText = extractBlockParamsText(block, parsed);
  const eol = source.includes("\r\n") ? "\r\n" : "\n";

  // Direction 1: `{ ... }` -> `do ... end`
  if (openerText === "{" && closerText === "}") {
    if (hasPrecedenceConflictForDoEnd(owner, ancestors)) {
      return null;
    }
    const openLine = parsed.mapper.byteOffsetToPosition(openStart).line;
    if (hasPendingHeredocOnLine(parsed, openLine, openStart, closeEnd)) {
      return null;
    }

    const baseIndent = getLineIndent(parsed.buffer, openStart);
    const bodyIndent = `${baseIndent}  `;
    const paramsSuffix = paramsText.length > 0 ? ` ${paramsText}` : "";

    const contentStart =
      block.parameters?.constructor?.name === "BlockParametersNode" &&
      block.parameters.location
        ? block.parameters.location.startOffset + block.parameters.location.length
        : openEnd;
    const rawInner = parsed.mapper.sliceBytes(
      contentStart,
      Math.max(0, closeStart - contentStart)
    );
    const hasCommentsInside = hasCommentInByteRange(parsed, openEnd, closeStart);
    const bodyStmts =
      block.body?.constructor?.name === "StatementsNode"
        ? block.body.body
        : block.body
          ? [block.body]
          : [];
    const isEmpty =
      (!Array.isArray(bodyStmts) || bodyStmts.length === 0) &&
      !hasCommentsInside;

    let replacement: string;
    if (isEmpty) {
      replacement = `do${paramsSuffix}${eol}${baseIndent}end`;
    } else if (!rawInner.includes("\n")) {
      const trimmedBody = rawInner.trim();
      replacement = `do${paramsSuffix}${eol}${bodyIndent}${trimmedBody}${eol}${baseIndent}end`;
    } else {
      const reindented = reindentMultilineBody(rawInner, bodyIndent, eol);
      replacement =
        reindented.length > 0
          ? `do${paramsSuffix}${eol}${reindented}${eol}${baseIndent}end`
          : `do${paramsSuffix}${eol}${baseIndent}end`;
    }

    return {
      title: "Convert `{ ... }` block to `do ... end`",
      kind: CodeActionKind.RefactorRewrite,
      edit: {
        changes: {
          [uri]: [TextEdit.replace(blockRange, replacement)],
        },
      },
    };
  }

  // Direction 2: `do ... end` -> `{ ... }`
  if (openerText === "do" && closerText === "end") {
    if (ownerHasUnparenthesizedArguments(owner)) {
      return null;
    }
    if (hasCommentInByteRange(parsed, openStart, closeEnd)) {
      return null;
    }

    if (block.body) {
      if (subtreeHasUnsafeBraceConstruct(block.body, parsed)) {
        return null;
      }
    }

    const bodyType = block.body?.constructor?.name;
    let singleStmt: Node | null = null;
    if (bodyType === "StatementsNode") {
      const stmts = block.body.body;
      if (Array.isArray(stmts)) {
        if (stmts.length > 1) return null;
        if (stmts.length === 1) {
          singleStmt = stmts[0] ?? null;
        }
      }
    } else if (block.body) {
      singleStmt = block.body;
    }

    let replacement: string;
    if (!singleStmt) {
      replacement = paramsText.length > 0 ? `{ ${paramsText} }` : "{}";
    } else {
      const stmtText = parsed.mapper
        .sliceBytes(singleStmt.location.startOffset, singleStmt.location.length)
        .trim();
      if (stmtText.length === 0 || stmtText.includes("\n")) {
        return null;
      }
      replacement =
        paramsText.length > 0
          ? `{ ${paramsText} ${stmtText} }`
          : `{ ${stmtText} }`;
    }

    const openBounds = getLineBounds(parsed.buffer, openStart);
    const closeBounds = getLineBounds(parsed.buffer, closeEnd);
    const prefixBefore = parsed.buffer
      .subarray(openBounds.lineStart, openStart)
      .toString("utf8");
    const suffixAfter = parsed.buffer
      .subarray(closeEnd, closeBounds.lineEnd)
      .toString("utf8");

    if (
      Array.from(prefixBefore + replacement + suffixAfter).length >
      MAX_SINGLE_LINE_BLOCK_LENGTH
    ) {
      return null;
    }

    return {
      title: "Convert `do ... end` block to `{ ... }`",
      kind: CodeActionKind.RefactorRewrite,
      edit: {
        changes: {
          [uri]: [TextEdit.replace(blockRange, replacement)],
        },
      },
    };
  }

  return null;
}
