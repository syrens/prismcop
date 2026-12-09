import {
  type Hover,
  type LocationLink,
  MarkupKind,
  type Range,
  SymbolKind,
  type WorkspaceSymbol,
} from "vscode-languageserver/node";
import type { ProjectSymbolIndex } from "./symbolIndex.js";
import type { IndexedSymbol, IndexedSymbolKind } from "./types.js";

const MAX_HOVER_DEFINITIONS = 5;
const MAX_WORKSPACE_SYMBOLS = 100;

function kindDisplayLabel(kind: IndexedSymbolKind): string {
  switch (kind) {
    case "class":
      return "Class";
    case "module":
      return "Module";
    case "method":
      return "Instance Method";
    case "singleton_method":
      return "Class Method";
    case "constant":
      return "Constant";
    case "attr":
      return "Attribute";
    case "scope":
      return "Rails Scope";
    case "association":
      return "Rails Association";
  }
}

export function mapToLspSymbolKind(kind: IndexedSymbolKind): SymbolKind {
  switch (kind) {
    case "class":
      return SymbolKind.Class;
    case "module":
      return SymbolKind.Module;
    case "method":
    case "singleton_method":
      return SymbolKind.Method;
    case "constant":
      return SymbolKind.Constant;
    case "attr":
    case "association":
      return SymbolKind.Property;
    case "scope":
      return SymbolKind.Function;
  }
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/([\\[\]])/g, "\\$1");
}

function encodeMarkdownLinkUri(uri: string): string {
  return uri.replace(/\(/g, "%28").replace(/\)/g, "%29");
}

/**
 * Formats a Ruby fenced code block using a fence guaranteed to be longer than
 * any backtick run appearing inside `code`.
 */
