import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { ByteSpan, LintRule } from "../../types.js";

const STRING_LITERAL_NODE_TYPES = new Set([
  "StringNode",
  "InterpolatedStringNode",
  "XStringNode",
  "InterpolatedXStringNode",
]);

function collectMultilineStringSpans(root: Node, buf: Buffer): ByteSpan[] {
  const spans: ByteSpan[] = [];
  const stack: Node[] = [root];

  while (stack.length > 0) {
    const node = stack.pop()!;
    if (STRING_LITERAL_NODE_TYPES.has(node.constructor.name)) {
      const start = node.location.startOffset;
      const end = start + node.location.length;
      // Only track string/heredoc nodes that span multiple lines
      const sub = buf.subarray(start, end);
      if (sub.includes(0x0a)) {
        spans.push({ startOffset: start, endOffset: end });
      }
      // For heredocs, `node.location` is only the opening `<<~EOS` token on line N,
      // while the heredoc body begins on line N+1 (`contentLoc.startOffset` or past the first `\n`).
      const locNode = node as unknown as {
        contentLoc?: { startOffset: number; length: number } | null;
        closingLoc?: { startOffset: number; length: number } | null;
      };
      if (locNode.closingLoc) {
        const closingEnd =
          locNode.closingLoc.startOffset + locNode.closingLoc.length;
        if (closingEnd > end) {
          let bodyStart = locNode.contentLoc?.startOffset ?? end;
          if (bodyStart <= end) {
            let nl = end;
            while (nl < closingEnd && buf[nl] !== 0x0a) {
              nl++;
            }
            bodyStart = nl < closingEnd ? nl + 1 : closingEnd;
          }
          if (closingEnd > bodyStart) {
            spans.push({ startOffset: bodyStart, endOffset: closingEnd });
          }
        }
      }
    }

    const children = node.compactChildNodes();
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) stack.push(child);
    }
  }

  return spans;
}

function isInsideAnySpan(
  startOffset: number,
  endOffset: number,
  spans: readonly ByteSpan[]
): boolean {
  for (const span of spans) {
    if (startOffset >= span.startOffset && endOffset <= span.endOffset) {
      return true;
    }
  }
  return false;
}

export const trailingWhitespaceRule: LintRule = {
  code: "Layout/TrailingWhitespace",
  description:
    "Flags trailing horizontal whitespace (spaces or tabs) at the end of lines.",
  defaultSeverity: DiagnosticSeverity.Information,
  nodeTypes: ["ProgramNode"],
  check(node, ctx) {
    const buf = ctx.buffer;
    if (buf.length === 0) return;

    const stringSpans = collectMultilineStringSpans(node, buf);
    let lineStart = 0;

    while (lineStart < buf.length) {
      let lineEnd = lineStart;
      while (lineEnd < buf.length && buf[lineEnd] !== 0x0a) {
        lineEnd++;
      }

      const contentEnd =
        lineEnd > lineStart && buf[lineEnd - 1] === 0x0d
          ? lineEnd - 1
          : lineEnd;

      let wsStart = contentEnd;
      while (
        wsStart > lineStart &&
        (buf[wsStart - 1] === 0x20 || buf[wsStart - 1] === 0x09)
      ) {
        wsStart--;
      }

      if (
        wsStart < contentEnd &&
        !isInsideAnySpan(wsStart, contentEnd, stringSpans)
      ) {
        ctx.report({
          code: this.code,
          message:
            "Trailing whitespace — remove extra spaces or tabs at the end of the line.",
          severity: this.defaultSeverity,
          startOffset: wsStart,
          length: contentEnd - wsStart,
          fix: {
            startOffset: wsStart,
            endOffset: contentEnd,
            newText: "",
            safe: true,
          },
        });
      }

      lineStart = lineEnd < buf.length ? lineEnd + 1 : buf.length;
    }
  },
};
