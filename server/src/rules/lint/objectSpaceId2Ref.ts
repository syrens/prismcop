import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isObjectSpaceConstant(receiver: any): boolean {
  if (!receiver) return false;
  const type = receiver.constructor?.name;
  if (type === "ConstantReadNode" && receiver.name === "ObjectSpace") {
    return true;
  }
  if (
    type === "ConstantPathNode" &&
    receiver.parent === null &&
    receiver.name === "ObjectSpace"
  ) {
    return true;
  }
  return false;
}

export const objectSpaceId2RefRule: LintRule = {
  code: "Lint/ObjectSpaceId2Ref",
  description:
    "Flags `ObjectSpace._id2ref` / `::ObjectSpace._id2ref`, which is deprecated in Ruby 4.0 and removed in Ruby 4.1.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/object_space_id2_ref",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "_id2ref") return;
    if (!isObjectSpaceConstant(node.receiver)) return;

    ctx.report({
      code: this.code,
      message:
        "Avoid `ObjectSpace._id2ref` — deprecated in Ruby 4.0 and removed in Ruby 4.1. Keep explicit object references or use `ObjectSpace::WeakMap` instead.",
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
