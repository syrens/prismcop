import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintContext, LintRule } from "../../types.js";

const UNSAFE_BRANCH_NODES = new Set([
  "BackReferenceReadNode",
  "NumberedReferenceReadNode",
  "ForwardingSuperNode",
]);

const LITERAL_SPAN_NODES = new Set([
  "StringNode",
  "SymbolNode",
  "RegularExpressionNode",
  "XStringNode",
]);

interface ByteSpan {
  start: number;
  end: number;
}

function byteOffsetToOneBasedLine(buffer: Buffer, offset: number): number {
  let line = 1;
  const end = Math.min(offset, buffer.length);
  for (let i = 0; i < end; i++) {
    if (buffer[i] === 0x0a) line++;
  }
  return line;
}

function hasUnsafeBranchNode(root: Node): boolean {
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const type = cur.constructor.name;
    if (UNSAFE_BRANCH_NODES.has(type)) {
      return true;
    }
    if (type === "CallNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const call = cur as any;
      if (call.name === "last_match" && call.receiver) {
        const rType = call.receiver.constructor?.name;
        if (
          (rType === "ConstantReadNode" && call.receiver.name === "Regexp") ||
          (rType === "ConstantPathNode" &&
            call.receiver.parent === null &&
            call.receiver.name === "Regexp")
        ) {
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

function patternBindsLocalVariables(pattern: Node | null | undefined): boolean {
  if (!pattern) return false;
  const stack: Node[] = [pattern];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.constructor.name === "LocalVariableTargetNode") {
      return true;
    }
    for (const child of cur.compactChildNodes()) {
      if (child) stack.push(child);
    }
  }
  return false;
}

function collectLiteralSpans(
  root: Node,
  rangeStart: number,
  rangeEnd: number
): ByteSpan[] {
  const raw: ByteSpan[] = [];
  const stack: Node[] = [root];

  while (stack.length > 0) {
    const cur = stack.pop()!;
    const type = cur.constructor.name;
    if (LITERAL_SPAN_NODES.has(type)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const lit = cur as any;
      for (const loc of [lit.location, lit.contentLoc]) {
        if (!loc || typeof loc.startOffset !== "number" || loc.length <= 0) {
          continue;
        }
        const s = Math.max(rangeStart, loc.startOffset);
        const e = Math.min(rangeEnd, loc.startOffset + loc.length);
        if (e > s) {
          raw.push({ start: s, end: e });
        }
      }
      continue;
    }
    for (const child of cur.compactChildNodes()) {
      if (child) stack.push(child);
    }
  }

  if (raw.length <= 1) return raw;
  raw.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: ByteSpan[] = [raw[0]!];
  for (let i = 1; i < raw.length; i++) {
    const next = raw[i]!;
    const prev = merged[merged.length - 1]!;
    if (next.start <= prev.end) {
      prev.end = Math.max(prev.end, next.end);
    } else {
      merged.push({ ...next });
    }
  }
  return merged;
}

const HEREDOC_PLAIN_NODES = new Set(["StringNode", "XStringNode"]);
const HEREDOC_INTERP_NODES = new Set([
  "InterpolatedStringNode",
  "InterpolatedXStringNode",
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isOutOfRangeHeredoc(node: any, rangeEnd: number): boolean {
  const closingEnd =
    node.closingLoc && typeof node.closingLoc.startOffset === "number"
      ? node.closingLoc.startOffset + node.closingLoc.length
      : 0;
  if (closingEnd > rangeEnd) return true;
  const contentEnd =
    node.contentLoc && typeof node.contentLoc.startOffset === "number"
      ? node.contentLoc.startOffset + node.contentLoc.length
      : 0;
  if (contentEnd > rangeEnd) return true;
  if (Array.isArray(node.parts)) {
    for (const part of node.parts) {
      const loc = part?.location;
      if (loc && typeof loc.startOffset === "number" && loc.startOffset + loc.length > rangeEnd) {
        return true;
      }
    }
  }
  return false;
}

function serializeOutOfRangeHeredocs(
  root: Node,
  rangeEnd: number,
  ctx: LintContext
): string[] {
  const out: string[] = [];

  const visit = (cur: Node): void => {
    const type = cur.constructor.name;
    if (HEREDOC_PLAIN_NODES.has(type) && isOutOfRangeHeredoc(cur, rangeEnd)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const lit = cur as any;
      const bodyBytes =
        lit.contentLoc &&
        typeof lit.contentLoc.startOffset === "number" &&
        lit.contentLoc.length > 0
          ? ctx.buffer
              .subarray(
                lit.contentLoc.startOffset,
                lit.contentLoc.startOffset + lit.contentLoc.length
              )
              .toString("utf8")
          : "";
      out.push(`\0${bodyBytes}`);
      return;
    }

    if (HEREDOC_INTERP_NODES.has(type) && isOutOfRangeHeredoc(cur, rangeEnd)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const interp = cur as any;
      const chunks: string[] = [];
      for (const part of interp.parts ?? []) {
        const pType = part?.constructor?.name;
        if (pType === "StringNode") {
          const loc = part.contentLoc ?? part.location;
          if (loc && typeof loc.startOffset === "number" && loc.length > 0) {
            chunks.push(
              ctx.buffer
                .subarray(loc.startOffset, loc.startOffset + loc.length)
                .toString("utf8")
            );
          }
        } else if (pType === "EmbeddedStatementsNode") {
          const inner = part.statements
            ? normalizeNodeSlice(part.statements, ctx)
            : "";
          chunks.push(`#{${inner ?? ""}}`);
        } else if (
          part?.location &&
          typeof part.location.startOffset === "number" &&
          part.location.length > 0
        ) {
          chunks.push(
            ctx.buffer
              .subarray(
                part.location.startOffset,
                part.location.startOffset + part.location.length
              )
              .toString("utf8")
          );
        }
      }
      out.push(`\0${chunks.join("")}`);
      return;
    }

    for (const child of cur.compactChildNodes()) {
      if (child) visit(child);
    }
  };

  visit(root);
  return out;
}

function normalizeNodeSlice(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  stmtsNode: any,
  ctx: LintContext
): string | null {
  if (!stmtsNode || !stmtsNode.location) return null;

  const start = stmtsNode.location.startOffset;
  const end = start + stmtsNode.location.length;
  const comments: ByteSpan[] = (ctx.comments ?? [])
    .filter(
      (c) =>
        c.location.startOffset >= start &&
        c.location.startOffset + c.location.length <= end
    )
    .map((c) => ({
      start: c.location.startOffset,
      end: c.location.startOffset + c.location.length,
    }));

  // H4: Preserve exact bytes inside string/symbol/regex/xstring literals while
  // collapsing whitespace and stripping comments only in code segments.
  const literals = collectLiteralSpans(stmtsNode, start, end);

  type Segment = { start: number; end: number; kind: "comment" | "literal" };
  const special: Segment[] = [
    ...literals.map((s) => ({ ...s, kind: "literal" as const })),
    ...comments.map((s) => ({ ...s, kind: "comment" as const })),
  ].sort((a, b) => a.start - b.start || (a.kind === "literal" ? -1 : 1));

  const parts: string[] = [];
  let cursor = start;
  const pushCode = (from: number, to: number): void => {
    if (to <= from) return;
    const rawCode = ctx.buffer.subarray(from, to).toString("utf8");
    const collapsed = rawCode.replace(/\s+/g, " ");
    if (collapsed.length > 0) parts.push(collapsed);
  };

  for (const seg of special) {
    if (seg.end <= cursor) continue;
    if (seg.start > cursor) {
      pushCode(cursor, seg.start);
    }
    const segStart = Math.max(cursor, seg.start);
    if (seg.kind === "literal") {
      parts.push(ctx.buffer.subarray(segStart, seg.end).toString("utf8"));
    } else {
      parts.push(" ");
    }
    cursor = Math.max(cursor, seg.end);
  }
  if (cursor < end) {
    pushCode(cursor, end);
  }

  // Collapse boundary spaces introduced around stripped comments without touching
  // spaces inside literal segments.
  let out = "";
  for (const part of parts) {
    if (part === " ") {
      if (out.length > 0 && !out.endsWith(" ")) out += " ";
    } else {
      out += part;
    }
  }

  // VH1: Append out-of-range heredoc bodies (`contentLoc` / parts past `end`)
  // in AST order so distinct heredocs never collapse to their opener line.
  const heredocSuffixes = serializeOutOfRangeHeredocs(stmtsNode, end, ctx);
  const normalized = out.trim() + heredocSuffixes.join("");
  return normalized.length > 0 ? normalized : null;
}

function normalizeBranchStatements(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  stmtsNode: any,
  ctx: LintContext
): string | null {
  if (!stmtsNode || !stmtsNode.location) return null;
  if (stmtsNode.constructor?.name === "StatementsNode") {
    if (!Array.isArray(stmtsNode.body) || stmtsNode.body.length === 0) {
      return null;
    }
  }
  if (hasUnsafeBranchNode(stmtsNode)) {
    return null;
  }

  return normalizeNodeSlice(stmtsNode, ctx);
}

interface BranchEntry {
  normalized: string;
  startOffset: number;
  length: number;
  line: number;
}

export const duplicateBranchRule: LintRule = {
  code: "Lint/DuplicateBranch",
  description:
    "Flags duplicate non-empty branch bodies in `if`/`elsif`/`else`, `unless`/`else`, `case`/`when`/`else`, and `case`/`in`/`else` statements.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/duplicate_branch",
  nodeTypes: ["IfNode", "UnlessNode", "CaseNode", "CaseMatchNode"],
  check(node, ctx) {
    const type = node.constructor?.name;
    const branches: BranchEntry[] = [];

    const pushBranch = (
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      stmtsNode: any
    ): void => {
      const normalized = normalizeBranchStatements(stmtsNode, ctx);
      if (!normalized || !stmtsNode?.location) return;
      branches.push({
        normalized,
        startOffset: stmtsNode.location.startOffset,
        length: stmtsNode.location.length,
        line: byteOffsetToOneBasedLine(ctx.buffer, stmtsNode.location.startOffset),
      });
    };

    if (type === "IfNode") {
      // Only inspect the root `if` of an `if`/`elsif`/`else` chain
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const parent = ctx.ancestors[ctx.ancestors.length - 1] as any;
      if (
        parent?.constructor?.name === "IfNode" &&
        parent.subsequent === node
      ) {
        return;
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let cur: any = node;
      let guard = 0;
      while (cur && guard < 128) {
        guard++;
        const curType = cur.constructor?.name;
        if (curType === "IfNode") {
          pushBranch(cur.statements);
          cur = cur.subsequent;
        } else if (curType === "ElseNode") {
          pushBranch(cur.statements);
          break;
        } else {
          break;
        }
      }
    } else if (type === "UnlessNode") {
      if (node.elseClause?.constructor?.name === "ElseNode") {
        pushBranch(node.statements);
        pushBranch(node.elseClause.statements);
      }
    } else if (type === "CaseNode") {
      for (const cond of node.conditions ?? []) {
        if (cond?.constructor?.name === "WhenNode") {
          pushBranch(cond.statements);
        }
      }
      if (node.elseClause?.constructor?.name === "ElseNode") {
        pushBranch(node.elseClause.statements);
      }
    } else if (type === "CaseMatchNode") {
      for (const cond of node.conditions ?? []) {
        if (
          cond?.constructor?.name === "InNode" &&
          !patternBindsLocalVariables(cond.pattern)
        ) {
          pushBranch(cond.statements);
        }
      }
      if (node.elseClause?.constructor?.name === "ElseNode") {
        pushBranch(node.elseClause.statements);
      }
    }

    if (branches.length < 2) return;

    const seen = new Map<string, number>();
    for (const branch of branches) {
      const firstLine = seen.get(branch.normalized);
      if (firstLine !== undefined) {
        ctx.report({
          code: this.code,
          message: `Duplicate branch body detected (matches branch on line ${firstLine}) — combine the conditions or fix the copy-paste logic.`,
          severity: this.defaultSeverity,
          startOffset: branch.startOffset,
          length: branch.length,
        });
      } else {
        seen.set(branch.normalized, branch.line);
      }
    }
  },
};
