import { DiagnosticSeverity } from "vscode-languageserver/node";
import { isRubyVersionAtLeast } from "../../config.js";
import type { LintRule } from "../../types.js";

const PLAIN_SYMBOL_KEY_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const RUBY22_SYMBOL_KEY_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*[?!]?$/;

export const hashSyntaxRule: LintRule = {
  code: "Style/HashSyntax",
  description:
    "Enforces Ruby 1.9+ shorthand hash syntax (`foo: bar`) over hash rockets (`:foo => bar`) for symbol keys.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "style/hash_syntax",
  minRubyVersion: { major: 1, minor: 9 },
  nodeTypes: ["AssocNode"],
  check(node, ctx) {
    // Only flag entries using explicit `=>` hash rocket operator
    if (!node.operatorLoc) return;

    const key = node.key;
    if (key?.constructor?.name !== "SymbolNode") return;
    // Skip quoted symbols like `:"foo-bar" => 1` or already-shorthand `foo: 1`
    if (!key.openingLoc || key.closingLoc) return;

    const symName = key.unescaped?.value;
    if (typeof symName !== "string") return;

    const effectiveRuby =
      ctx.targetRubyVersionParts !== undefined
        ? ctx.targetRubyVersionParts
        : ctx.targetRubyVersion;
    const keyRegex = isRubyVersionAtLeast(effectiveRuby, { major: 2, minor: 2 })
      ? RUBY22_SYMBOL_KEY_REGEX
      : PLAIN_SYMBOL_KEY_REGEX;
    if (!keyRegex.test(symName)) return;

    const keyStart = key.location.startOffset;
    const opEnd = node.operatorLoc.startOffset + node.operatorLoc.length;
    const nextByte = opEnd < ctx.buffer.length ? ctx.buffer[opEnd] : undefined;
    const needsSpace =
      nextByte !== undefined &&
      nextByte !== 0x20 &&
      nextByte !== 0x09 &&
      nextByte !== 0x0a &&
      nextByte !== 0x0d;

    ctx.report({
      code: this.code,
      message: `Use the new Ruby 1.9 hash syntax (\`${symName}:\`).`,
      severity: this.defaultSeverity,
      startOffset: keyStart,
      length: opEnd - keyStart,
      fix: {
        startOffset: keyStart,
        endOffset: opEnd,
        newText: needsSpace ? `${symName}: ` : `${symName}:`,
        safe: true,
      },
    });
  },
};
