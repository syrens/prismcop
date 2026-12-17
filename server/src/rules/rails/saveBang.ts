import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import { isRailsVersionAtLeast } from "../../config.js";
import type { LintRule } from "../../types.js";
import { isVoidStatementContext } from "./arHelpers.js";

const SAVE_METHODS = new Set(["save", "create", "update"]);

const HASH_LIKE_NAMES = new Set([
  "options",
  "params",
  "attrs",
  "attributes",
  "opts",
  "session",
  "headers",
  "env",
  "config",
  "settings",
  "hash",
  "payload",
  "metadata",
]);

const NON_AR_CONSTANTS = new Set([
  "Stripe",
  "Tempfile",
  "File",
  "Dir",
  "ENV",
  "Pathname",
  "IO",
  "StringIO",
  "CSV",
  "Net",
  "Faraday",
  "Redis",
  "Sidekiq",
  "Logger",
  "Thread",
  "Mutex",
  "Queue",
  "Set",
  "Hash",
  "Array",
  "OpenStruct",
  "Struct",
  "FactoryBot",
  "Fabricate",
  "YAML",
  "JSON",
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function unwrapParentheses(node: any): any {
  let cur = node;
  while (
    cur?.constructor?.name === "ParenthesesNode" &&
    cur.body?.constructor?.name === "StatementsNode" &&
    cur.body.body?.length === 1
  ) {
    cur = cur.body.body[0];
  }
  return cur;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractConstantNames(node: any): string[] {
  const names: string[] = [];
  let cur = node;
  while (cur) {
    const type = cur.constructor?.name;
    if (type === "ConstantReadNode" && typeof cur.name === "string") {
      names.push(cur.name);
      break;
    }
    if (type === "ConstantPathNode") {
      if (typeof cur.name === "string") {
        names.push(cur.name);
      }
      cur = cur.parent;
      continue;
    }
    break;
  }
  return names;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isExcludedReceiver(rawReceiver: any): boolean {
  const receiver = unwrapParentheses(rawReceiver);
  if (!receiver) return true;

  const type = receiver.constructor?.name;
  if (type === "HashNode") {
    return true;
  }

  if (type === "LocalVariableReadNode" && typeof receiver.name === "string") {
    return HASH_LIKE_NAMES.has(receiver.name);
  }

  if (
    type === "InstanceVariableReadNode" &&
    typeof receiver.name === "string"
  ) {
    return HASH_LIKE_NAMES.has(receiver.name.replace(/^@/, ""));
  }

  if (
    type === "CallNode" &&
    receiver.receiver === null &&
    receiver.arguments_ === null &&
    typeof receiver.name === "string"
  ) {
    return HASH_LIKE_NAMES.has(receiver.name);
  }

  if (type === "ConstantReadNode" || type === "ConstantPathNode") {
    const names = extractConstantNames(receiver);
    return names.some((n) => NON_AR_CONSTANTS.has(n));
  }

  return false;
}

function isInsidePredicateDef(ancestors: readonly Node[]): boolean {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const anc = ancestors[i]!;
    if (anc.constructor.name === "DefNode") {
      const name = (anc as unknown as { name?: string }).name ?? "";
      return name.endsWith("?");
    }
  }
  return false;
}

export const saveBangRule: LintRule = {
  code: "Rails/SaveBang",
  description:
    "Flags unchecked `.save`, `.create`, and `.update` calls when their return value is discarded in void context.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "rails/save_bang",
  defaultInclude: [
    "app/services/**/*.rb",
    "app/jobs/**/*.rb",
    "app/workers/**/*.rb",
    "app/operations/**/*.rb",
  ],
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.receiver === null) return;
    if (node.block !== null) return;
    if (!SAVE_METHODS.has(node.name)) return;
    if (node.name === "update") {
      if (node.arguments_ === null) return;
      // ActiveRecord `update!` was added in Rails 4.0 (Rails 3.x used `update_attributes!`)
      if (
        !isRailsVersionAtLeast(
          ctx.targetRailsVersionParts ?? ctx.targetRailsVersion,
          { major: 4, minor: 0 }
        )
      ) {
        return;
      }
    }
    if (!node.messageLoc) return;
    if (isExcludedReceiver(node.receiver)) return;
    if (isInsidePredicateDef(ctx.ancestors)) return;
    if (!isVoidStatementContext(node, ctx.ancestors)) return;

    ctx.report({
      code: this.code,
      message: `Use \`${node.name}!\` instead of \`${node.name}\` in services/jobs so validation failures raise an exception instead of failing silently.`,
      severity: this.defaultSeverity,
      startOffset: node.messageLoc.startOffset,
      length: node.messageLoc.length,
      fix: {
        startOffset: node.messageLoc.startOffset,
        endOffset: node.messageLoc.startOffset + node.messageLoc.length,
        newText: `${node.name}!`,
        safe: false,
      },
    });
  },
};
