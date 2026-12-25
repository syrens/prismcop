import type {
  Position,
  Range,
  TextEdit,
  WorkspaceEdit,
} from "vscode-languageserver/node";
import {
  canonicalizePath,
  computeRelativePath,
  isPathInside,
  normalizePosixPath,
} from "../config.js";
import type { ParsedRubyDocument } from "../parser.js";
import {
  collectProjectSymbolReferenceLocations,
  findLocalOrIvarAtOffset,
  findSymbolReferences,
  isClassRelated,
} from "./references.js";
import { resolveSymbolAtPosition } from "./resolver.js";
import type { ProjectSymbolIndex } from "./symbolIndex.js";
import type { IndexedSymbol } from "./types.js";

const RUBY_KEYWORDS = new Set([
  "__ENCODING__",
  "__LINE__",
  "__FILE__",
  "BEGIN",
  "END",
  "alias",
  "and",
  "begin",
  "break",
  "case",
  "class",
  "def",
  "defined?",
  "do",
  "else",
  "elsif",
  "end",
  "ensure",
  "false",
  "for",
  "if",
  "in",
  "module",
  "next",
  "nil",
  "not",
  "or",
  "redo",
  "rescue",
  "retry",
  "return",
  "self",
  "super",
  "then",
  "true",
  "undef",
  "unless",
  "until",
  "when",
  "while",
  "yield",
]);

const LOCAL_IDENT_RE = /^[a-z_][a-zA-Z0-9_]*$/;
const METHOD_IDENT_RE = /^[a-z_][a-zA-Z0-9_]*[?!]?$/;
const IVAR_IDENT_RE = /^@[a-zA-Z_][a-zA-Z0-9_]*$/;
const IVAR_BARE_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const CONST_IDENT_RE = /^[A-Z][a-zA-Z0-9_]*$/;

export type RenameTargetKind =
  | "local"
  | "ivar"
  | "private_method"
  | "constant";

export interface PreparedRenameResult {
  range: Range;
  placeholder: string;
  kind: RenameTargetKind;
  targetSymbol?: IndexedSymbol;
  allMatchedDecls?: IndexedSymbol[];
}

export interface RenameOptions {
  getOpenDocumentText?: (uri: string, filePath: string) => string | undefined;
  targetRubyVersion?: number;
}

/**
 * Validates whether the symbol at `position` belongs to a high-confidence,
 * safe-to-rename scope per `SPEC-v0.3.3.md` Section 3.1.
 *
 * Allowed:
 * 1. Local variables & non-keyword method/block parameters
 * 2. Instance variables (`@foo`)
 * 3. Private / protected methods within their enclosing class/module
 * 4. Unambiguous project-local classes, modules, and constants
 *
 * Rejected (`null`):
 * - Ruby keywords, operators, `initialize`, `self`, `super`
 * - Public methods (especially ambiguous dynamic callers)
 * - `db/schema.rb` columns and `app/views/**` filenames
 */
