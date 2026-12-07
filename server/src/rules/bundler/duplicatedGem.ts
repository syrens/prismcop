import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

function computeOneBasedLine(buf: Buffer, byteOffset: number): number {
  let line = 1;
  const end = Math.min(byteOffset, buf.length);
  for (let i = 0; i < end; i++) {
    if (buf[i] === 0x0a) line++;
  }
  return line;
}

export const duplicatedGemRule: LintRule = {
  code: "Bundler/DuplicatedGem",
  description:
    "Flags duplicate `gem 'name'` declarations within the same Gemfile.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "bundler/duplicated_gem",
  defaultInclude: ["Gemfile", "*.gemspec"],
  nodeTypes: ["ProgramNode"],
  check(node, ctx) {
    const seen = new Map<string, number>();

    const walk = (cur: Node): void => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const n = cur as any;
      const type = cur.constructor.name;

      // Skip mutually exclusive conditional branches (`if/unless/case`) to avoid false positives
      if (type === "IfNode" || type === "UnlessNode" || type === "CaseNode") {
        return;
      }

      if (type === "CallNode" && n.receiver === null && n.name === "gem") {
        const firstArg = n.arguments_?.arguments_?.[0];
        if (
          firstArg?.constructor?.name === "StringNode" &&
          typeof firstArg.unescaped?.value === "string"
        ) {
          const gemName = firstArg.unescaped.value;
          const prevLine = seen.get(gemName);
          if (prevLine !== undefined) {
            ctx.report({
              code: this.code,
              message: `Gem \`${gemName}\` requirements already given on line ${prevLine}.`,
              severity: this.defaultSeverity,
              startOffset: n.location.startOffset,
              length: n.location.length,
            });
          } else {
            seen.set(gemName, computeOneBasedLine(ctx.buffer, n.location.startOffset));
          }
        }
      }

      for (const child of cur.compactChildNodes()) {
        if (child) walk(child);
      }
    };

    walk(node);
  },
};
