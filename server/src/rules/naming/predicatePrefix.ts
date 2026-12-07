import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const PREDICATE_PREFIX_REGEX = /^(is|has|have)_([a-z_][a-z0-9_]*)\?$/;

export const predicatePrefixRule: LintRule = {
  code: "Naming/PredicatePrefix",
  description:
    "Flags predicate methods prefixed with `is_`, `has_`, or `have_` ending in `?` (e.g. `is_admin?` -> `admin?`).",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "naming/predicate_prefix",
  nodeTypes: ["DefNode"],
  check(node, ctx) {
    const name = typeof node.name === "string" ? node.name : "";
    const match = name.match(PREDICATE_PREFIX_REGEX);
    if (!match) return;

    const suggested = `${match[2]!}?`;
    const loc = node.nameLoc ?? node.location;
    ctx.report({
      code: this.code,
      message: `Rename \`${name}\` to \`${suggested}\` (avoid \`${match[1]!}_\` prefix on predicate methods).`,
      severity: this.defaultSeverity,
      startOffset: loc.startOffset,
      length: loc.length,
    });
  },
};
