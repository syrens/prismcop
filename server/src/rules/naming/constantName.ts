import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const SCREAMING_SNAKE_CASE_REGEX = /^[A-Z][A-Z0-9_]*$/;
const CAMEL_CASE_ALIAS_REGEX = /^[A-Z][a-zA-Z0-9]*$/;

const CLASS_CREATOR_RECEIVERS = new Set(["Class", "Module", "Struct", "Data"]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isClassOrModuleAliasValue(value: any): boolean {
  if (!value) return false;
  const type = value.constructor?.name;
  if (type === "ConstantReadNode" || type === "ConstantPathNode") {
    return true;
  }
  if (type === "CallNode") {
    if (value.receiver === null && value.name === "DelegateClass") {
      return true;
    }
    const recvType = value.receiver?.constructor?.name;
    const recvName =
      recvType === "ConstantReadNode" ||
      (recvType === "ConstantPathNode" && value.receiver.parent === null)
        ? value.receiver.name
        : null;
    if (
      recvName &&
      CLASS_CREATOR_RECEIVERS.has(recvName) &&
      (value.name === "new" || value.name === "define")
    ) {
      return true;
    }
  }
  return false;
}

export const constantNameRule: LintRule = {
  code: "Naming/ConstantName",
  description:
    "Flags constant assignments not in `SCREAMING_SNAKE_CASE` (allowing `CamelCase` class/module/struct aliases).",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "naming/constant_name",
  nodeTypes: ["ConstantWriteNode"],
  check(node, ctx) {
    const name = typeof node.name === "string" ? node.name : "";
    if (name.length === 0) return;
    if (SCREAMING_SNAKE_CASE_REGEX.test(name)) return;

    if (
      CAMEL_CASE_ALIAS_REGEX.test(name) &&
      isClassOrModuleAliasValue(node.value)
    ) {
      return;
    }

    const loc = node.nameLoc ?? node.location;
    ctx.report({
      code: this.code,
      message: `Use SCREAMING_SNAKE_CASE for constants instead of \`${name}\`.`,
      severity: this.defaultSeverity,
      startOffset: loc.startOffset,
      length: loc.length,
    });
  },
};
