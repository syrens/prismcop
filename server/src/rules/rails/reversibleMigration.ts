import { DiagnosticSeverity } from "vscode-languageserver/node";
import { normalizePosixPath } from "../../config.js";
import type { LintContext, LintRule } from "../../types.js";

const REVERSIBLE_WRAPPERS = new Set(["reversible", "up_only", "revert"]);

const IRREVERSIBLE_CALLS = new Set([
  "execute",
  "change_column",
  "change_column_default",
  "remove_column",
  "remove_foreign_key",
  "drop_table",
]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isActiveRecordMigrationSuperclass(superNode: any, ctx: LintContext): boolean {
  if (!superNode) return false;
  let target = superNode;
  if (target.constructor?.name === "CallNode" && target.name === "[]") {
    target = target.receiver;
  }
  if (!target?.location) return false;
  const text = ctx.nodeText({ location: target.location }).replace(/\s+/g, "");
  const clean = text.replace(/^::/, "");
  return clean === "ActiveRecord::Migration";
}

function isInMigrationContext(ctx: LintContext): boolean {
  const rel = normalizePosixPath(ctx.relativePath).replace(/^\.\//, "");
  if (rel.startsWith("db/migrate/") || rel.includes("/db/migrate/")) {
    return true;
  }
  for (let i = ctx.ancestors.length - 1; i >= 0; i--) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const anc = ctx.ancestors[i] as any;
    if (anc?.constructor?.name === "ClassNode") {
      if (isActiveRecordMigrationSuperclass(anc.superclass, ctx)) {
        return true;
      }
    }
  }
  return false;
}

function isInsideReversibleChangeMethod(ctx: LintContext): boolean {
  let sawDefChange = false;

  for (let i = ctx.ancestors.length - 1; i >= 0; i--) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const anc = ctx.ancestors[i] as any;
    const type = anc?.constructor?.name;

    if (type === "DefNode") {
      if (anc.name === "change") {
        sawDefChange = true;
        break;
      }
      // Inside `def up`, `def down`, or a helper method
      return false;
    }

    if (type === "BlockNode" && i > 0) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const parent = ctx.ancestors[i - 1] as any;
      if (
        parent?.constructor?.name === "CallNode" &&
        parent.block === anc &&
        parent.receiver === null &&
        typeof parent.name === "string" &&
        REVERSIBLE_WRAPPERS.has(parent.name)
      ) {
        return false;
      }
    }
  }

  return sawDefChange;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function splitArgs(args: readonly any[]): {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  positional: any[];
  keys: Set<string>;
} {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const positional: any[] = [];
  const keys = new Set<string>();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const type = arg?.constructor?.name;
    if (
      type === "KeywordHashNode" ||
      (type === "HashNode" && i === args.length - 1)
    ) {
      const elements = arg.elements;
      if (Array.isArray(elements)) {
        for (const el of elements) {
          if (el?.constructor?.name !== "AssocNode") continue;
          const kType = el.key?.constructor?.name;
          if (
            (kType === "SymbolNode" || kType === "StringNode") &&
            typeof el.key.unescaped?.value === "string"
          ) {
            keys.add(el.key.unescaped.value);
          }
        }
      }
      continue;
    }
    positional.push(arg);
  }

  return { positional, keys };
}

export const reversibleMigrationRule: LintRule = {
  code: "Rails/ReversibleMigration",
  description:
    "Flags irreversible ActiveRecord migration calls inside `def change`.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "rails/reversible_migration",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    const name = node.name;
    if (typeof name !== "string" || !IRREVERSIBLE_CALLS.has(name)) return;
    if (
      node.receiver !== null &&
      node.receiver?.constructor?.name !== "SelfNode"
    ) {
      return;
    }
    if (!isInMigrationContext(ctx)) return;
    if (!isInsideReversibleChangeMethod(ctx)) return;

    const rawArgs = Array.isArray(node.arguments_?.arguments_)
      ? node.arguments_.arguments_
      : [];
    const { positional, keys } = splitArgs(rawArgs);

    let irreversible = false;
    switch (name) {
      case "execute":
      case "change_column":
        irreversible = true;
        break;
      case "change_column_default":
        irreversible = !(keys.has("from") && keys.has("to"));
        break;
      case "remove_column":
        irreversible = positional.length < 3;
        break;
      case "remove_foreign_key":
        irreversible =
          positional.length === 1 && !keys.has("to_table") && !keys.has("column");
        break;
      case "drop_table":
        irreversible = node.block === null;
        break;
    }

    if (!irreversible) return;

    const targetLoc = node.messageLoc ?? node.location;
    ctx.report({
      code: this.code,
      message: `Irreversible migration call \`${name}\` inside \`def change\` — wrap in \`reversible do |dir| ... end\` or define explicit \`def up\` / \`def down\`.`,
      severity: this.defaultSeverity,
      startOffset: targetLoc.startOffset,
      length: targetLoc.length,
    });
  },
};
