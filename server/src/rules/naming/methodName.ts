import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const RUBY_OPERATOR_METHODS = new Set([
  "==",
  "!=",
  "===",
  "<=>",
  "<",
  "<=",
  ">",
  ">=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "**",
  "+@",
  "-@",
  "~",
  "~@",
  "!",
  "!@",
  "!~",
  "=~",
  "&",
  "|",
  "^",
  "<<",
  ">>",
  "[]",
  "[]=",
  "`",
]);

const SNAKE_CASE_METHOD_REGEX =
  /^(?:_*[\p{Ll}\p{Lo}][\p{Ll}\p{Lo}0-9_]*|_+[0-9]*)[?!=]?$/u;

export const methodNameRule: LintRule = {
  code: "Naming/MethodName",
  description:
    "Flags `def` method names that do not follow Ruby `snake_case` conventions (allowing operator methods).",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "naming/method_name",
  nodeTypes: ["DefNode"],
  check(node, ctx) {
    const name = typeof node.name === "string" ? node.name : "";
    if (name.length === 0) return;
    if (RUBY_OPERATOR_METHODS.has(name)) return;
    if (SNAKE_CASE_METHOD_REGEX.test(name)) return;

    const loc = node.nameLoc ?? node.location;
    ctx.report({
      code: this.code,
      message: `Use snake_case for method names instead of \`${name}\`.`,
      severity: this.defaultSeverity,
      startOffset: loc.startOffset,
      length: loc.length,
    });
  },
};
