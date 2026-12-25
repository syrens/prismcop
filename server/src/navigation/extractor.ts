import type { Node } from "@ruby/prism";
import type { Range } from "vscode-languageserver/node";
import {
  canonicalizePath,
  computeRelativePath,
  normalizePosixPath,
} from "../config.js";
import {
  parseRubySync,
  type ParsedRubyDocument,
  type SourceMapper,
} from "../parser.js";
import {
  filePathToUri,
  type IndexedClassMeta,
  type IndexedReference,
  type IndexedSymbol,
  type SymbolVisibility,
} from "./types.js";

const MAX_DOC_COMMENT_LINES = 20;
const MAX_HOVER_PREVIEW_LINES = 6;
const MAX_HOVER_PREVIEW_CHARS = 320;

const ATTR_DSL_METHODS = new Set([
  "attr_reader",
  "attr_writer",
  "attr_accessor",
]);

const ASSOCIATION_DSL_METHODS = new Set([
  "belongs_to",
  "has_one",
  "has_many",
  "has_and_belongs_to_many",
]);

const PLURAL_ASSOCIATION_METHODS = new Set([
  "has_many",
  "has_and_belongs_to_many",
]);

const MIXIN_DSL_METHODS = new Set(["include", "extend", "prepend"]);

export const RAILS_CALLBACK_DSL_METHODS = new Set([
  "validate",
  "before_validation",
  "after_validation",
  "before_save",
  "after_save",
  "around_save",
  "before_create",
  "after_create",
  "around_create",
  "before_update",
  "after_update",
  "around_update",
  "before_destroy",
  "after_destroy",
  "around_destroy",
  "after_commit",
  "after_create_commit",
  "after_update_commit",
  "after_destroy_commit",
  "after_save_commit",
  "after_rollback",
  "after_initialize",
  "after_find",
  "after_touch",
  "before_action",
  "after_action",
  "around_action",
  "prepend_before_action",
  "prepend_after_action",
  "prepend_around_action",
  "append_before_action",
  "append_after_action",
  "append_around_action",
  "skip_before_action",
  "skip_after_action",
  "skip_around_action",
  "helper_method",
]);

const CONSTRUCTOR_HINT_METHODS = new Set([
  "new",
  "find",
  "find_by",
  "find_by!",
  "create",
  "create!",
  "build",
  "first",
  "first!",
  "last",
  "last!",
  "take",
  "take!",
  "find_or_create_by",
  "find_or_create_by!",
  "find_or_initialize_by",
]);

const VISIBILITY_METHODS = new Set<SymbolVisibility>([
  "public",
  "private",
  "protected",
]);

const MAGIC_OR_DIRECTIVE_COMMENT_RE =
  /^#\s*(?:frozen_string_literal|encoding|coding|warn_indent|shareable_constant_value|typed|rubocop|prismcop)\s*:/i;

const IRREGULAR_SINGULARS: Record<string, string> = {
  people: "person",
  children: "child",
  men: "man",
  women: "woman",
  oxen: "ox",
  indices: "index",
  matrices: "matrix",
  vertices: "vertex",
  aliases: "alias",
  statuses: "status",
  series: "series",
  species: "species",
  equipment: "equipment",
  information: "information",
  money: "money",
  news: "news",
  leaves: "leaf",
  knives: "knife",
  wives: "wife",
  lives: "life",
  wolves: "wolf",
  halves: "half",
};

/**
 * Simple zero-dependency English singularizer for Rails association conventions.
 */
export function singularize(word: string): string {
  const lower = word.toLowerCase();
  if (lower.length <= 2) return word;

  const lastUnderscore = lower.lastIndexOf("_");
  if (lastUnderscore >= 0) {
    const prefix = word.slice(0, lastUnderscore + 1);
    const tail = word.slice(lastUnderscore + 1);
    return prefix + singularize(tail);
  }

  if (IRREGULAR_SINGULARS[lower]) {
    return IRREGULAR_SINGULARS[lower]!;
  }
  if (/(?:ss|us|is)$/.test(lower)) {
    return word;
  }
  if (/[^aeiou]ies$/.test(lower)) {
    return `${word.slice(0, -3)}y`;
  }
  if (/(?:ch|sh|x|z|ss)es$/.test(lower)) {
    return word.slice(0, -2);
  }
  if (/(?:o)es$/.test(lower) && lower.length > 3) {
    return word.slice(0, -2);
  }
  if (lower.endsWith("s")) {
    return word.slice(0, -1);
  }
  return word;
}

/**
 * Converts a snake_case or slash-separated Rails name into UpperCamelCase
 * (e.g., `order_item` -> `OrderItem`, `orders/line_item` -> `Orders::LineItem`).
 */
export function camelize(word: string): string {
  return word
    .split("/")
    .filter((part) => part.length > 0)
    .map((part) =>
      part
        .split("_")
        .filter((seg) => seg.length > 0)
        .map((seg) => seg[0]!.toUpperCase() + seg.slice(1))
        .join("")
    )
    .join("::");
}

function locationToRange(
  mapper: SourceMapper,
  loc: { startOffset: number; length: number }
): Range {
  return mapper.byteRangeToLspRange(loc.startOffset, loc.length);
}

function isRangeInside(inner: Range, outer: Range): boolean {
  const startOk =
    inner.start.line > outer.start.line ||
    (inner.start.line === outer.start.line &&
      inner.start.character >= outer.start.character);
  const endOk =
    inner.end.line < outer.end.line ||
    (inner.end.line === outer.end.line &&
      inner.end.character <= outer.end.character);
  return startOk && endOk;
}

function safeSelectionRange(
  mapper: SourceMapper,
  fullRange: Range,
  selectionLoc?: { startOffset: number; length: number } | null
): Range {
  if (!selectionLoc) return fullRange;
  const candidate = locationToRange(mapper, selectionLoc);
  return isRangeInside(candidate, fullRange) ? candidate : fullRange;
}

/**
 * Lazily extracts up to 20 leading `#` comment lines immediately preceding the
 * 0-based `startLine` of a declaration. Invoked on demand during `textDocument/hover`
 * so doc comment strings are never retained in RAM or persisted to disk snapshots.
 */
