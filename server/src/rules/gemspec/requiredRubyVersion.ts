import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

export const requiredRubyVersionRule: LintRule = {
  code: "Gemspec/RequiredRubyVersion",
  description:
    "Flags `.gemspec` files missing `spec.required_ruby_version = ...`.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "gemspec/required_ruby_version",
  defaultInclude: ["*.gemspec"],
  nodeTypes: ["ProgramNode"],
  check(node, ctx) {
    if (ctx.source.trim().length === 0) return;

    let hasRequiredRubyVersion = false;
    let specBlockNode: Node | null = null;

    const stack: Node[] = [node];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const n = cur as any;
      if (cur.constructor.name === "CallNode") {
        if (n.name === "required_ruby_version=") {
          hasRequiredRubyVersion = true;
          break;
        }
        if (
          !specBlockNode &&
          n.name === "new" &&
          n.receiver?.constructor?.name === "ConstantPathNode" &&
          n.receiver.name === "Specification"
        ) {
          specBlockNode = cur;
        }
      }
      const children = cur.compactChildNodes();
      for (let i = children.length - 1; i >= 0; i--) {
        if (children[i]) stack.push(children[i]!);
      }
    }

    if (hasRequiredRubyVersion) return;

    const targetLoc = specBlockNode?.location ?? node.location;
    ctx.report({
      code: this.code,
      message:
        "Specify `required_ruby_version` in your gemspec (e.g. `spec.required_ruby_version = '>= 3.0'`).",
      severity: this.defaultSeverity,
      startOffset: targetLoc.startOffset,
      length: Math.max(1, targetLoc.length),
    });
  },
};
