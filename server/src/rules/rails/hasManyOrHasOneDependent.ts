import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const ASSOCIATION_METHODS = new Set(["has_many", "has_one"]);

function isAtClassOrModuleBodyLevel(ancestors: readonly Node[]): boolean {
  let insideClassOrModule = false;
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const type = ancestors[i]!.constructor.name;
    if (type === "DefNode" || type === "LambdaNode") {
      return false;
    }
    if (type === "ClassNode" || type === "ModuleNode") {
      insideClassOrModule = true;
      break;
    }
  }
  return insideClassOrModule;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function hasDependentOrThroughOption(args: readonly any[]): boolean {
  for (const arg of args) {
    const type = arg?.constructor?.name;
    if (type !== "KeywordHashNode" && type !== "HashNode") continue;

    for (const elem of arg.elements ?? []) {
      const elemType = elem?.constructor?.name;
      // Dynamic `**options` splat may carry `:dependent` or `:through`
      if (elemType === "AssocSplatNode") return true;
      if (elemType !== "AssocNode") continue;

      const key = elem.key;
      const keyType = key?.constructor?.name;
      const keyName =
        keyType === "SymbolNode" || keyType === "StringNode"
          ? key.unescaped?.value
          : undefined;
      if (keyName === "dependent" || keyName === "through") {
        return true;
      }
    }
  }
  return false;
}

export const hasManyOrHasOneDependentRule: LintRule = {
  code: "Rails/HasManyOrHasOneDependent",
  description:
    "Flags `has_many` and `has_one` associations missing a `dependent:` option (exempting `through:` associations).",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "rails/has_many_or_has_one_dependent",
  defaultInclude: ["app/models/**/*.rb"],
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.receiver !== null) return;
    if (!ASSOCIATION_METHODS.has(node.name)) return;
    if (!isAtClassOrModuleBodyLevel(ctx.ancestors)) return;

    const args = node.arguments_?.arguments_;
    if (!Array.isArray(args) || args.length === 0) return;

    if (hasDependentOrThroughOption(args)) return;

    ctx.report({
      code: this.code,
      message: `Specify a \`:dependent\` option on \`${node.name}\` to avoid orphaned records or unintended deletion behavior.`,
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