export function extractLeadingDocComment(
  sourceText: string,
  startLine: number
): string | undefined {
  if (startLine <= 0 || sourceText.length === 0) return undefined;

  const lines = sourceText.split(/\r?\n/);
  const startIdx = Math.min(startLine - 1, lines.length - 1);
  if (startIdx < 0) return undefined;

  const collected: string[] = [];
  for (
    let line = startIdx;
    line >= 0 && collected.length < MAX_DOC_COMMENT_LINES;
    line--
  ) {
    const trimmed = lines[line]!.trim();
    if (!trimmed.startsWith("#")) {
      break;
    }
    if (MAGIC_OR_DIRECTIVE_COMMENT_RE.test(trimmed)) {
      break;
    }
    collected.push(trimmed.replace(/^#\s?/, ""));
  }

  const joined = collected.reverse().join("\n").trim();
  return joined.length > 0 ? joined : undefined;
}

/**
 * Lazily extracts a compact, dedented source preview (at most 6 lines and 320
 * characters) for an undocumented declaration starting at `range.start.line`.
 * Appends `# ...` when truncated before the declaration's `end`.
 * Invoked only on demand during `textDocument/hover` so source bodies are never
 * stored in RAM or persisted to disk snapshots.
 */
export function extractSourcePreview(
  sourceText: string,
  range: Range
): string | undefined {
  if (sourceText.length === 0 || range.start.line < 0) return undefined;

  const allLines = sourceText.split(/\r?\n/);
  if (range.start.line >= allLines.length) return undefined;

  const endLine = Math.min(
    Math.max(range.start.line, range.end.line),
    allLines.length - 1
  );
  const totalLines = endLine - range.start.line + 1;
  const lineTruncated = totalLines > MAX_HOVER_PREVIEW_LINES;
  const sliceCount = lineTruncated
    ? MAX_HOVER_PREVIEW_LINES - 1
    : totalLines;

  const rawSlice = allLines.slice(
    range.start.line,
    range.start.line + sliceCount
  );

  // Trim trailing empty lines inside the captured slice
  while (rawSlice.length > 0 && rawSlice[rawSlice.length - 1]!.trim() === "") {
    rawSlice.pop();
  }
  if (rawSlice.length === 0) return undefined;

  // Compute shared leading indentation across non-empty lines and dedent flush-left
  let minIndent = Infinity;
  for (const line of rawSlice) {
    if (line.trim().length === 0) continue;
    const match = line.match(/^[ \t]*/);
    const indentLen = match ? match[0].length : 0;
    if (indentLen < minIndent) {
      minIndent = indentLen;
    }
  }
  if (!Number.isFinite(minIndent)) minIndent = 0;

  const dedented = rawSlice.map((line) =>
    line.trim().length === 0 ? "" : line.slice(minIndent).trimEnd()
  );

  const ellipsis = "# ...";
  let truncated = lineTruncated;

  const buildCandidate = (lines: readonly string[], withEllipsis: boolean): string =>
    withEllipsis ? [...lines, ellipsis].join("\n") : lines.join("\n");

  let result = buildCandidate(dedented, truncated);
  if (result.length > MAX_HOVER_PREVIEW_CHARS) {
    truncated = true;
    const kept: string[] = [];
    // Reserve budget for `\n# ...`
    const budget = MAX_HOVER_PREVIEW_CHARS - ellipsis.length - 1;
    let used = 0;
    for (const line of dedented) {
      const sep = kept.length > 0 ? 1 : 0;
      if (used + sep + line.length <= budget) {
        kept.push(line);
        used += sep + line.length;
      } else {
        if (kept.length === 0) {
          let cut = Math.max(1, budget);
          if (cut < line.length) {
            const hi = line.charCodeAt(cut - 1);
            const lo = line.charCodeAt(cut);
            if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) {
              cut = Math.max(1, cut - 1);
            }
          }
          kept.push(line.slice(0, cut).trimEnd());
        }
        break;
      }
    }
    result = buildCandidate(kept, true);
  }

  return result.trim().length > 0 ? result : undefined;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function moduleBodyExtendsConcern(body: any, mapper: SourceMapper): boolean {
  if (!body) return false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const stmts: any[] =
    body.constructor?.name === "StatementsNode" && Array.isArray(body.body)
      ? body.body
      : [body];
  for (const stmt of stmts) {
    if (stmt?.constructor?.name !== "CallNode") continue;
    if (stmt.receiver !== null || stmt.name !== "extend") continue;
    const args: unknown[] = Array.isArray(stmt.arguments_?.arguments_)
      ? stmt.arguments_.arguments_
      : [];
    for (const arg of args) {
      const mixinName = readConstantPathText(arg, mapper);
      if (
        mixinName === "ActiveSupport::Concern" ||
        mixinName === "::ActiveSupport::Concern"
      ) {
        return true;
      }
    }
  }
  return false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readConstantPathText(node: any, mapper: SourceMapper): string {
  if (!node) return "";
  const type = node.constructor?.name;
  if (type === "ConstantReadNode" && typeof node.name === "string") {
    return node.name;
  }
  if (type === "ConstantPathNode") {
    const name = typeof node.name === "string" ? node.name : "";
    if (!node.parent) {
      return `::${name}`;
    }
    const parent = readConstantPathText(node.parent, mapper);
    return parent ? `${parent}::${name}` : name;
  }
  if (node.location) {
    return mapper
      .sliceBytes(node.location.startOffset, node.location.length)
      .replace(/\s+/g, "")
      .trim();
  }
  return "";
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readSymbolOrStringValue(node: any): string | null {
  if (!node) return null;
  const type = node.constructor?.name;
  if (type === "SymbolNode" || type === "StringNode") {
    const val = node.unescaped?.value;
    return typeof val === "string" && val.length > 0 ? val : null;
  }
  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractKeywordOptionNode(args: readonly any[], keyName: string): any | null {
  for (let i = args.length - 1; i >= 0; i--) {
    const arg = args[i];
    const type = arg?.constructor?.name;
    if (type !== "KeywordHashNode" && type !== "HashNode") continue;
    const elements = arg.elements;
    if (!Array.isArray(elements)) continue;
    for (const el of elements) {
      if (el?.constructor?.name !== "AssocNode") continue;
      const k = readSymbolOrStringValue(el.key);
      if (k === keyName) {
        return el.value ?? null;
      }
    }
  }
  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatDefParameters(defNode: any, mapper: SourceMapper): string {
  if (defNode.lparenLoc && defNode.rparenLoc) {
    const start = defNode.lparenLoc.startOffset;
    const end = defNode.rparenLoc.startOffset + defNode.rparenLoc.length;
    return mapper.sliceBytes(start, end - start).replace(/\s+/g, " ").trim();
  }
  if (defNode.parameters?.location) {
    const text = mapper
      .sliceBytes(
        defNode.parameters.location.startOffset,
        defNode.parameters.location.length
      )
      .replace(/\s+/g, " ")
      .trim();
    return text.length > 0 ? `(${text})` : "";
  }
  return "";
}

function splitNamespacePath(rawPath: string): {
  rootAnchored: boolean;
  segments: string[];
} {
  const trimmed = rawPath.trim();
  const rootAnchored = trimmed.startsWith("::");
  const clean = rootAnchored ? trimmed.slice(2) : trimmed;
  const segments = clean
    .split("::")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return { rootAnchored, segments };
}

export interface FileExtractionResult {
  symbols: IndexedSymbol[];
  classMetas: IndexedClassMeta[];
  references: IndexedReference[];
}

interface ExtractScope {
  namespaceSegments: string[];
  visibility: SymbolVisibility;
  inSingletonClass: boolean;
  classMeta?: IndexedClassMeta;
  classSymbol?: IndexedSymbol;
}

/**
 * Extracts all navigation-relevant Ruby & Rails symbols and class/mixin metadata
 * from a parsed `@ruby/prism` AST.
 */
export function extractFileSymbols(
  parsed: ParsedRubyDocument,
  filePath: string,
  projectRoot: string
): FileExtractionResult {
  const mapper = parsed.mapper;
  const canonicalFile = canonicalizePath(filePath);
  const relativePath =
    normalizePosixPath(computeRelativePath(projectRoot, canonicalFile)) ||
    canonicalFile;
  const uri = filePathToUri(canonicalFile);

  const symbols: IndexedSymbol[] = [];
  const classMetas: IndexedClassMeta[] = [];

  const pushSymbol = (sym: IndexedSymbol): void => {
    symbols.push(sym);
  };

  const walk = (node: Node, scope: ExtractScope): void => {
    const type = node.constructor.name;

    if (type === "ModuleNode" || type === "ClassNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const decl = node as any;
      const isClass = type === "ClassNode";
      const rawPath = decl.constantPath
        ? readConstantPathText(decl.constantPath, mapper)
        : String(decl.name ?? "");
      const { rootAnchored, segments } = splitNamespacePath(rawPath);
      if (segments.length === 0) return;

      const fullSegments = rootAnchored
        ? segments
        : [...scope.namespaceSegments, ...segments];
      const name = fullSegments[fullSegments.length - 1]!;
      const containerName = fullSegments.slice(0, -1).join("::");
      const qualifiedName = fullSegments.join("::");

      let superclass: string | undefined;
      if (
        isClass &&
        decl.superclass?.location &&
        decl.superclass.constructor?.name !== "MissingNode" &&
        decl.superclass.constructor?.name !== "DefNode"
      ) {
        const superText = readConstantPathText(decl.superclass, mapper)
          .split(/\r?\n/)[0]
          ?.trim();
        if (superText) {
          superclass = superText;
        }
      }

      const range = locationToRange(mapper, decl.location);
      const selectionLoc =
        decl.constantPath?.nameLoc ??
        decl.constantPath?.location ??
        (isClass ? decl.classKeywordLoc : decl.moduleKeywordLoc);
      const selectionRange = safeSelectionRange(mapper, range, selectionLoc);
      const signature = isClass
        ? superclass
          ? `class ${rawPath} < ${superclass}`
          : `class ${rawPath}`
        : `module ${rawPath}`;

      const isConcernModule =
        !isClass && moduleBodyExtendsConcern(decl.body, mapper);

      const meta: IndexedClassMeta = {
        qualifiedName,
        name,
        kind: isClass ? "class" : "module",
        ...(superclass ? { superclass } : {}),
        ...(isConcernModule ? { isConcern: true } : {}),
        includes: [],
        extends: [],
        prepends: [],
        filePath: canonicalFile,
      };
      classMetas.push(meta);

      const sym: IndexedSymbol = {
        name,
        qualifiedName,
        containerName,
        kind: isClass ? "class" : "module",
        visibility: "public",
        signature,
        filePath: canonicalFile,
        relativePath,
        uri,
        range,
        selectionRange,
        ...(superclass ? { superclass } : {}),
      };
      pushSymbol(sym);

      if (decl.body) {
        // Inside an `ActiveSupport::Concern` module, classic `module ClassMethods`
        // methods are mixed in as singleton methods on including classes.
        if (
          !isClass &&
          rawPath === "ClassMethods" &&
          scope.classMeta?.isConcern === true
        ) {
          walk(decl.body, {
            namespaceSegments: scope.namespaceSegments,
            visibility: "public",
            inSingletonClass: true,
            classMeta: scope.classMeta,
            classSymbol: scope.classSymbol,
          });
        } else {
          walk(decl.body, {
            namespaceSegments: fullSegments,
            visibility: "public",
            inSingletonClass: false,
            classMeta: meta,
            classSymbol: sym,
          });
        }
      }
      return;
    }

    if (type === "SingletonClassNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const scls = node as any;
      if (scls.body) {
        walk(scls.body, {
          namespaceSegments: scope.namespaceSegments,
          visibility: "public",
          inSingletonClass: true,
          classMeta: scope.classMeta,
          classSymbol: scope.classSymbol,
        });
      }
      return;
    }

    if (type === "DefNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const def = node as any;
      const rawName = typeof def.name === "string" ? def.name.trim() : "";
      if (!rawName) return;

      const hasReceiver = Boolean(def.receiver);
      const isSingleton = hasReceiver || scope.inSingletonClass;

      let containerName = scope.namespaceSegments.join("::");
      let sigPrefix = isSingleton ? "self." : "";
      if (def.receiver) {
        const recvType = def.receiver.constructor?.name;
        if (recvType === "SelfNode") {
          sigPrefix = "self.";
        } else if (
          recvType === "ConstantReadNode" ||
          recvType === "ConstantPathNode"
        ) {
          const recvConst = readConstantPathText(def.receiver, mapper);
          const { rootAnchored, segments } = splitNamespacePath(recvConst);
          if (segments.length > 0) {
            const full = rootAnchored
              ? segments
              : [...scope.namespaceSegments, ...segments];
            containerName = full.join("::");
            sigPrefix = `${recvConst}.`;
          }
        }
      }

      const qualifiedName = containerName
        ? `${containerName}${isSingleton ? "." : "#"}${rawName}`
        : `${isSingleton ? "self." : ""}${rawName}`;
      const params = formatDefParameters(def, mapper);
      const signature = `def ${sigPrefix}${rawName}${params}`;
      const range = locationToRange(mapper, def.location);
      const selectionRange = safeSelectionRange(
        mapper,
        range,
        def.nameLoc ?? def.defKeywordLoc
      );

      pushSymbol({
        name: rawName,
        qualifiedName,
        containerName,
        kind: isSingleton ? "singleton_method" : "method",
        visibility: scope.visibility,
        signature,
        filePath: canonicalFile,
        relativePath,
        uri,
        range,
        selectionRange,
      });
      return;
    }

    if (
      type === "ConstantWriteNode" ||
      type === "ConstantOrWriteNode" ||
      type === "ConstantAndWriteNode" ||
      type === "ConstantOperatorWriteNode" ||
      type === "ConstantTargetNode"
    ) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cw = node as any;
      const name = typeof cw.name === "string" ? cw.name : "";
      if (!name) return;
      const containerName = scope.namespaceSegments.join("::");
      const qualifiedName = containerName ? `${containerName}::${name}` : name;
      const range = locationToRange(mapper, cw.location);
      const selectionRange = safeSelectionRange(
        mapper,
        range,
        cw.nameLoc ?? cw.location
      );
      const rawSig = mapper
        .sliceBytes(cw.location.startOffset, cw.location.length)
        .split(/\r?\n/)[0]!
        .trim();
      const signature =
        rawSig.length > 100 ? `${rawSig.slice(0, 97)}...` : rawSig;

      pushSymbol({
        name,
        qualifiedName,
        containerName,
        kind: "constant",
        visibility: "public",
        signature,
        filePath: canonicalFile,
        relativePath,
        uri,
        range,
        selectionRange,
      });
      return;
    }

    if (type === "ConstantPathWriteNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cpw = node as any;
      const rawTarget = readConstantPathText(cpw.target, mapper);
      const { rootAnchored, segments } = splitNamespacePath(rawTarget);
      if (segments.length === 0) return;

      const fullSegments = rootAnchored
        ? segments
        : [...scope.namespaceSegments, ...segments];
      const name = fullSegments[fullSegments.length - 1]!;
      const containerName = fullSegments.slice(0, -1).join("::");
      const qualifiedName = fullSegments.join("::");
      const range = locationToRange(mapper, cpw.location);
      const selectionRange = safeSelectionRange(
        mapper,
        range,
        cpw.target?.nameLoc ?? cpw.target?.location
      );
      const rawSig = mapper
        .sliceBytes(cpw.location.startOffset, cpw.location.length)
        .split(/\r?\n/)[0]!
        .trim();
      const signature =
        rawSig.length > 100 ? `${rawSig.slice(0, 97)}...` : rawSig;

      pushSymbol({
        name,
        qualifiedName,
        containerName,
        kind: "constant",
        visibility: "public",
        signature,
        filePath: canonicalFile,
        relativePath,
        uri,
        range,
        selectionRange,
      });
      return;
    }

    if (type === "CallNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const call = node as any;
      const args: unknown[] = Array.isArray(call.arguments_?.arguments_)
        ? call.arguments_.arguments_
        : [];

      // Record explicit `self.table_name = "legacy_users"` and `self.abstract_class = true`
      // on enclosing class metadata (ActiveRecord requires explicit `self.`).
      if (
        (call.name === "table_name=" || call.name === "abstract_class=") &&
        call.receiver?.constructor?.name === "SelfNode" &&
        scope.classMeta &&
        args.length > 0
      ) {
        if (call.name === "table_name=") {
          const explicitTable = readSymbolOrStringValue(args[0]);
          if (explicitTable) {
            scope.classMeta.tableName = explicitTable;
          }
        } else if (
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (args[0] as any)?.constructor?.name === "TrueNode"
        ) {
          scope.classMeta.abstractClass = true;
        }
        return;
      }

      if (call.receiver !== null || typeof call.name !== "string") {
        return;
      }

      const callName: string = call.name;
      const containerName = scope.namespaceSegments.join("::");

      // 1. Visibility modifiers (`private`, `protected`, `public`, `private_class_method`, `public_class_method`)
      if (VISIBILITY_METHODS.has(callName as SymbolVisibility)) {
        const vis = callName as SymbolVisibility;
        if (args.length === 0) {
          scope.visibility = vis;
          return;
        }
        // Inline `private def foo; end`
        if (args.length === 1 && (args[0] as Node)?.constructor?.name === "DefNode") {
          walk(args[0] as Node, { ...scope, visibility: vis });
          return;
        }
        // Retroactive `private :foo, :bar`
        const targetKind = scope.inSingletonClass ? "singleton_method" : "method";
        for (const arg of args) {
          const symName = readSymbolOrStringValue(arg);
          if (!symName) continue;
          for (let i = symbols.length - 1; i >= 0; i--) {
            const existing = symbols[i]!;
            if (
              existing.containerName === containerName &&
              existing.name === symName &&
              existing.kind === targetKind
            ) {
              existing.visibility = vis;
              break;
            }
          }
        }
        return;
      }

      if (
        callName === "private_class_method" ||
        callName === "public_class_method"
      ) {
        const vis: SymbolVisibility =
          callName === "private_class_method" ? "private" : "public";
        // Inline `private_class_method def self.foo; end`
        if (args.length === 1 && (args[0] as Node)?.constructor?.name === "DefNode") {
          walk(args[0] as Node, { ...scope, visibility: vis });
          return;
        }
        // Retroactive `private_class_method :foo, :bar`
        for (const arg of args) {
          const symName = readSymbolOrStringValue(arg);
          if (!symName) continue;
          for (let i = symbols.length - 1; i >= 0; i--) {
            const existing = symbols[i]!;
            if (
              existing.containerName === containerName &&
              existing.name === symName &&
              existing.kind === "singleton_method"
            ) {
              existing.visibility = vis;
              break;
            }
          }
        }
        return;
      }

      // 2. Mixin calls (`include`, `extend`, `prepend`)
      if (MIXIN_DSL_METHODS.has(callName) && scope.classMeta) {
        for (const arg of args) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const argNode = arg as any;
          const argType = argNode?.constructor?.name;
          if (argType !== "ConstantReadNode" && argType !== "ConstantPathNode") {
            continue;
          }
          const mixinName = readConstantPathText(argNode, mapper);
          if (!mixinName) continue;
          // Inside `class << self`, `include`/`prepend` mix into the singleton class
          if (
            scope.inSingletonClass &&
            (callName === "include" || callName === "prepend")
          ) {
            scope.classMeta.extends.push(mixinName);
          } else if (callName === "include") {
            scope.classMeta.includes.push(mixinName);
          } else if (callName === "extend") {
            scope.classMeta.extends.push(mixinName);
            if (
              mixinName === "ActiveSupport::Concern" ||
              mixinName === "::ActiveSupport::Concern"
            ) {
              scope.classMeta.isConcern = true;
            }
          } else if (callName === "prepend") {
            scope.classMeta.prepends.push(mixinName);
          }
          if (scope.classSymbol) {
            if (!scope.classSymbol.mixins) scope.classSymbol.mixins = [];
            if (!scope.classSymbol.mixins.includes(mixinName)) {
              scope.classSymbol.mixins.push(mixinName);
            }
          }
        }
        return;
      }

      // 2b. `ActiveSupport::Concern` blocks (`class_methods do ... end` and `included do ... end`)
      if (
        (callName === "class_methods" || callName === "included") &&
        scope.classMeta &&
        call.block?.constructor?.name === "BlockNode" &&
        call.block.body
      ) {
        if (callName === "class_methods") {
          walk(call.block.body, {
            ...scope,
            inSingletonClass: true,
            visibility: "public",
          });
        } else {
          walk(call.block.body, {
            ...scope,
            visibility: "public",
          });
        }
        return;
      }

      // 3. `attr_reader`, `attr_writer`, `attr_accessor`
      if (ATTR_DSL_METHODS.has(callName) && args.length > 0) {
        const range = locationToRange(mapper, call.location);
        for (const arg of args) {
          const attrName = readSymbolOrStringValue(arg);
          if (!attrName) continue;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const selectionRange = safeSelectionRange(mapper, range, (arg as any)?.location);
          const emitAttr = (methodName: string) => {
            pushSymbol({
              name: methodName,
              qualifiedName: containerName
                ? `${containerName}#${methodName}`
                : methodName,
              containerName,
              kind: "attr",
              visibility: scope.visibility,
              signature: `${callName} :${attrName}`,
              filePath: canonicalFile,
              relativePath,
              uri,
              range,
              selectionRange,
            });
          };
          if (callName === "attr_reader" || callName === "attr_accessor") {
            emitAttr(attrName);
          }
          if (callName === "attr_writer" || callName === "attr_accessor") {
            emitAttr(`${attrName}=`);
          }
        }
        return;
      }

      // 4. `scope :active, -> { ... }`
      if (callName === "scope" && args.length > 0) {
        const scopeName = readSymbolOrStringValue(args[0]);
        if (!scopeName) return;
        const range = locationToRange(mapper, call.location);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const selectionRange = safeSelectionRange(mapper, range, (args[0] as any)?.location);
        pushSymbol({
          name: scopeName,
          qualifiedName: containerName
            ? `${containerName}.${scopeName}`
            : scopeName,
          containerName,
          kind: "scope",
          visibility: "public",
          signature: `scope :${scopeName}`,
          filePath: canonicalFile,
          relativePath,
          uri,
          range,
          selectionRange,
        });
        return;
      }

      // 5. Rails associations (`belongs_to`, `has_one`, `has_many`, `has_and_belongs_to_many`)
      if (ASSOCIATION_DSL_METHODS.has(callName) && args.length > 0) {
        const assocName = readSymbolOrStringValue(args[0]);
        if (!assocName) return;
        const classNameNode = extractKeywordOptionNode(args.slice(1), "class_name");
        const explicitClassName = readSymbolOrStringValue(classNameNode);
        const targetClassName =
          explicitClassName ??
          camelize(
            PLURAL_ASSOCIATION_METHODS.has(callName)
              ? singularize(assocName)
              : assocName
          );
        const range = locationToRange(mapper, call.location);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const selectionRange = safeSelectionRange(mapper, range, (args[0] as any)?.location);
        pushSymbol({
          name: assocName,
          qualifiedName: containerName
            ? `${containerName}#${assocName}`
            : assocName,
          containerName,
          kind: "association",
          visibility: "public",
          signature: explicitClassName
            ? `${callName} :${assocName}, class_name: '${explicitClassName}'`
            : `${callName} :${assocName}`,
          filePath: canonicalFile,
          relativePath,
          uri,
          range,
          selectionRange,
          targetClassName,
        });
        return;
      }

      // 6. `delegate :foo, :bar, to: :user, prefix: ..., allow_nil: ..., private: ...`
      if (callName === "delegate" && args.length >= 2) {
        const toNode = extractKeywordOptionNode(args, "to");
        const toName = readSymbolOrStringValue(toNode);
        const cleanReceiver = toName ? toName.replace(/^@+/, "") : "";
        const prefixNode = extractKeywordOptionNode(args, "prefix");
        let prefixStr = "";
        let prefixSig = "";
        if (prefixNode) {
          const prefixType = prefixNode.constructor?.name;
          if (prefixType === "TrueNode") {
            if (cleanReceiver) {
              prefixStr = `${cleanReceiver}_`;
              prefixSig = ", prefix: true";
            }
          } else {
            const customPrefix = readSymbolOrStringValue(prefixNode);
            if (customPrefix) {
              prefixStr = `${customPrefix}_`;
              prefixSig = `, prefix: :${customPrefix}`;
            }
          }
        }
        const privateOptNode = extractKeywordOptionNode(args, "private");
        const isPrivateDelegate =
          privateOptNode?.constructor?.name === "TrueNode";
        const delegateVis: SymbolVisibility = isPrivateDelegate
          ? "private"
          : scope.visibility;

        const range = locationToRange(mapper, call.location);

        for (const arg of args) {
          const methodName = readSymbolOrStringValue(arg);
          if (!methodName) continue;
          const fullMethodName = `${prefixStr}${methodName}`;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const selectionRange = safeSelectionRange(mapper, range, (arg as any)?.location);
          const sym: IndexedSymbol = {
            name: fullMethodName,
            qualifiedName: containerName
              ? `${containerName}#${fullMethodName}`
              : fullMethodName,
            containerName,
            kind: "method",
            visibility: delegateVis,
            signature: toName
              ? `delegate :${methodName}, to: :${toName}${prefixSig}`
              : `delegate :${methodName}${prefixSig}`,
            filePath: canonicalFile,
            relativePath,
            uri,
            range,
            selectionRange,
          };
          if (cleanReceiver) {
            sym.delegateTo = {
              receiver: cleanReceiver,
              targetMethod: methodName,
            };
          }
          pushSymbol(sym);
        }
        return;
      }

      return;
    }

    // Descend through transparent container nodes (`ProgramNode`, `StatementsNode`, `BeginNode`, etc.)
    for (const child of node.compactChildNodes()) {
      if (child) {
        walk(child, scope);
      }
    }
  };

  walk(parsed.result.value, {
    namespaceSegments: [],
    visibility: "public",
    inSingletonClass: false,
  });

  const references = collectFileReferences(parsed.result.value, mapper);

  return { symbols, classMetas, references };
}

function byteLocToCoords(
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function inferExprConstHint(expr: any, mapper: SourceMapper): string | undefined {
  if (!expr || expr.constructor?.name !== "CallNode") return undefined;
  if (!CONSTRUCTOR_HINT_METHODS.has(expr.name)) return undefined;
  const recv = expr.receiver;
  if (!recv) return undefined;
  const recvType = recv.constructor?.name;
  if (recvType === "ConstantReadNode" || recvType === "ConstantPathNode") {
    const raw = readConstantPathText(recv, mapper);
    return raw.length > 0 ? raw : undefined;
  }
  return undefined;
}

/**
 * Extracts compact reference occurrences (`call`, `constant`, `callback`,
 * `block_pass`) from a parsed Ruby AST for O(1) project-wide Find References
 * and Safe Rename lookups.
 */
function collectFileReferences(
  root: Node,
  mapper: SourceMapper
): IndexedReference[] {
  const refs: IndexedReference[] = [];

  interface RefWalkCtx {
    namespaces: string[];
    localTypes: Map<string, string>;
    ivarTypes: Map<string, string>;
    inConcern: boolean;
  }

  const pushRef = (
    name: string,
    kind: IndexedReference["kind"],
    loc: { startOffset: number; length: number } | null | undefined,
    receiverHint?: string,
    namespaceContext?: string
  ): void => {
    if (!name || !loc || loc.length <= 0) return;
    const coords = byteLocToCoords(mapper, loc);
    const ref: IndexedReference = {
      name,
      kind,
      line: coords.line,
      character: coords.character,
      length: coords.length,
    };
    if (receiverHint) {
      ref.receiverHint = receiverHint;
    }
    if (namespaceContext) {
      ref.namespaceContext = namespaceContext;
    }
    refs.push(ref);
  };

  const walkRef = (node: Node, ctx: RefWalkCtx): void => {
    const type = node.constructor.name;

    if (type === "ModuleNode" || type === "ClassNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const decl = node as any;
      // Walk any parent qualifier on compact `class Orders::SyncService` as a reference
      if (decl.constantPath?.constructor?.name === "ConstantPathNode" && decl.constantPath.parent) {
        walkRef(decl.constantPath.parent, ctx);
      }
      if (type === "ClassNode" && decl.superclass) {
        walkRef(decl.superclass, ctx);
      }

      const rawPath = decl.constantPath
        ? readConstantPathText(decl.constantPath, mapper)
        : String(decl.name ?? "");
      const { rootAnchored, segments } = splitNamespacePath(rawPath);
      const nextNs = rootAnchored
        ? segments
        : [...ctx.namespaces, ...segments];

      if (decl.body) {
        const isConcernClassMethods =
          type === "ModuleNode" &&
          rawPath === "ClassMethods" &&
          ctx.inConcern;
        const isConcernMod =
          type === "ModuleNode" &&
          !isConcernClassMethods &&
          moduleBodyExtendsConcern(decl.body, mapper);
        walkRef(decl.body, {
          namespaces: isConcernClassMethods ? ctx.namespaces : nextNs,
          localTypes: new Map(),
          ivarTypes: new Map(),
          inConcern: isConcernMod,
        });
      }
      return;
    }

    if (type === "DefNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const def = node as any;
      if (def.receiver) {
        walkRef(def.receiver, ctx);
      }
      if (def.parameters) {
        walkRef(def.parameters, ctx);
      }
      if (def.body) {
        walkRef(def.body, {
          namespaces: ctx.namespaces,
          localTypes: new Map(),
          ivarTypes: ctx.ivarTypes,
          inConcern: ctx.inConcern,
        });
      }
      return;
    }

    if (type === "ConstantReadNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cr = node as any;
      if (typeof cr.name === "string" && cr.name.length > 0) {
        const nsCtx = ctx.namespaces.join("::") || undefined;
        pushRef(cr.name, "constant", cr.location, undefined, nsCtx);
      }
      return;
    }

    if (
      type === "ConstantOrWriteNode" ||
      type === "ConstantAndWriteNode" ||
      type === "ConstantOperatorWriteNode" ||
      type === "ConstantTargetNode"
    ) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cw = node as any;
      if (typeof cw.name === "string" && cw.name.length > 0) {
        const nsCtx = ctx.namespaces.join("::") || undefined;
        pushRef(
          cw.name,
          "constant",
          cw.nameLoc ?? cw.location,
          undefined,
          nsCtx
        );
      }
      if (cw.value) {
        walkRef(cw.value, ctx);
      }
      return;
    }

    if (type === "ConstantPathNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cp = node as any;
      if (cp.parent) {
        walkRef(cp.parent, ctx);
      }
      const name = typeof cp.name === "string" ? cp.name : "";
      if (name) {
        const fullPath = readConstantPathText(cp, mapper);
        pushRef(name, "constant", cp.nameLoc ?? cp.location, fullPath || undefined);
      }
      return;
    }

    if (type === "ConstantWriteNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cw = node as any;
      if (cw.value) {
        walkRef(cw.value, ctx);
      }
      return;
    }

    if (type === "ConstantPathWriteNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cpw = node as any;
      if (cpw.target?.constructor?.name === "ConstantPathNode" && cpw.target.parent) {
        walkRef(cpw.target.parent, ctx);
      }
      if (cpw.value) {
        walkRef(cpw.value, ctx);
      }
      return;
    }

    if (type === "LocalVariableWriteNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const lvw = node as any;
      if (lvw.value) {
        const hint = inferExprConstHint(lvw.value, mapper);
        if (hint && typeof lvw.name === "string") {
          ctx.localTypes.set(lvw.name, hint);
        }
        walkRef(lvw.value, ctx);
      }
      return;
    }

    if (type === "InstanceVariableWriteNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ivw = node as any;
      if (ivw.value) {
        const hint = inferExprConstHint(ivw.value, mapper);
        if (hint && typeof ivw.name === "string") {
          ctx.ivarTypes.set(ivw.name, hint);
        }
        walkRef(ivw.value, ctx);
      }
      return;
    }

    if (type === "BlockArgumentNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ba = node as any;
      if (ba.expression?.constructor?.name === "SymbolNode") {
        const symName = readSymbolOrStringValue(ba.expression);
        if (symName) {
          pushRef(
            symName,
            "block_pass",
            ba.expression.valueLoc ?? ba.expression.location
          );
        }
        return;
      }
      if (ba.expression) {
        walkRef(ba.expression, ctx);
      }
      return;
    }

    if (type === "CallNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const call = node as any;
      const enclosingClass = ctx.namespaces.join("::");
      const callName = typeof call.name === "string" ? call.name : "";

      if (call.receiver) {
        walkRef(call.receiver, ctx);
      }

      if (callName && call.messageLoc) {
        let receiverHint: string | undefined;
        if (!call.receiver || call.receiver.constructor?.name === "SelfNode") {
          receiverHint = enclosingClass || "self";
        } else {
          const rType = call.receiver.constructor?.name;
          if (rType === "ConstantReadNode" || rType === "ConstantPathNode") {
            receiverHint = readConstantPathText(call.receiver, mapper) || undefined;
          } else if (
            rType === "LocalVariableReadNode" &&
            typeof call.receiver.name === "string"
          ) {
            receiverHint = ctx.localTypes.get(call.receiver.name);
          } else if (
            rType === "InstanceVariableReadNode" &&
            typeof call.receiver.name === "string"
          ) {
            receiverHint = ctx.ivarTypes.get(call.receiver.name);
          }
        }
        const callNsCtx =
          enclosingClass &&
          (!receiverHint ||
            (!receiverHint.startsWith("::") &&
              receiverHint !== "self" &&
              receiverHint !== enclosingClass))
            ? enclosingClass
            : undefined;
        pushRef(
          callName,
          "call",
          call.messageLoc,
          receiverHint,
          callNsCtx
        );
      }

      const args: unknown[] = Array.isArray(call.arguments_?.arguments_)
        ? call.arguments_.arguments_
        : [];

      // Rails callbacks: `before_action :load_order, :authorize_order`
      if (
        call.receiver === null &&
        RAILS_CALLBACK_DSL_METHODS.has(callName) &&
        args.length > 0
      ) {
        for (const arg of args) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const a = arg as any;
          if (a?.constructor?.name === "SymbolNode") {
            const symVal = readSymbolOrStringValue(a);
            if (symVal) {
              pushRef(
                symVal,
                "callback",
                a.valueLoc ?? a.location,
                enclosingClass || "self"
              );
            }
          }
        }
      }

      if (call.arguments_) {
        walkRef(call.arguments_, ctx);
      }
      if (call.block) {
        walkRef(call.block, ctx);
      }
      return;
    }

    if (
      type === "CallOrWriteNode" ||
      type === "CallAndWriteNode" ||
      type === "CallOperatorWriteNode"
    ) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const call = node as any;
      const enclosingClass = ctx.namespaces.join("::");
      const readName = typeof call.readName === "string" ? call.readName : "";

      if (call.receiver) {
        walkRef(call.receiver, ctx);
      }

      if (readName && call.messageLoc) {
        let receiverHint: string | undefined;
        if (!call.receiver || call.receiver.constructor?.name === "SelfNode") {
          receiverHint = enclosingClass || "self";
        } else {
          const rType = call.receiver.constructor?.name;
          if (rType === "ConstantReadNode" || rType === "ConstantPathNode") {
            receiverHint =
              readConstantPathText(call.receiver, mapper) || undefined;
          } else if (
            rType === "LocalVariableReadNode" &&
            typeof call.receiver.name === "string"
          ) {
            receiverHint = ctx.localTypes.get(call.receiver.name);
          } else if (
            rType === "InstanceVariableReadNode" &&
            typeof call.receiver.name === "string"
          ) {
            receiverHint = ctx.ivarTypes.get(call.receiver.name);
          }
        }
        const callNsCtx =
          enclosingClass &&
          (!receiverHint ||
            (!receiverHint.startsWith("::") &&
              receiverHint !== "self" &&
              receiverHint !== enclosingClass))
            ? enclosingClass
            : undefined;
        pushRef(
          readName,
          "call",
          call.messageLoc,
          receiverHint,
          callNsCtx
        );
      }

      if (call.value) {
        walkRef(call.value, ctx);
      }
      return;
    }

    for (const child of node.compactChildNodes()) {
      if (child) {
        walkRef(child, ctx);
      }
    }
  };

  walkRef(root, {
    namespaces: [],
    localTypes: new Map(),
    ivarTypes: new Map(),
    inConcern: false,
  });

  return refs;
}

function stripTrailingCommentAndMeasureDelims(
  line: string,
  state: { parens: number; brackets: number; braces: number }
): string {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let endIdx = line.length;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote !== null) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && quote === '"') {
        escaped = true;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      endIdx = i;
      break;
    }
    if (ch === "(") state.parens++;
    else if (ch === ")" && state.parens > 0) state.parens--;
    else if (ch === "[") state.brackets++;
    else if (ch === "]" && state.brackets > 0) state.brackets--;
    else if (ch === "{") state.braces++;
    else if (ch === "}" && state.braces > 0) state.braces--;
  }

  return line.slice(0, endIdx).trimEnd();
}

