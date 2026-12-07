import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";
import { hasLeadingDocComment } from "./docCommentHelper.js";

const NON_PUBLIC_MODIFIERS = new Set([
  "private",
  "protected",
  "private_class_method",
]);

function isInsideSingletonClass(ancestors: readonly Node[]): boolean {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const type = ancestors[i]!.constructor.name;
    if (type === "SingletonClassNode") return true;
    if (type === "ClassNode" || type === "ModuleNode") return false;
  }
  return false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function callTargetsMethodName(callNode: any, methodName: string): boolean {
  const args = callNode.arguments_?.arguments_;
  if (!Array.isArray(args)) return false;
  for (const arg of args) {
    const argType = arg?.constructor?.name;
    if (
      (argType === "SymbolNode" || argType === "StringNode") &&
      arg.unescaped?.value === methodName
    ) {
      return true;
    }
  }
  return false;
}

function isNonPublicMethod(
  defNode: Node,
  methodName: string,
  isSingleton: boolean,
  ancestors: readonly Node[]
): boolean {
  const parent = ancestors[ancestors.length - 1];
  const grandparent = ancestors[ancestors.length - 2];

  // Inline modifier: `private def helper; end` or `private_class_method def self.helper; end`
  if (
    parent?.constructor.name === "ArgumentsNode" &&
    grandparent?.constructor.name === "CallNode" &&
    NON_PUBLIC_MODIFIERS.has((grandparent as { name?: string }).name ?? "")
  ) {
    return true;
  }

  // Enclosing StatementsNode visibility directives
  if (parent?.constructor.name === "StatementsNode") {
    const body = (parent as { body?: Node[] }).body;
    if (Array.isArray(body)) {
      const idx = body.indexOf(defNode);

      // 1. Preceding bare visibility switch (`private` / `protected` / `public`)
      for (let i = idx - 1; i >= 0; i--) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const sibling = body[i] as any;
        if (
          sibling?.constructor?.name === "CallNode" &&
          sibling.receiver === null &&
          sibling.arguments_ === null &&
          sibling.block === null
        ) {
          if (sibling.name === "private" || sibling.name === "protected") {
            return true;
          }
          if (sibling.name === "public") {
            break;
          }
        }
      }

      // 2. Subsequent symbol-targeting modifier (`private_class_method :foo`, `private :foo`, `protected :foo`)
      for (let i = idx + 1; i < body.length; i++) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const sibling = body[i] as any;
        if (
          sibling?.constructor?.name === "CallNode" &&
          sibling.receiver === null &&
          sibling.block === null
        ) {
          if (
            isSingleton &&
            sibling.name === "private_class_method" &&
            callTargetsMethodName(sibling, methodName)
          ) {
            return true;
          }
          if (
            !isSingleton &&
            (sibling.name === "private" || sibling.name === "protected") &&
            callTargetsMethodName(sibling, methodName)
          ) {
            return true;
          }
        }
      }
    }
  }

  return false;
}

export const documentationMethodRule: LintRule = {
  code: "Style/DocumentationMethod",
  description:
    "Flags public methods in service, operation, and query objects missing a leading documentation comment.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "style/documentation_method",
  defaultInclude: [
    "app/services/**/*.rb",
    "app/operations/**/*.rb",
    "app/queries/**/*.rb",
  ],
  nodeTypes: ["DefNode"],
  check(node, ctx) {
    const isSingleton =
      node.receiver !== null || isInsideSingletonClass(ctx.ancestors);

    // Exempt standard Ruby constructors (`def initialize`)
    if (node.name === "initialize" && !isSingleton) return;

    if (isNonPublicMethod(node, node.name, isSingleton, ctx.ancestors)) return;
    if (hasLeadingDocComment(ctx.buffer, node.location.startOffset, ctx.comments)) {
      return;
    }

    const startOffset =
      node.defKeywordLoc?.startOffset ?? node.location.startOffset;
    const endOffset = node.nameLoc
      ? node.nameLoc.startOffset + node.nameLoc.length
      : startOffset + (node.defKeywordLoc?.length ?? node.location.length);

    const prefix = isSingleton ? "." : "#";
    ctx.report({
      code: this.code,
      message: `Missing method documentation comment for \`${prefix}${node.name}\`. Document expected arguments and return value.`,
      severity: this.defaultSeverity,
      startOffset,
      length: Math.max(1, endOffset - startOffset),
    });
  },
};