export function prepareRenameSymbol(
  parsed: ParsedRubyDocument,
  filePath: string,
  projectRoot: string,
  position: Position,
  projectIndex: ProjectSymbolIndex
): PreparedRenameResult | null {
  const offset = parsed.mapper.positionToByteOffsetStrict(position);
  if (offset === null) return null;

  const canonicalFile = canonicalizePath(filePath);
  if (!isPathInside(canonicalFile, projectRoot)) return null;

  const rel = normalizePosixPath(computeRelativePath(projectRoot, canonicalFile));
  if (rel === "db/schema.rb" || rel.startsWith("app/views/")) {
    return null;
  }

  // 1 & 2. Local variable / parameter / instance variable fast path
  const localOrIvar = findLocalOrIvarAtOffset(
    parsed.result.value,
    parsed.mapper,
    offset
  );
  if (localOrIvar) {
    if (localOrIvar.kind === "ivar") {
      if (!IVAR_IDENT_RE.test(localOrIvar.name)) return null;
      return {
        range: localOrIvar.originRange,
        placeholder: localOrIvar.name,
        kind: "ivar",
      };
    }

    // Keyword parameters (`def foo(bar: 1)`) affect external call sites (`foo(bar: 2)`),
    // so reject them from single-file local rename to prevent silently breaking callers.
    if (localOrIvar.kind === "keyword_param") {
      return null;
    }

    if (
      !LOCAL_IDENT_RE.test(localOrIvar.name) ||
      RUBY_KEYWORDS.has(localOrIvar.name)
    ) {
      return null;
    }

    return {
      range: localOrIvar.originRange,
      placeholder: localOrIvar.name,
      kind: "local",
    };
  }

  // 3 & 4. Resolve project symbol via `resolver.ts`
  const resolved = resolveSymbolAtPosition(
    parsed,
    canonicalFile,
    projectRoot,
    position,
    projectIndex,
    { includeViewTargets: false, followDelegates: false }
  );
  if (!resolved || resolved.matches.length === 0) return null;

  const target = resolved.matches[0]!;
  if (!isPathInside(target.filePath, projectRoot)) return null;

  // Reject schema columns, view files, generated Rails route helpers, and delegated methods
  if (
    target.relativePath === "db/schema.rb" ||
    target.relativePath.startsWith("app/views/") ||
    target.routeMeta !== undefined ||
    target.delegateTo !== undefined ||
    target.delegateFrom !== undefined ||
    target.signature.startsWith("delegate ")
  ) {
    return null;
  }

  const name = target.name;
  if (
    !name ||
    name === "initialize" ||
    name === "self" ||
    name === "super" ||
    RUBY_KEYWORDS.has(name)
  ) {
    return null;
  }

  // 3. Private methods within enclosing class/module (reject `protected` so
  //    untyped peer-receiver calls like `other.tier_rank` can never be missed)
  if (target.kind === "method" || target.kind === "singleton_method") {
    if (!METHOD_IDENT_RE.test(name)) return null;
    if (!target.containerName) return null;

    // Must be unambiguously `private` across all resolved matches (H2)
    const allPrivate = resolved.matches.every(
      (m) =>
        m.visibility === "private" &&
        m.containerName === target.containerName &&
        isPathInside(m.filePath, projectRoot)
    );
    if (!allPrivate) {
      return null;
    }

    // M2 + H1: Reject if any related class/hierarchy/concern defines a same-named
    // callable on a distinct container, with non-private visibility, or with a conflicting kind
    const allCallablesWithName = (projectIndex.byName.get(name) ?? []).filter(
      (s) =>
        s.kind === "method" ||
        s.kind === "singleton_method" ||
        s.kind === "scope" ||
        s.kind === "attr" ||
        s.kind === "association"
    );
    const hasRelatedCollision = allCallablesWithName.some((s) => {
      if (!s.containerName) return false;
      if (!isClassRelated(s.containerName, target.containerName, projectIndex)) {
        return false;
      }
      return (
        s.containerName !== target.containerName ||
        s.visibility !== "private" ||
        s.kind !== target.kind
      );
    });
    if (hasRelatedCollision) {
      return null;
    }

    // For callback symbols (`:load_order`) or `&:sym`, strip leading `:` from range
    const cleanRange = trimLeadingColonFromRange(
      resolved.originRange,
      parsed.source
    );

    return {
      range: cleanRange,
      placeholder: name,
      kind: "private_method",
      targetSymbol: target,
      allMatchedDecls: resolved.matches,
    };
  }

  // 4. Unambiguous project-local class, module, or constant
  if (
    target.kind === "class" ||
    target.kind === "module" ||
    target.kind === "constant"
  ) {
    if (!CONST_IDENT_RE.test(name)) return null;

    // Ensure there are no colliding distinct qualifiedNames with the same short name
    const allWithName = (projectIndex.byName.get(name) ?? []).filter(
      (s) =>
        s.kind === "class" || s.kind === "module" || s.kind === "constant"
    );
    const distinctQNames = new Set(allWithName.map((s) => s.qualifiedName));
    if (distinctQNames.size !== 1) {
      return null;
    }
    if (!allWithName.every((s) => isPathInside(s.filePath, projectRoot))) {
      return null;
    }

    return {
      range: resolved.originRange,
      placeholder: name,
      kind: "constant",
      targetSymbol: target,
      allMatchedDecls: allWithName,
    };
  }

  return null;
}

/**
 * Validates `newName` for `kind` and returns the normalized replacement string,
 * or `null` if invalid for Ruby syntax.
 */
