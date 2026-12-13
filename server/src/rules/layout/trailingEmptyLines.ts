import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const trailingEmptyLinesRule: LintRule = {
  code: "Layout/TrailingEmptyLines",
  description:
    "Ensures non-empty Ruby files end with exactly one trailing newline.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "layout/trailing_empty_lines",
  nodeTypes: ["ProgramNode"],
  check(_node, ctx) {
    const buf = ctx.buffer;
    if (buf.length === 0) return;

    const contentWithoutBom =
      ctx.source.charCodeAt(0) === 0xfeff ? ctx.source.slice(1) : ctx.source;
    if (contentWithoutBom.trim().length === 0) return;

    const eol = ctx.source.includes("\r\n") ? "\r\n" : "\n";

    // Case 1: Missing final newline
    if (buf[buf.length - 1] !== 0x0a) {
      // Highlight the last byte/codepoint on the final line
      let highlightStart = buf.length - 1;
      while (highlightStart > 0 && (buf[highlightStart]! & 0xc0) === 0x80) {
        highlightStart--;
      }
      ctx.report({
        code: this.code,
        message:
          "Final newline missing — add a single trailing newline at the end of the file.",
        severity: this.defaultSeverity,
        startOffset: highlightStart,
        length: buf.length - highlightStart,
        fix: {
          startOffset: buf.length,
          endOffset: buf.length,
          newText: eol,
          safe: true,
        },
      });
      return;
    }

    // Case 2: Multiple trailing blank lines (`\n\n` or `\r\n\r\n` at EOF)
    let cursor = buf.length;
    let newlineCount = 0;
    let firstExtraNewlineStart = buf.length;

    while (cursor > 0 && buf[cursor - 1] === 0x0a) {
      const nlStart = cursor >= 2 && buf[cursor - 2] === 0x0d ? cursor - 2 : cursor - 1;
      newlineCount++;
      if (newlineCount >= 2) {
        firstExtraNewlineStart = nlStart;
      }
      cursor = nlStart;
    }

    if (newlineCount >= 2) {
      const extraCount = newlineCount - 1;
      const keepEnd =
        cursor + (cursor < buf.length && buf[cursor] === 0x0d ? 2 : 1);
      ctx.report({
        code: this.code,
        message: `${extraCount} trailing blank ${extraCount === 1 ? "line" : "lines"} — keep a single trailing newline at the end of the file.`,
        severity: this.defaultSeverity,
        startOffset: firstExtraNewlineStart,
        length: Math.max(1, buf.length - firstExtraNewlineStart),
        fix: {
          startOffset: keepEnd,
          endOffset: buf.length,
          newText: "",
          safe: true,
        },
      });
    }
  },
};
