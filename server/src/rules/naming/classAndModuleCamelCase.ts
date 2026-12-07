import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractConstantSegments(node: any): string[] {
  if (!node) return [];
  const type = node.constructor?.name;
  if (type === "ConstantReadNode" && typeof node.name === "string") {
    return [node.name];
  }
  if (type === "ConstantPathNode" && typeof node.name === "string") {
    return [...extractConstantSegments(node.parent), node.name];
  }
  return [];
}

export const classAndModuleCamelCaseRule: LintRule = {
  code: "Naming/ClassAndModuleCamelCase",
  description:
    "Flags class and module names containing underscores instead of `CamelCase`.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "naming/class_and_module_camel_case",
  nodeTypes: ["ClassNode", "ModuleNode"],
  check(node, ctx) {
    const segments = extractConstantSegments(node.constantPath);
    const badSegment =
      segments.find((s) => s.includes("_")) ??
      (typeof node.name === "string" && node.name.includes("_")
        ? node.name
        : null);

    if (!badSegment) return;

    const kind = node.constructor.name === "ModuleNode" ? "module" : "class";
    const loc = node.constantPath?.location ?? node.location;
    ctx.report({
      code: this.code,
      message: `Use CamelCase for ${kind} names instead of \`${badSegment}\`.`,
      severity: this.defaultSeverity,
      startOffset: loc.startOffset,
      length: loc.length,
    });
  },
};
