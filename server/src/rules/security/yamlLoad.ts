import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isYamlConstant(receiver: any): boolean {
  if (!receiver) return false;
  const type = receiver.constructor?.name;
  if (type === "ConstantReadNode" && receiver.name === "YAML") return true;
  if (
    type === "ConstantPathNode" &&
    receiver.parent === null &&
    receiver.name === "YAML"
  ) {
    return true;
  }
  return false;
}

export const yamlLoadRule: LintRule = {
  code: "Security/YAMLLoad",
  description:
    "Flags unsafe `YAML.load(...)` calls on Ruby <= 3.0 (Psych < 4), with unsafe quick-fix to `YAML.safe_load(...)`.",
  defaultSeverity: DiagnosticSeverity.Error,
  maxRubyVersion: 3.0,
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "load") return;
    if (!node.messageLoc) return;
    if (!isYamlConstant(node.receiver)) return;

    const argList = node.arguments_?.arguments_ ?? [];
    const canFix = argList.length <= 1;

    ctx.report({
      code: this.code,
      message:
        "Prefer `YAML.safe_load` over `YAML.load` to prevent unsafe object deserialization.",
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
      fix: canFix
        ? {
            startOffset: node.messageLoc.startOffset,
            endOffset: node.messageLoc.startOffset + node.messageLoc.length,
            newText: "safe_load",
            safe: false,
          }
        : undefined,
    });
  },
};