function parseDelegateClause(
  text: string,
  symbolName: string
): { receiver: string; targetMethod: string } | null {
  const toMatch = text.match(
    /(?:^|[\s,(])(?::to\s*=>|\bto\s*:)\s*(?::|["'])(@*[a-zA-Z_][a-zA-Z0-9_?!]*)/
  );
  if (!toMatch?.[1]) return null;
  const receiver = toMatch[1].replace(/^@+/, "");
  if (!receiver) return null;

  let prefixStr = "";
  if (/(?:^|[\s,(])(?::prefix\s*=>|\bprefix\s*:)\s*true\b/.test(text)) {
    prefixStr = `${receiver}_`;
  } else {
    const customPrefixMatch = text.match(
      /(?:^|[\s,(])(?::prefix\s*=>|\bprefix\s*:)\s*(?::|["'])([a-zA-Z_][a-zA-Z0-9_]*)/
    );
    if (customPrefixMatch?.[1]) {
      prefixStr = `${customPrefixMatch[1]}_`;
    }
  }

  const targetMethod =
    prefixStr && symbolName.startsWith(prefixStr)
      ? symbolName.slice(prefixStr.length)
      : symbolName;
  if (!targetMethod) return null;
  return { receiver, targetMethod };
}

/**
 * Lazily extracts `{ receiver, targetMethod }` from a `delegate` declaration
 * signature or bounded single statement for warm `v0.3.5`/`v0.3.6` snapshots
 * that predate `delegateTo`. Supports both keyword and hash-rocket syntax.
 */
export function parseDelegateMetadataFromText(
  sourceText: string,
  lineIndex: number,
  symbolName: string,
  signature?: string
): { receiver: string; targetMethod: string } | null {
  if (signature) {
    const fromSig = parseDelegateClause(signature, symbolName);
    if (fromSig) return fromSig;
  }

  const lines = sourceText.split(/\r?\n/);
  if (lineIndex < 0 || lineIndex >= lines.length) return null;

  const state = { parens: 0, brackets: 0, braces: 0 };
  const collected: string[] = [];
  const maxLines = Math.min(lines.length, lineIndex + 12);

  for (let i = lineIndex; i < maxLines; i++) {
    const cleaned = stripTrailingCommentAndMeasureDelims(lines[i]!, state);
    if (cleaned.length > 0) {
      collected.push(cleaned);
    }
    const endsWithContinuation =
      cleaned.endsWith(",") || cleaned.endsWith("\\");
    const hasOpenDelim =
      state.parens > 0 || state.brackets > 0 || state.braces > 0;
    if (!endsWithContinuation && !hasOpenDelim) {
      break;
    }
  }

  const statementText = collected.join(" ");
  if (!statementText) return null;
  return parseDelegateClause(statementText, symbolName);
}

const SCHEMA_FLAG_BLOCK_NODES = new Set([
  "DefNode",
  "ClassNode",
  "ModuleNode",
  "IfNode",
  "UnlessNode",
  "CaseNode",
  "CaseMatchNode",
  "WhileNode",
  "UntilNode",
  "ForNode",
  "BeginNode",
  "BlockNode",
  "LambdaNode",
]);

/**
 * Lazily inspects a class body's direct statements and `class << self` blocks
 * via `@ruby/prism` AST parsing for `self.table_name = "..."` and
 * `self.abstract_class = true` when hydrating from a warm `v0.3.5`/`v0.3.6`
 * snapshot lacking `abstractClass` (or `tableName`).
 */
export function extractClassSchemaFlagsFromSource(
  sourceText: string,
  startLine: number,
  endLine: number
): { tableName?: string; abstractClass?: boolean } {
  const parsed = parseRubySync(sourceText);
  if (!parsed) {
    return {};
  }

  // Locate the ClassNode starting at `startLine` (or tightly matching `[startLine, endLine]`)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let targetClass: any = null;
  const findStack: Node[] = [parsed.result.value];
  while (findStack.length > 0) {
    const cur = findStack.pop()!;
    const type = cur.constructor.name;
    if (type === "ClassNode") {
      const cRange = locationToRange(parsed.mapper, cur.location);
      if (cRange.start.line === startLine) {
        targetClass = cur;
        if (cRange.end.line === endLine) break;
      }
    }
    for (const child of cur.compactChildNodes()) {
      if (child) findStack.push(child);
    }
  }

  if (!targetClass?.body) {
    return {};
  }

  let tableName: string | undefined;
  let abstractClass = false;

  const walkClassBody = (node: Node): void => {
    const type = node.constructor.name;
    if (SCHEMA_FLAG_BLOCK_NODES.has(type)) {
      return;
    }

    if (type === "CallNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const call = node as any;
      if (
        call.receiver?.constructor?.name === "SelfNode" &&
        (call.name === "table_name=" || call.name === "abstract_class=")
      ) {
        const args: unknown[] = Array.isArray(call.arguments_?.arguments_)
          ? call.arguments_.arguments_
          : [];
        if (args.length > 0) {
          if (call.name === "table_name=" && !tableName) {
            const explicitTable = readSymbolOrStringValue(args[0]);
            if (explicitTable) tableName = explicitTable;
          } else if (
            call.name === "abstract_class=" &&
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (args[0] as any)?.constructor?.name === "TrueNode"
          ) {
            abstractClass = true;
          }
        }
      }
      return;
    }

    // Descend through `StatementsNode` and `SingletonClassNode` (`class << self`)
    for (const child of node.compactChildNodes()) {
      if (child) walkClassBody(child);
    }
  };

  walkClassBody(targetClass.body);

  return {
    ...(tableName ? { tableName } : {}),
    ...(abstractClass ? { abstractClass: true } : {}),
  };
}
