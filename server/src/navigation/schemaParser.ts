import type { Node } from "@ruby/prism";
import type { ParsedRubyDocument, SourceMapper } from "../parser.js";
import type { IndexedSchemaColumn, IndexedSchemaTable } from "./types.js";

const SCHEMA_COLUMN_TYPES = new Set([
  "string",
  "text",
  "integer",
  "bigint",
  "float",
  "decimal",
  "numeric",
  "boolean",
  "date",
  "datetime",
  "time",
  "timestamp",
  "binary",
  "json",
  "jsonb",
  "uuid",
  "hstore",
  "inet",
  "cidr",
  "macaddr",
  "citext",
  "enum",
  "virtual",
  "primary_key",
  "references",
  "belongs_to",
]);

const IRREGULAR_PLURALS: Record<string, string> = {
  person: "people",
  child: "children",
  man: "men",
  woman: "women",
  ox: "oxen",
  index: "indices",
  matrix: "matrices",
  vertex: "vertices",
  alias: "aliases",
  status: "statuses",
  series: "series",
  species: "species",
  equipment: "equipment",
  information: "information",
  money: "money",
  news: "news",
  leaf: "leaves",
  knife: "knives",
  wife: "wives",
  life: "lives",
  wolf: "wolves",
  half: "halves",
  quiz: "quizzes",
};

/**
 * Simple zero-dependency English pluralizer matching common Rails table conventions.
 */
export function pluralize(word: string): string {
  const lower = word.toLowerCase();
  if (lower.length === 0) return word;

  const lastUnderscore = lower.lastIndexOf("_");
  if (lastUnderscore >= 0) {
    const prefix = word.slice(0, lastUnderscore + 1);
    const tail = word.slice(lastUnderscore + 1);
    return prefix + pluralize(tail);
  }

  if (IRREGULAR_PLURALS[lower]) {
    return IRREGULAR_PLURALS[lower]!;
  }
  if (/[^aeiou]y$/.test(lower)) {
    return `${word.slice(0, -1)}ies`;
  }
  if (/(?:s|x|z|ch|sh)$/.test(lower)) {
    return `${word}es`;
  }
  return `${word}s`;
}

/**
 * Converts UpperCamelCase Ruby identifiers into snake_case (`OrderItem` -> `order_item`).
 */
export function underscore(camel: string): string {
  return camel
    .replace(/::/g, "_")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .replace(/-/g, "_")
    .toLowerCase();
}

/**
 * Returns candidate Rails table names for a model class qualified name
 * (e.g., `Orders::LineItem` -> `["orders_line_items", "line_items"]`,
 * `User` -> `["users"]`).
 */