export function validateRenameIdentifier(
  kind: RenameTargetKind,
  rawNewName: string
): string | null {
  const trimmed = rawNewName.trim();
  if (!trimmed) return null;

  switch (kind) {
    case "local":
      if (!LOCAL_IDENT_RE.test(trimmed) || RUBY_KEYWORDS.has(trimmed)) {
        return null;
      }
      return trimmed;

    case "private_method":
      if (
        !METHOD_IDENT_RE.test(trimmed) ||
        RUBY_KEYWORDS.has(trimmed) ||
        trimmed === "initialize"
      ) {
        return null;
      }
      return trimmed;

    case "ivar": {
      const normalized = trimmed.startsWith("@")
        ? trimmed
        : IVAR_BARE_RE.test(trimmed)
          ? `@${trimmed}`
          : "";
      if (!IVAR_IDENT_RE.test(normalized)) return null;
      return normalized;
    }

    case "constant":
      if (!CONST_IDENT_RE.test(trimmed) || RUBY_KEYWORDS.has(trimmed)) {
        return null;
      }
      return trimmed;
  }
}

/**
 * Executes a safe LSP `textDocument/rename`, returning a non-overlapping
 * `WorkspaceEdit` scoped strictly inside `projectRoot`, or `null` when the
 * target or `newName` is rejected.
 */
export async function renameSymbol(
  parsed: ParsedRubyDocument,
  filePath: string,
  projectRoot: string,
  position: Position,
  newName: string,
  projectIndex: ProjectSymbolIndex,
  options: RenameOptions = {}
): Promise<WorkspaceEdit | null> {
  const prepared = prepareRenameSymbol(
    parsed,
    filePath,
    projectRoot,
    position,
    projectIndex
  );
  if (!prepared) return null;

  const validatedNewName = validateRenameIdentifier(prepared.kind, newName);
  if (!validatedNewName) return null;

  const locations =
    prepared.kind === "local" || prepared.kind === "ivar"
      ? await findSymbolReferences(
          parsed,
          filePath,
          projectRoot,
          position,
          projectIndex,
          {
            includeDeclaration: true,
            getOpenDocumentText: options.getOpenDocumentText,
            targetRubyVersion: options.targetRubyVersion,
            maxResults: Infinity,
          }
        )
      : prepared.targetSymbol
        ? collectProjectSymbolReferenceLocations(
            prepared.targetSymbol,
            prepared.allMatchedDecls ?? [prepared.targetSymbol],
            projectRoot,
            projectIndex,
            true,
            Infinity
          )
        : [];

  if (locations.length === 0) return null;

  const editsByUri = new Map<string, TextEdit[]>();
  for (const loc of locations) {
    let list = editsByUri.get(loc.uri);
    if (!list) {
      list = [];
      editsByUri.set(loc.uri, list);
    }
    list.push({
      range: loc.range,
      newText: validatedNewName,
    });
  }

  const changes: Record<string, TextEdit[]> = {};
  for (const [uri, rawEdits] of editsByUri.entries()) {
    const nonOverlapping = deduplicateAndSortReverse(rawEdits);
    if (nonOverlapping.length > 0) {
      changes[uri] = nonOverlapping;
    }
  }

  return Object.keys(changes).length > 0 ? { changes } : null;
}

function comparePos(a: Position, b: Position): number {
  if (a.line !== b.line) return a.line - b.line;
  return a.character - b.character;
}

function deduplicateAndSortReverse(edits: readonly TextEdit[]): TextEdit[] {
  // Sort ascending first to detect & filter any overlapping ranges
  const asc = [...edits].sort((a, b) => {
    const s = comparePos(a.range.start, b.range.start);
    return s !== 0 ? s : comparePos(a.range.end, b.range.end);
  });

  const clean: TextEdit[] = [];
  for (const edit of asc) {
    const prev = clean[clean.length - 1];
    if (prev && comparePos(edit.range.start, prev.range.end) < 0) {
      // Skip duplicate/overlapping edit cleanly
      continue;
    }
    clean.push(edit);
  }

  // Return in reverse-offset order per file for safe sequential application
  return clean.reverse();
}

function trimLeadingColonFromRange(range: Range, source: string): Range {
  if (range.start.line !== range.end.line) return range;
  const lines = source.split(/\r?\n/);
  const lineText = lines[range.start.line];
  if (lineText && lineText[range.start.character] === ":") {
    return {
      start: {
        line: range.start.line,
        character: range.start.character + 1,
      },
      end: range.end,
    };
  }
  return range;
}
