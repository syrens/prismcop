import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const ENUM_OPTION_KEYS = new Set([
  "prefix",
  "_prefix",
  "suffix",
  "_suffix",
  "default",
  "_default",
  "scopes",
  "_scopes",
  "validate",
  "instance_methods",
]);

function isAtModelClassOrModuleLevel(ancestors: readonly Node[]): boolean {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const type = ancestors[i]!.constructor.name;
    if (type === "DefNode" || type === "LambdaNode") return false;
    if (type === "ClassNode" || type === "ModuleNode") return true;
  }
  return false;
}

export const enumHashRule: LintRule = {
  code: "Rails/EnumHash",
  description:
    "Flags array-backed ActiveRecord `enum` definitions and recommends explicit hash mappings so reordering values never corrupts database integers.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "rails/enum_hash",
  minRailsVersion: 4.1,
  defaultInclude: ["app/models/**/*.rb"],
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.receiver !== null || node.name !== "enum") return;
    if (!isAtModelClassOrModuleLevel(ctx.ancestors)) return;

    const args = node.arguments_?.arguments_;
    if (!Array.isArray(args) || args.length === 0) return;

    // 1. Rails 7.0+ positional syntax: `enum :status, [:draft, :published]`
    if (args.length >= 2) {
      const firstType = args[0]?.constructor?.name;
      const second = args[1];
      if (
        (firstType === "SymbolNode" || firstType === "StringNode") &&
        second?.constructor?.name === "ArrayNode" &&
        second.location
      ) {
        const enumName = args[0].unescaped?.value ?? "enum";
        ctx.report({
          code: this.code,
          message: `Use an explicit hash mapping (e.g. \`{ draft: 0, published: 1 }\`) instead of an array for \`enum :${enumName}\` so reordering values cannot corrupt database integers.`,
          severity: this.defaultSeverity,
          startOffset: second.location.startOffset,
          length: second.location.length,
        });
        return;
      }
    }

    // 2. Rails 4.1–6.x keyword syntax: `enum status: [:draft, :published]`
    for (const arg of args) {
      const argType = arg?.constructor?.name;
      if (argType !== "KeywordHashNode" && argType !== "HashNode") continue;

      for (const elem of arg.elements ?? []) {
        if (elem?.constructor?.name !== "AssocNode") continue;
        const key = elem.key;
        const keyType = key?.constructor?.name;
        const keyName =
          keyType === "SymbolNode" || keyType === "StringNode"
            ? key.unescaped?.value
            : undefined;
        if (!keyName || ENUM_OPTION_KEYS.has(keyName)) continue;

        if (elem.value?.constructor?.name === "ArrayNode" && elem.value.location) {
          ctx.report({
            code: this.code,
            message: `Use an explicit hash mapping (e.g. \`{ draft: 0, published: 1 }\`) instead of an array for \`enum ${keyName}:\` so reordering values cannot corrupt database integers.`,
            severity: this.defaultSeverity,
            startOffset: elem.value.location.startOffset,
            length: elem.value.location.length,
          });
        }
      }
    }
  },
};