export function modelTableNameCandidates(classQName: string): string[] {
  const clean = classQName.replace(/^::/, "");
  if (!clean) return [];
  const parts = clean.split("::").filter((p) => p.length > 0);
  if (parts.length === 0) return [];

  const candidates: string[] = [];
  const fullSnake = underscore(clean);
  if (fullSnake) {
    candidates.push(pluralize(fullSnake));
  }
  if (parts.length > 1) {
    const shortSnake = underscore(parts[parts.length - 1]!);
    const shortPlural = pluralize(shortSnake);
    if (shortPlural && !candidates.includes(shortPlural)) {
      candidates.push(shortPlural);
    }
  }
  return candidates;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readStringOrSymbol(node: any): string | null {
  if (!node) return null;
  const type = node.constructor?.name;
  if (type === "StringNode" || type === "SymbolNode") {
    const val = node.unescaped?.value;
    return typeof val === "string" && val.length > 0 ? val : null;
  }
  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readKeywordOptions(args: readonly any[]): Map<string, any> {
  const opts = new Map<string, unknown>();
  for (let i = args.length - 1; i >= 0; i--) {
    const arg = args[i];
    const type = arg?.constructor?.name;
    if (type !== "KeywordHashNode" && type !== "HashNode") continue;
    const elements = arg.elements;
    if (!Array.isArray(elements)) continue;
    for (const el of elements) {
      if (el?.constructor?.name !== "AssocNode") continue;
      const key = readStringOrSymbol(el.key);
      if (key && !opts.has(key)) {
        opts.set(key, el.value);
      }
    }
  }
  return opts;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractBlockParamName(blockNode: any): string | null {
  const params = blockNode?.parameters;
  if (params?.constructor?.name !== "BlockParametersNode") return null;
  const reqs = params.parameters?.requireds;
  if (Array.isArray(reqs) && reqs.length > 0) {
    const first = reqs[0];
    if (typeof first?.name === "string" && first.name.length > 0) {
      return first.name;
    }
  }
  return null;
}

function locToCoords(
  mapper: SourceMapper,
  loc: { startOffset: number; length: number }
): { line: number; character: number; length: number } {
  const range = mapper.byteRangeToLspRange(loc.startOffset, loc.length);
  const length =
    range.end.line === range.start.line
      ? Math.max(1, range.end.character - range.start.character)
      : Math.max(1, loc.length);
  return {
    line: range.start.line,
    character: range.start.character,
    length,
  };
}

/**
 * Parses a Rails `db/schema.rb` AST with `@ruby/prism` and extracts all
 * `create_table` definitions and their columns (including `t.timestamps`).
 */
export function parseSchemaFile(
  parsed: ParsedRubyDocument
): IndexedSchemaTable[] {
  const tables: IndexedSchemaTable[] = [];
  const mapper = parsed.mapper;

  const visit = (node: Node): void => {
    const type = node.constructor.name;
    if (type === "CallNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const call = node as any;
      if (
        call.name === "create_table" &&
        call.block?.constructor?.name === "BlockNode"
      ) {
        const args: unknown[] = Array.isArray(call.arguments_?.arguments_)
          ? call.arguments_.arguments_
          : [];
        const tableName = readStringOrSymbol(args[0]);
        if (tableName) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const tableArgLoc = (args[0] as any)?.location ?? call.location;
          const tableCoords = locToCoords(mapper, tableArgLoc);
          const blockParam = extractBlockParamName(call.block) ?? "t";
          const columns: IndexedSchemaColumn[] = [];

          const walkBody = (cur: Node): void => {
            if (cur.constructor.name === "CallNode") {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const colCall = cur as any;
              const recv = colCall.receiver;
              const recvIsParam =
                recv &&
                (recv.constructor?.name === "LocalVariableReadNode" ||
                  recv.constructor?.name === "CallNode") &&
                recv.name === blockParam;

              if (recvIsParam && typeof colCall.name === "string") {
                const colArgs: unknown[] = Array.isArray(
                  colCall.arguments_?.arguments_
                )
                  ? colCall.arguments_.arguments_
                  : [];
                const opts = readKeywordOptions(colArgs);
                const nullNode = opts.get("null");
                const nullable =
                  nullNode?.constructor?.name === "FalseNode"
                    ? false
                    : nullNode?.constructor?.name === "TrueNode"
                      ? true
                      : undefined;
                const defaultNode = opts.get("default");
                let defaultValue: string | undefined;
                if (defaultNode?.location) {
                  const rawDef = mapper
                    .sliceBytes(
                      defaultNode.location.startOffset,
                      defaultNode.location.length
                    )
                    .replace(/\s+/g, " ")
                    .trim();
                  if (rawDef.length > 0 && rawDef.length <= 60) {
                    defaultValue = rawDef;
                  }
                }

                if (colCall.name === "timestamps") {
                  const loc = colCall.messageLoc ?? colCall.location;
                  const coords = locToCoords(mapper, loc);
                  for (const tsName of ["created_at", "updated_at"]) {
                    columns.push({
                      name: tsName,
                      columnType: "datetime",
                      ...(nullable !== undefined ? { nullable } : {}),
                      ...coords,
                    });
                  }
                  return;
                }

                if (
                  SCHEMA_COLUMN_TYPES.has(colCall.name) &&
                  colArgs.length > 0
                ) {
                  const rawColName = readStringOrSymbol(colArgs[0]);
                  if (rawColName) {
                    const isRef =
                      colCall.name === "references" ||
                      colCall.name === "belongs_to";
                    const colName =
                      isRef && !rawColName.endsWith("_id")
                        ? `${rawColName}_id`
                        : rawColName;
                    const columnType = isRef ? "bigint" : colCall.name;
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    const colLoc = (colArgs[0] as any)?.location ?? colCall.location;
                    const coords = locToCoords(mapper, colLoc);
                    columns.push({
                      name: colName,
                      columnType,
                      ...(nullable !== undefined ? { nullable } : {}),
                      ...(defaultValue !== undefined ? { defaultValue } : {}),
                      ...coords,
                    });
                  }
                  return;
                }
              }
            }

            for (const child of cur.compactChildNodes()) {
              if (child) walkBody(child);
            }
          };

          if (call.block.body) {
            walkBody(call.block.body);
          }

          tables.push({
            tableName,
            ...tableCoords,
            columns,
          });
          return;
        }
      }
    }

    for (const child of node.compactChildNodes()) {
      if (child) visit(child);
    }
  };

  visit(parsed.result.value);
  return tables;
}
