import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule, PrismCommentToken } from "../../types.js";
import { hasLeadingDocComment } from "./docCommentHelper.js";

const EXCLUDED_SUPERCLASSES = new Set([
  "ApplicationRecord",
  "ApplicationController",
  "ApplicationJob",
  "ApplicationMailer",
  "ActionMailer::Base",
  "ActiveRecord::Migration",
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractConstantPathName(node: any): string | null {
  if (!node) return null;
  const type = node.constructor?.name;
  if (type === "ConstantReadNode" && typeof node.name === "string") {
    return node.name;
  }
  if (type === "ConstantPathNode" && typeof node.name === "string") {
    if (!node.parent) return node.name;
    const parentName = extractConstantPathName(node.parent);
    return parentName ? `${parentName}::${node.name}` : node.name;
  }
  // Handle versioned Rails migrations: `ActiveRecord::Migration[7.1]`
  if (type === "CallNode" && node.name === "[]" && node.receiver) {
    return extractConstantPathName(node.receiver);
  }
  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isExcludedRailsClass(node: any): boolean {
  if (node?.constructor?.name !== "ClassNode") return false;
  const superName = extractConstantPathName(node.superclass);
  return superName !== null && EXCLUDED_SUPERCLASSES.has(superName);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isNamespaceWrapperWithDocumentedChildren(
  node: any,
  buf: Buffer,
  comments?: readonly PrismCommentToken[]
): boolean {
  if (node?.constructor?.name !== "ModuleNode") return false;
  const body = node.body;
  if (body?.constructor?.name !== "StatementsNode") return false;
  const stmts = body.body;
  if (!Array.isArray(stmts) || stmts.length === 0) return false;

  // Must only wrap nested class/module definitions
  for (const stmt of stmts) {
    const t = stmt?.constructor?.name;
    if (t !== "ClassNode" && t !== "ModuleNode") {
      return false;
    }
  }

  // Skip wrapper module when every inner class/module is documented or an excluded Rails base class
  return stmts.every((stmt) => {
    if (hasLeadingDocComment(buf, stmt.location.startOffset, comments)) {
      return true;
    }
    if (isExcludedRailsClass(stmt)) return true;
    if (stmt.constructor?.name === "ModuleNode") {
      return isNamespaceWrapperWithDocumentedChildren(stmt, buf, comments);
    }
    return false;
  });
}

function isTopLevelOrNamespaceScoped(ancestors: readonly Node[]): boolean {
  for (const anc of ancestors) {
    const t = anc.constructor.name;
    if (t !== "ProgramNode" && t !== "StatementsNode" && t !== "ModuleNode") {
      return false;
    }
  }
  return true;
}

export const documentationRule: LintRule = {
  code: "Style/Documentation",
  description:
    "Flags top-level classes and modules missing a leading documentation comment.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "style/documentation",
  defaultExclude: [
    "spec/**/*",
    "test/**/*",
    "db/migrate/**/*",
    "config/**/*",
  ],
  nodeTypes: ["ClassNode", "ModuleNode"],
  check(node, ctx) {
    if (!isTopLevelOrNamespaceScoped(ctx.ancestors)) return;
    if (isExcludedRailsClass(node)) return;
    if (hasLeadingDocComment(ctx.buffer, node.location.startOffset, ctx.comments)) {
      return;
    }
    if (
      isNamespaceWrapperWithDocumentedChildren(node, ctx.buffer, ctx.comments)
    ) {
      return;
    }

    const kind = node.constructor.name === "ModuleNode" ? "module" : "class";
    const name =
      extractConstantPathName(node.constantPath) ??
      (typeof node.name === "string" ? node.name : kind);

    const keywordLoc =
      kind === "module" ? node.moduleKeywordLoc : node.classKeywordLoc;
    const startOffset = keywordLoc?.startOffset ?? node.location.startOffset;
    const endOffset = node.constantPath?.location
      ? node.constantPath.location.startOffset +
        node.constantPath.location.length
      : startOffset + (keywordLoc?.length ?? node.location.length);

    ctx.report({
      code: this.code,
      message: `Missing top-level documentation comment for ${kind} \`${name}\`. Add a brief YARD summary describing its responsibility.`,
      severity: this.defaultSeverity,
      startOffset,
      length: Math.max(1, endOffset - startOffset),
    });
  },
};
