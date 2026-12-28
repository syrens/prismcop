import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { FixEdit, LintRule } from "../../types.js";

const FROZEN_MAGIC_REGEX =
  /^#\s*(?:-\*-\s*.*?\b)?frozen_string_literal\s*:\s*(true|false)\b/i;

const ENCODING_OR_SHEBANG_REGEX =
  /^(?:#!|#\s*(?:-\*-\s*)?(?:en)?coding\s*[:=])/i;

const NON_RUBY_TEMPLATE_EXT_RE =
  /\.(?:erb|rhtml|rxml|haml|slim|liquid)$/i;

interface LineInfo {
  startByte: number;
  endByte: number; // excludes trailing \r and \n
  fullEndByte: number; // includes trailing \r\n or \n
  text: string;
}

function splitLinesWithBytes(buf: Buffer): LineInfo[] {
  const lines: LineInfo[] = [];
  let start = 0;
  // Skip UTF-8 BOM if present at byte 0
  if (
    buf.length >= 3 &&
    buf[0] === 0xef &&
    buf[1] === 0xbb &&
    buf[2] === 0xbf
  ) {
    start = 3;
  }

  let i = start;
  while (i < buf.length) {
    let lineEnd = i;
    while (lineEnd < buf.length && buf[lineEnd] !== 0x0a) {
      lineEnd++;
    }
    const contentEnd =
      lineEnd > i && buf[lineEnd - 1] === 0x0d ? lineEnd - 1 : lineEnd;
    const fullEnd = lineEnd < buf.length ? lineEnd + 1 : lineEnd;
    lines.push({
      startByte: i,
      endByte: contentEnd,
      fullEndByte: fullEnd,
      text: buf.subarray(i, contentEnd).toString("utf8"),
    });
    i = fullEnd;
  }

  return lines;
}

export const frozenStringLiteralCommentRule: LintRule = {
  code: "Style/FrozenStringLiteralComment",
  description:
    "Enforces the presence (or absence) of the `# frozen_string_literal: true` magic comment on Ruby 2.3+.",
  defaultSeverity: DiagnosticSeverity.Information,
  minRubyVersion: { major: 2, minor: 3 },
  nodeTypes: ["ProgramNode"],
  check(_node, ctx) {
    if (
      NON_RUBY_TEMPLATE_EXT_RE.test(ctx.filePath.trim()) ||
      NON_RUBY_TEMPLATE_EXT_RE.test(ctx.relativePath.trim())
    ) {
      return;
    }

    const contentWithoutBom =
      ctx.source.charCodeAt(0) === 0xfeff ? ctx.source.slice(1) : ctx.source;
    if (contentWithoutBom.trim().length === 0) return;

    const opts = ctx.copOptions?.(this.code);
    const rawStyle = opts?.["EnforcedStyle"];
    const enforcedStyle: "always" | "always_true" | "never" =
      rawStyle === "never"
        ? "never"
        : rawStyle === "always_true"
          ? "always_true"
          : "always";

    const lines = splitLinesWithBytes(ctx.buffer);
    if (lines.length === 0) return;

    const eol = ctx.source.includes("\r\n") ? "\r\n" : "\n";
    let frozenLine: LineInfo | null = null;
    let frozenEnabled = false;
    let insertAfterLine: LineInfo | null = null;

    // Scan leading comment / blank lines before the first non-comment code line
    for (const line of lines) {
      const trimmed = line.text.trim();
      if (trimmed.length === 0) {
        continue;
      }
      if (!trimmed.startsWith("#")) {
        break;
      }
      const match = trimmed.match(FROZEN_MAGIC_REGEX);
      if (match) {
        frozenLine = line;
        frozenEnabled = match[1]!.toLowerCase() === "true";
        break;
      }
      if (ENCODING_OR_SHEBANG_REGEX.test(trimmed)) {
        insertAfterLine = line;
      }
    }

    if (enforcedStyle === "never") {
      if (!frozenLine) return;
      ctx.report({
        code: this.code,
        message:
          "Unnecessary frozen string literal comment — remove `# frozen_string_literal` to match `EnforcedStyle: never`.",
        severity: this.defaultSeverity,
        startOffset: frozenLine.startByte,
        length: frozenLine.endByte - frozenLine.startByte,
        fix: {
          startOffset: frozenLine.startByte,
          endOffset: frozenLine.fullEndByte,
          newText: "",
          safe: true,
        },
      });
      return;
    }

    // EnforcedStyle === "always" | "always_true"
    if (frozenLine) {
      // Match RuboCop: `EnforcedStyle: always` accepts both `true` and `false`;
      // only `EnforcedStyle: always_true` rejects `# frozen_string_literal: false`.
      if (frozenEnabled || enforcedStyle === "always") return;

      // `# frozen_string_literal: false` violates EnforcedStyle: always_true; changing to `true` is unsafe
      let falseFix: FixEdit | undefined;
      const falseMatch = frozenLine.text.match(/\bfalse\b/i);
      if (falseMatch && falseMatch.index !== undefined) {
        const falseStart =
          frozenLine.startByte +
          Buffer.byteLength(frozenLine.text.slice(0, falseMatch.index), "utf8");
        const falseBytes = Buffer.byteLength(falseMatch[0], "utf8");
        falseFix = {
          startOffset: falseStart,
          endOffset: falseStart + falseBytes,
          newText: "true",
          safe: false,
        };
      }

      ctx.report({
        code: this.code,
        message:
          "Use `# frozen_string_literal: true` instead of `# frozen_string_literal: false`.",
        severity: this.defaultSeverity,
        startOffset: frozenLine.startByte,
        length: frozenLine.endByte - frozenLine.startByte,
        fix: falseFix,
      });
      return;
    }

    const firstLine = lines[0]!;
    let insertAt = firstLine.startByte;
    let newText = `# frozen_string_literal: true${eol}${eol}`;

    if (insertAfterLine) {
      insertAt = insertAfterLine.fullEndByte;
      const endsWithNewline =
        insertAfterLine.fullEndByte > insertAfterLine.endByte;
      const nextLine = lines.find((l) => l.startByte === insertAt);
      const nextIsBlank =
        nextLine !== undefined && nextLine.text.trim().length === 0;
      const prefix = endsWithNewline ? "" : eol;
      const suffix = nextIsBlank ? eol : `${eol}${eol}`;
      newText = `${prefix}# frozen_string_literal: true${suffix}`;
    } else if (firstLine.text.trim().length === 0) {
      newText = `# frozen_string_literal: true${eol}`;
    }

    // Use the full UTF-8 byte length of the first Unicode code point so multibyte
    // characters and UTF-16 surrogate pairs are never split in half.
    const firstCodePoint = Array.from(firstLine.text)[0] ?? "";
    const firstCharBytes = Buffer.byteLength(firstCodePoint, "utf8");

    ctx.report({
      code: this.code,
      message:
        "Missing frozen string literal comment — add `# frozen_string_literal: true` at the top of the file.",
      severity: this.defaultSeverity,
      startOffset: firstLine.startByte,
      length: firstCharBytes,
      fix: {
        startOffset: insertAt,
        endOffset: insertAt,
        newText,
        safe: true,
      },
    });
  },
};
