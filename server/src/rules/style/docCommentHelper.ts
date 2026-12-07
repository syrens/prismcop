import type { PrismCommentToken } from "../../types.js";

const MAGIC_OR_DIRECTIVE_COMMENT_REGEX =
  /^(?:#!|#\s*(?:-\*-\s*)?(?:frozen_string_literal|(?:en)?coding|typed|warn_indent|shareable_constant_value)\s*[:=]|#\s*(?:rubocop|prismcop):(?:disable|enable|todo)\b)/i;

function findCommentContainingByte(
  comments: readonly PrismCommentToken[],
  byteOffset: number
): PrismCommentToken | null {
  // Prism comments are sorted ascending by startOffset -> binary search
  let lo = 0;
  let hi = comments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const c = comments[mid]!;
    const start = c.location.startOffset;
    const end = start + c.location.length;
    if (byteOffset < start) {
      hi = mid - 1;
    } else if (byteOffset >= end) {
      lo = mid + 1;
    } else {
      return c;
    }
  }
  return null;
}

/**
 * Checks whether there is a contiguous leading `#` documentation comment block
 * (or `=begin ... =end` embedded doc block) immediately above `nodeStartOffset`
 * (0 blank lines allowed), ignoring magic comments (`# frozen_string_literal: true`,
 * `# encoding:`, `# typed:`, etc.) and linter directives (`# rubocop:disable`,
 * `# prismcop:disable`). When Prism comment tokens are provided, verifies that
 * candidate lines belong to actual parsed comments rather than multiline strings.
 */
export function hasLeadingDocComment(
  buf: Buffer,
  nodeStartOffset: number,
  comments?: readonly PrismCommentToken[]
): boolean {
  // Walk back to start of the line containing `nodeStartOffset`
  let lineStart = Math.max(0, Math.min(nodeStartOffset, buf.length));
  while (lineStart > 0 && buf[lineStart - 1] !== 0x0a) {
    lineStart--;
  }

  // No lines above line 0
  if (lineStart === 0) return false;

  // Walk upward across contiguous comment lines immediately above the definition
  let prevLineEnd = lineStart - 1; // points at the `\n` ending the line above
  while (prevLineEnd >= 0) {
    let prevStart = prevLineEnd;
    while (prevStart > 0 && buf[prevStart - 1] !== 0x0a) {
      prevStart--;
    }

    let contentStart = prevStart;
    if (
      contentStart === 0 &&
      buf.length >= 3 &&
      buf[0] === 0xef &&
      buf[1] === 0xbb &&
      buf[2] === 0xbf
    ) {
      contentStart = 3;
    }

    const contentEnd =
      prevLineEnd > contentStart && buf[prevLineEnd - 1] === 0x0d
        ? prevLineEnd - 1
        : prevLineEnd;

    const lineText = buf.subarray(contentStart, contentEnd).toString("utf8");
    const trimmed = lineText.trim();

    if (trimmed.length === 0) {
      return false;
    }

    // Compute byte offset of the first non-whitespace byte on this line
    let firstNonWsByte = contentStart;
    while (
      firstNonWsByte < contentEnd &&
      (buf[firstNonWsByte] === 0x20 || buf[firstNonWsByte] === 0x09)
    ) {
      firstNonWsByte++;
    }

    // Support `=begin ... =end` embedded documentation comments via Prism tokens
    if (trimmed.startsWith("=end") && comments) {
      const embDoc = findCommentContainingByte(comments, firstNonWsByte);
      if (embDoc) {
        const text = buf
          .subarray(
            embDoc.location.startOffset,
            embDoc.location.startOffset + embDoc.location.length
          )
          .toString("utf8");
        if (text.startsWith("=begin")) {
          return true;
        }
      }
      return false;
    }

    if (!trimmed.startsWith("#")) {
      return false;
    }

    // Reject lines starting with `#` inside multiline strings or heredocs
    if (comments) {
      const token = findCommentContainingByte(comments, firstNonWsByte);
      if (!token) {
        return false;
      }
    }

    if (!MAGIC_OR_DIRECTIVE_COMMENT_REGEX.test(trimmed)) {
      return true;
    }

    if (prevStart === 0) break;
    prevLineEnd = prevStart - 1;
  }

  return false;
}