function formatRubyCodeFence(code: string): string {
  let maxBackticks = 2;
  for (const match of code.matchAll(/`+/g)) {
    if (match[0].length > maxBackticks) {
      maxBackticks = match[0].length;
    }
  }
  const fence = "`".repeat(maxBackticks + 1);
  return `${fence}ruby\n${code}\n${fence}`;
}

/**
 * Ensures any fenced code block opened inside extracted `#` doc comments is
 * closed so subsequent hover sections (such as clickable `Defined in` links)
 * never render as raw code text.
 */
export function sanitizeDocMarkdown(doc: string): string {
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;

  for (const line of doc.split(/\r?\n/)) {
    const match = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
    if (!match) continue;
    const run = match[1]!;
    const ch = run[0] as "`" | "~";
    const rest = match[2] ?? "";

    if (openFenceChar === null) {
      // Backtick info strings cannot contain backticks in CommonMark
      if (ch === "`" && rest.includes("`")) continue;
      openFenceChar = ch;
      openFenceLen = run.length;
    } else if (
      ch === openFenceChar &&
      run.length >= openFenceLen &&
      rest.trim().length === 0
    ) {
      openFenceChar = null;
      openFenceLen = 0;
    }
  }

  if (openFenceChar !== null) {
    return `${doc}\n${openFenceChar.repeat(openFenceLen)}`;
  }
  return doc;
}

/**
 * Formats a clickable markdown link `[relative/path.rb:14](file:///...#L14)`
 * pointing directly to the 1-based line of `sym`.
 */
export function formatDefinitionLink(sym: IndexedSymbol): string {
  const line = sym.range.start.line + 1;
  const escapedLabel = escapeMarkdownLinkLabel(`${sym.relativePath}:${line}`);
  const safeUri = encodeMarkdownLinkUri(sym.uri);
  return `[${escapedLabel}](${safeUri}#L${line})`;
}

/**
 * Builds LSP `LocationLink[]` for `textDocument/definition`.
 */
export function buildDefinitionLinks(
  originRange: Range,
  matches: readonly IndexedSymbol[]
): LocationLink[] | null {
  if (matches.length === 0) return null;
  return matches.map((sym) => ({
    originSelectionRange: originRange,
    targetUri: sym.uri,
    targetRange: sym.range,
    targetSelectionRange: sym.selectionRange,
  }));
}

/**
 * Builds an LSP Markdown `Hover` popover with signature, namespace, lazily loaded
 * doc comment, and clickable `file:///...#L<line>` definition link(s).
 */
export function buildHover(
  originRange: Range,
  matches: readonly IndexedSymbol[],
  doc?: string
): Hover | null {
  if (matches.length === 0) return null;

  const top = matches[0]!;
  const sections: string[] = [];

  if (top.schemaColumnMeta) {
    sections.push(formatRubyCodeFence(top.signature));
    sections.push(`_Database Column_ on \`${top.schemaColumnMeta.tableName}\``);
    sections.push(`Defined in ${formatDefinitionLink(top)}`);
    return {
      range: originRange,
      contents: {
        kind: MarkupKind.Markdown,
        value: sections.join("\n\n"),
      },
    };
  }

  if (top.isViewTarget) {
    const isPartial = top.name.startsWith("_");
    const kindLabel = isPartial ? "Rails Partial" : "Rails View";
    sections.push(`_${kindLabel}_`);
    if (matches.length === 1) {
      sections.push(`Template: ${formatDefinitionLink(top)}`);
    } else {
      const shown = matches.slice(0, MAX_HOVER_DEFINITIONS);
      const linkLines = shown.map((sym) => `- ${formatDefinitionLink(sym)}`);
      sections.push(`**Templates:**\n${linkLines.join("\n")}`);
    }
    return {
      range: originRange,
      contents: {
        kind: MarkupKind.Markdown,
        value: sections.join("\n\n"),
      },
    };
  }

  sections.push(formatRubyCodeFence(top.signature));

  const label = kindDisplayLabel(top.kind);
  const visibilityNote =
    top.visibility !== "public" ? ` (${top.visibility})` : "";
  if (top.containerName) {
    sections.push(`_${label}${visibilityNote}_ in \`${top.containerName}\``);
  } else {
    sections.push(`_${label}${visibilityNote}_`);
  }

  if (doc && doc.trim().length > 0) {
    sections.push(sanitizeDocMarkdown(doc));
  }

  if (matches.length === 1) {
    sections.push(`Defined in ${formatDefinitionLink(top)}`);
  } else {
    const shown = matches.slice(0, MAX_HOVER_DEFINITIONS);
    const linkLines = shown.map(
      (sym) => `- ${formatDefinitionLink(sym)} — \`${sym.qualifiedName}\``
    );
    if (matches.length > MAX_HOVER_DEFINITIONS) {
      const remaining = matches.length - MAX_HOVER_DEFINITIONS;
      linkLines.push(
        `- _…and ${remaining} more (use F12 / Cmd+Click to peek all)_`
      );
    }
    sections.push(`**Definitions:**\n${linkLines.join("\n")}`);
  }

  return {
    range: originRange,
    contents: {
      kind: MarkupKind.Markdown,
      value: sections.join("\n\n"),
    },
  };
}

/**
 * Checks whether `query` matches `target` via case-insensitive substring or
 * camel-case / subsequence matching (e.g., `oss` -> `OrderSyncService`).
 * Returns a lower rank for stronger matches, or `-1` if no match.
 */
function matchScore(query: string, sym: IndexedSymbol): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;

  const nameLower = sym.name.toLowerCase();
  const qualLower = sym.qualifiedName.toLowerCase();

  if (nameLower === q) return 0;
  if (qualLower === q) return 1;
  if (nameLower.startsWith(q)) return 2;
  if (qualLower.startsWith(q)) return 3;
  if (nameLower.includes(q)) return 4;
  if (qualLower.includes(q)) return 5;

  // CamelCase / snake_case initials subsequence check
  if (isSubsequence(q, nameLower)) return 6;
  if (isSubsequence(q, qualLower)) return 7;

  return -1;
}

function isSubsequence(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) {
      ni++;
    }
  }
  return ni === needle.length;
}

/**
 * Searches indexed symbols across active `ProjectSymbolIndex` instances for
 * `workspace/symbol`, capped at 100 deterministic results.
 */
export function searchWorkspaceSymbols(
  query: string,
  projectIndexes: readonly ProjectSymbolIndex[]
): WorkspaceSymbol[] {
  const scored: Array<{ score: number; sym: IndexedSymbol }> = [];

  for (const index of projectIndexes) {
    for (const sym of index.allSymbols()) {
      const score = matchScore(query, sym);
      if (score >= 0) {
        scored.push({ score, sym });
      }
    }
  }

  scored.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    const nameCmp = a.sym.qualifiedName.localeCompare(b.sym.qualifiedName);
    if (nameCmp !== 0) return nameCmp;
    const pathCmp = a.sym.relativePath.localeCompare(b.sym.relativePath);
    if (pathCmp !== 0) return pathCmp;
    return a.sym.range.start.line - b.sym.range.start.line;
  });

  return scored.slice(0, MAX_WORKSPACE_SYMBOLS).map(({ sym }) => ({
    name: sym.name,
    kind: mapToLspSymbolKind(sym.kind),
    ...(sym.containerName ? { containerName: sym.containerName } : {}),
    location: {
      uri: sym.uri,
      range: sym.selectionRange,
    },
  }));
}
