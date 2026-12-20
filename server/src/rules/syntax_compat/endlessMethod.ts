import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { FixEdit, LintRule } from "../../types.js";

function extractLineIndent(buf: Buffer, startOffset: number): string {
  let lineStart = startOffset;
  while (lineStart > 0 && buf[lineStart - 1] !== 0x0a) {
    lineStart--;
  }
  const before = buf.subarray(lineStart, startOffset).toString("utf8");
  const match = before.match(/^([ \t]*)/);
  return match?.[1] ?? "";
}

export const endlessMethodRule: LintRule = {
  code: "SyntaxCompat/EndlessMethod",
  description:
    "Flags endless method definitions (`def foo = bar`) introduced in Ruby 3.0.",
  defaultSeverity: DiagnosticSeverity.Error,
  maxRubyVersion: { major: 2, minor: 7 },
  nodeTypes: ["DefNode"],
  check(node, ctx) {
    if (!node.equalLoc) return;

    const fullText = ctx.nodeText(node);
    let fix: FixEdit | undefined;

    if (!fullText.includes("\n") && node.body) {
      const eol = ctx.source.includes("\r\n") ? "\r\n" : "\n";
      const indent = extractLineIndent(ctx.buffer, node.location.startOffset);
      const headerText = ctx
        .nodeText({
          location: {
            startOffset: node.location.startOffset,
            length: node.equalLoc.startOffset - node.location.startOffset,
          },
        })
        .trimEnd();
      const bodyText = ctx.nodeText({ location: node.body.location }).trim();

      if (headerText.length > 0 && bodyText.length > 0) {
        fix = {
          startOffset: node.location.startOffset,
          endOffset: node.location.startOffset + node.location.length,
          newText: `${headerText}${eol}${indent}  ${bodyText}${eol}${indent}end`,
          safe: true,
        };
      }
    }

    ctx.report({
      code: this.code,
      message:
        "Endless method definition (`def foo = ...`) requires Ruby 3.0+ (incompatible with target Ruby version).",
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
      fix,
    });
  },
};
