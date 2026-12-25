import type { Node } from "@ruby/prism";
import {
  type CodeAction,
  CodeActionKind,
  type Range,
  TextEdit,
} from "vscode-languageserver/node";
import type { ParsedRubyDocument } from "../parser.js";

const MAX_MODIFIER_LINE_LENGTH = 120;

const HEREDOC_NODES = new Set([
  "StringNode",
  "InterpolatedStringNode",
  "XStringNode",
  "InterpolatedXStringNode",
]);

const LOCAL_WRITE_NODES = new Set([
  "LocalVariableWriteNode",
  "LocalVariableOrWriteNode",
  "LocalVariableAndWriteNode",
  "LocalVariableOperatorWriteNode",
  "LocalVariableTargetNode",
]);

const MODIFIER_SENSITIVE_BODY_NODES = new Set([
  "IfNode",
  "UnlessNode",
  "WhileNode",
  "UntilNode",
  "RescueModifierNode",
]);

interface ConditionalMatch {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  node: any;
  kind: "if" | "unless";
  isModifier: boolean;
  isDirectKeywordHit: boolean;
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

function subtreeHasHeredoc(root: Node, parsed: ParsedRubyDocument): boolean {
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (HEREDOC_NODES.has(cur.constructor.name)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const n = cur as any;
      if (n.openingLoc && typeof n.openingLoc.startOffset === "number") {
        const opener = parsed.mapper.sliceBytes(
          n.openingLoc.startOffset,
          n.openingLoc.length
        );
        if (opener.startsWith("<<")) return true;
      }
    }
    for (const child of cur.compactChildNodes()) {
      if (child) stack.push(child);
    }
  }
  return false;
}

function hasPendingHeredocOnLine(
  parsed: ParsedRubyDocument,
  targetLine: number,
  refStart: number,
  refEnd: number
): boolean {
  const stack: Node[] = [parsed.result.value];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (HEREDOC_NODES.has(cur.constructor.name)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const n = cur as any;
      if (n.openingLoc && typeof n.openingLoc.startOffset === "number") {
        const opener = parsed.mapper.sliceBytes(
          n.openingLoc.startOffset,
          n.openingLoc.length
        );
        if (opener.startsWith("<<")) {
          const openLine = parsed.mapper.byteOffsetToPosition(
            n.openingLoc.startOffset
          ).line;
          const heredocEnd = n.closingLoc
            ? n.closingLoc.startOffset + n.closingLoc.length
            : n.location.startOffset + n.location.length;
          if (
            openLine === targetLine &&
            n.openingLoc.startOffset <= refStart &&
            heredocEnd > refEnd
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

function collectLocalWrites(root: Node): Set<string> {
  const names = new Set<string>();
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const type = cur.constructor.name;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const n = cur as any;
    if (LOCAL_WRITE_NODES.has(type) && typeof n.name === "string") {
      names.add(n.name);
    }
    for (const child of cur.compactChildNodes()) {
      if (child) stack.push(child);
    }
  }
  return names;
}

function collectLocalReadsAndWrites(root: Node): Set<string> {
  const names = new Set<string>();
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const type = cur.constructor.name;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const n = cur as any;
    if (
      (type === "LocalVariableReadNode" || LOCAL_WRITE_NODES.has(type)) &&
      typeof n.name === "string"
    ) {
      names.add(n.name);
    }
    for (const child of cur.compactChildNodes()) {
      if (child) stack.push(child);
    }
  }
  return names;
}

function setsOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
}

/**
 * Returns true if `root` contains a bare low-precedence `and` / `or` operator
 * outside parentheses (which alters binding when flattened into a modifier line).
 */
function hasBareLowPrecedenceLogical(
  root: Node,
  parsed: ParsedRubyDocument
): boolean {
  const walk = (node: Node): boolean => {
    const type = node.constructor.name;
    if (type === "ParenthesesNode") return false;
    if (type === "AndNode" || type === "OrNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const n = node as any;
      if (n.operatorLoc) {
        const op = parsed.mapper.sliceBytes(
          n.operatorLoc.startOffset,
          n.operatorLoc.length
        );
        if (op === "and" || op === "or") return true;
      }
    }
    for (const child of node.compactChildNodes()) {
      if (child && walk(child)) return true;
    }
    return false;
  };
  return walk(root);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isModifierLikeStatement(stmt: any): boolean {
  const type = stmt?.constructor?.name;
  if (!MODIFIER_SENSITIVE_BODY_NODES.has(type)) return false;
  if (type === "RescueModifierNode") return true;
  if (type === "IfNode" || type === "UnlessNode") {
    return !stmt.endKeywordLoc;
  }
  if (type === "WhileNode" || type === "UntilNode") {
    return !stmt.closingLoc;
  }
  return false;
}

function findTargetConditional(
  parsed: ParsedRubyDocument,
  range: Range
): ConditionalMatch | null {
  const cursorStart = parsed.mapper.positionToByteOffset(range.start);
  const cursorEnd = parsed.mapper.positionToByteOffset(range.end);

  let best: ConditionalMatch | null = null;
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
    const parentType =
      ancestors.length > 0 ? ancestors[ancestors.length - 1]!.constructor.name : "";

    if (
      (type === "IfNode" || type === "UnlessNode") &&
      parentType === "StatementsNode"
    ) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const condNode = node as any;
      const kwLoc = condNode.ifKeywordLoc ?? condNode.unlessKeywordLoc;
      const hasElse =
        type === "IfNode"
          ? Boolean(condNode.subsequent)
          : Boolean(condNode.elseClause);
      // Skip ternaries (`cond ? a : b`) which have no `if` keyword and any `else`/`elsif`
      if (kwLoc && !hasElse) {
        const kwStart = kwLoc.startOffset;
        const kwEnd = kwStart + kwLoc.length;
        const isModifier = !condNode.endKeywordLoc;
        const nodeStart = condNode.location.startOffset;
        const nodeEnd = nodeStart + condNode.location.length;

        const isDirectKeywordHit =
          cursorStart <= kwEnd && cursorEnd >= kwStart;
        const kwLine = parsed.mapper.byteOffsetToPosition(kwStart).line;
        const stmtStartLine = parsed.mapper.byteOffsetToPosition(nodeStart).line;
        const nodeEndLine = parsed.mapper.byteOffsetToPosition(nodeEnd).line;

        const onHeaderLine = isModifier
          ? range.start.line >= stmtStartLine && range.end.line <= nodeEndLine
          : range.start.line === kwLine && range.end.line === kwLine;

        if (isDirectKeywordHit || onHeaderLine) {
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
              isModifier,
              isDirectKeywordHit,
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
        if (child) stack.push({ enter: true, node: child });
      }
    }
  }

  return best;
}

/**
 * Computes a safe `CodeActionKind.RefactorRewrite` action toggling a standalone
 * `if` / `unless` block conditional between multiline block form and single-line
 * guard-clause / modifier form.
 */
export function getToggleGuardClauseAction(
  parsed: ParsedRubyDocument,
  source: string,
  range: Range,
  uri: string
): CodeAction | null {
  if (parsed.result.errors.length > 0) {
    return null;
  }

  const match = findTargetConditional(parsed, range);
  if (!match) return null;

  const { node, kind, isModifier } = match;
  const nodeStart = node.location.startOffset;
  const nodeEnd = nodeStart + node.location.length;
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const baseIndent = getLineIndent(parsed.buffer, nodeStart);
  const fullRange = parsed.mapper.byteRangeToLspRange(
    nodeStart,
    node.location.length
  );

  // Reject any comments anywhere inside the conditional node
  if (hasCommentInByteRange(parsed, nodeStart, nodeEnd)) {
    return null;
  }

  const stmts = node.statements?.body;
  if (!Array.isArray(stmts) || stmts.length !== 1) return null;
  const stmtNode: Node = stmts[0]!;
  const condNode: Node | null | undefined = node.predicate;
  if (!condNode) return null;

  const stmtText = parsed.mapper
    .sliceBytes(stmtNode.location.startOffset, stmtNode.location.length)
    .trim();
  const condText = parsed.mapper
    .sliceBytes(condNode.location.startOffset, condNode.location.length)
    .trim();
  if (!stmtText || !condText) return null;

  // Direction 1: Block -> Modifier (`if cond\n  return\nend` -> `return if cond`)
  if (!isModifier) {
    if (node.thenKeywordLoc !== null && node.thenKeywordLoc !== undefined) {
      return null;
    }
    if (stmtText.includes("\n") || condText.includes("\n")) return null;
    if (isModifierLikeStatement(stmtNode)) return null;
    if (subtreeHasHeredoc(node, parsed)) return null;

    const kwLoc = node.ifKeywordLoc ?? node.unlessKeywordLoc;
    if (kwLoc) {
      const kwLine = parsed.mapper.byteOffsetToPosition(kwLoc.startOffset).line;
      if (hasPendingHeredocOnLine(parsed, kwLine, nodeStart, nodeEnd)) {
        return null;
      }
    }

    if (
      hasBareLowPrecedenceLogical(condNode, parsed) ||
      hasBareLowPrecedenceLogical(stmtNode, parsed)
    ) {
      return null;
    }

    const condWrites = collectLocalWrites(condNode);
    const bodyRefs = collectLocalReadsAndWrites(stmtNode);
    if (setsOverlap(condWrites, bodyRefs)) return null;

    const bodyWrites = collectLocalWrites(stmtNode);
    const condRefs = collectLocalReadsAndWrites(condNode);
    if (setsOverlap(bodyWrites, condRefs)) return null;

    const replacement = `${stmtText} ${kind} ${condText}`;
    if (
      Array.from(`${baseIndent}${replacement}`).length > MAX_MODIFIER_LINE_LENGTH
    ) {
      return null;
    }

    return {
      title: `Convert to modifier \`${kind}\``,
      kind: CodeActionKind.RefactorRewrite,
      edit: {
        changes: {
          [uri]: [TextEdit.replace(fullRange, replacement)],
        },
      },
    };
  }

  // Direction 2: Modifier -> Block (`return if cond` -> `if cond\n  return\nend`)
  const nodeLine = parsed.mapper.byteOffsetToPosition(nodeStart).line;
  if (hasPendingHeredocOnLine(parsed, nodeLine, nodeStart, nodeEnd)) {
    return null;
  }

  const replacement = `${kind} ${condText}${eol}${baseIndent}  ${stmtText}${eol}${baseIndent}end`;

  return {
    title: `Expand modifier \`${kind}\` to multiline block`,
    kind: CodeActionKind.RefactorRewrite,
    edit: {
      changes: {
        [uri]: [TextEdit.replace(fullRange, replacement)],
      },
    },
  };
}
