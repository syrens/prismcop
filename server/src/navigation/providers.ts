import {
  type Hover,
  type LocationLink,
  MarkupKind,
  type Range,
  SymbolKind,
  type WorkspaceSymbol,
} from "vscode-languageserver/node";
import { normalizePathKey, normalizePosixPath } from "../config.js";
import type { ProjectSymbolIndex } from "./symbolIndex.js";
import type {
  IndexedSchemaColumn,
  IndexedSymbol,
  IndexedSymbolKind,
} from "./types.js";

const MAX_HOVER_DEFINITIONS = 5;
const MAX_SCHEMA_HOVER_COLUMNS = 10;
const MAX_WORKSPACE_SYMBOLS = 100;

const YARD_BLOCK_TAG_RE =
  /^@(param|option|return|raise|author|example|note|deprecated|see)\b(.*)$/;

export interface HoverSchemaCard {
  tableName: string;
  schemaUri: string;
  schemaRelativePath: string;
  line: number; // 0-based line in db/schema.rb
  columns: readonly IndexedSchemaColumn[];
}

export interface BuildHoverOptions {
  /** Lazily extracted dedented source preview for undocumented single targets. */
  snippet?: string;
  /** Canonical path of the currently hovered file (used to rank multi-definition matches). */
  currentFilePath?: string;
  /** Optional `db/schema.rb` preview card for single concrete ActiveRecord model classes. */
  schemaCard?: HoverSchemaCard;
}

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
 * Formats YARD/RDoc block tags (`@param`, `@option`, `@return`, `@raise`,
 * `@author`, `@example`, `@note`, `@deprecated`, `@see`) onto clean separate
 * lines with bolded tag labels while leaving fenced code blocks untouched.
 */
export function formatDocMarkdown(doc: string): string {
  const lines = doc.split(/\r?\n/);
  const out: string[] = [];
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;
  let prevWasTag = false;

  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const run = fenceMatch[1]!;
      const ch = run[0] as "`" | "~";
      const rest = fenceMatch[2] ?? "";
      if (openFenceChar === null) {
        if (!(ch === "`" && rest.includes("`"))) {
          openFenceChar = ch;
          openFenceLen = run.length;
        }
      } else if (
        ch === openFenceChar &&
        run.length >= openFenceLen &&
        rest.trim().length === 0
      ) {
        openFenceChar = null;
        openFenceLen = 0;
      }
      out.push(rawLine);
      prevWasTag = false;
      continue;
    }

    if (openFenceChar !== null) {
      out.push(rawLine);
      continue;
    }

    const trimmed = rawLine.trim();
    const tagMatch = trimmed.match(YARD_BLOCK_TAG_RE);
    if (tagMatch) {
      const tagName = tagMatch[1]!;
      const rest = (tagMatch[2] ?? "").trim();
      let formattedRest = rest;

      if ((tagName === "param" || tagName === "option") && rest.length > 0) {
        // Match `@param user [User] desc`, `@param *args [Array]`, `@param **opts [Hash]`,
        // `@param &block [Proc]`, `@param force: [Boolean]`, anonymous `@param * [Array]` /
        // `@param ** [Hash]` / `@param & [Proc]`, or `@param [User] user desc`
        const nameFirst = rest.match(
          /^((?:\*{1,2}|&)?[a-zA-Z_][a-zA-Z0-9_?!]*:?|\*{1,2}|&)(?=\s|$)(.*)$/
        );
        const typeFirst = rest.match(
          /^(\[[^\]]+\])\s+((?:\*{1,2}|&)?[a-zA-Z_][a-zA-Z0-9_?!]*:?|\*{1,2}|&)(?=\s|$)(.*)$/
        );
        if (nameFirst) {
          formattedRest = `\`${nameFirst[1]}\`${nameFirst[2]}`;
        } else if (typeFirst) {
          formattedRest = `${typeFirst[1]} \`${typeFirst[2]}\`${typeFirst[3]}`;
        }
      }

      const formattedTag =
        formattedRest.length > 0
          ? `**@${tagName}** ${formattedRest}`
          : `**@${tagName}**`;

      // Separate tag section from preceding prose with a blank line; separate
      // consecutive tags with Markdown hard breaks so tags never merge.
      if (out.length > 0) {
        if (prevWasTag) {
          out[out.length - 1] = `${out[out.length - 1]}  `;
        } else if (out[out.length - 1]!.trim().length > 0) {
          out.push("");
        }
      }
      out.push(formattedTag);
      prevWasTag = true;
      continue;
    }

    if (prevWasTag && trimmed.length > 0) {
      out.push("");
    }
    out.push(rawLine);
    prevWasTag = false;
  }

  return out.join("\n");
}

function hoverMatchPriorityTier(
  sym: IndexedSymbol,
  currentFileKey: string | null
): number {
  if (currentFileKey && normalizePathKey(sym.filePath) === currentFileKey) {
    return 0;
  }
  const rel = normalizePosixPath(sym.relativePath).replace(/^\.\//, "");
  if (rel.startsWith("app/models/")) return 1;
  if (rel.startsWith("app/presenters/")) return 2;
  if (rel.startsWith("app/services/")) return 3;
  if (rel.startsWith("app/controllers/")) return 4;
  if (rel.startsWith("lib/")) return 5;
  return 6;
}

function rankHoverMatches(
  matches: readonly IndexedSymbol[],
  currentFilePath?: string
): IndexedSymbol[] {
  const currentFileKey = currentFilePath
    ? normalizePathKey(currentFilePath)
    : null;
  return matches
    .map((sym, idx) => ({
      sym,
      tier: hoverMatchPriorityTier(sym, currentFileKey),
      idx,
    }))
    .sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.idx - b.idx))
    .map((item) => item.sym);
}

function formatCodeSpan(text: string): string {
  let maxBackticks = 0;
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > maxBackticks) {
      maxBackticks = match[0].length;
    }
  }
  const fence = "`".repeat(maxBackticks + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

function formatMultiMatchBullet(sym: IndexedSymbol): string {
  const line = sym.range.start.line + 1;
  const qualSpan = formatCodeSpan(sym.qualifiedName);
  const escapedRel = escapeMarkdownLinkLabel(`${sym.relativePath}:${line}`);
  const safeUri = encodeMarkdownLinkUri(sym.uri);
  return `- [${qualSpan}](${safeUri}#L${line}) — ${escapedRel}`;
}

function formatMultiMatchHeader(
  top: IndexedSymbol,
  totalCount: number
): string {
  if (
    top.kind === "class" ||
    top.kind === "module" ||
    top.kind === "constant"
  ) {
    return formatRubyCodeFence(`${top.name} (${totalCount} definitions)`);
  }
  const prefix =
    top.kind === "singleton_method" || top.kind === "scope" ? "." : "#";
  return formatRubyCodeFence(
    `${prefix}${top.name} (${totalCount} definitions — receiver type unknown)`
  );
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

function formatDelegatedFromLine(sym: IndexedSymbol): string | null {
  const df = sym.delegateFrom;
  if (!df) return null;
  const line = df.line + 1;
  const escapedLabel = escapeMarkdownLinkLabel(`${df.relativePath}:${line}`);
  const safeUri = encodeMarkdownLinkUri(df.uri);
  return `*Delegated from* ${formatCodeSpan(df.qualifiedName)} ([${escapedLabel}](${safeUri}#L${line}))`;
}

function formatSchemaCardMarkdown(card: HoverSchemaCard): string {
  const line = card.line + 1;
  const escapedSchemaLabel = escapeMarkdownLinkLabel(
    `${card.schemaRelativePath}:${line}`
  );
  const safeSchemaUri = encodeMarkdownLinkUri(card.schemaUri);
  const lines: string[] = [
    `**Schema** (${formatCodeSpan(card.tableName)}) — [${escapedSchemaLabel}](${safeSchemaUri}#L${line})`,
  ];

  const shown = card.columns.slice(0, MAX_SCHEMA_HOVER_COLUMNS);
  for (const col of shown) {
    const parts: string[] = [
      `${formatCodeSpan(col.name)}: ${formatCodeSpan(col.columnType)}`,
    ];
    if (col.nullable === false) {
      parts.push("*(not null)*");
    }
    if (col.defaultValue !== undefined) {
      parts.push(formatCodeSpan(`default: ${col.defaultValue}`));
    }
    lines.push(`- ${parts.join(" ")}`);
  }

  if (card.columns.length > MAX_SCHEMA_HOVER_COLUMNS) {
    const remaining = card.columns.length - MAX_SCHEMA_HOVER_COLUMNS;
    lines.push(`*+${remaining} more columns — open db/schema.rb*`);
  }

  return lines.join("\n");
}

const SINGLE_HOVER_ACTIONS =
  "`F12` Definition · `Shift+F12` References · *PrismCop*";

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
 * Builds an LSP Markdown `Hover` popover with signature, namespace, visibility
 * badge, lazily loaded YARD doc comments or source preview, clickable
 * `file:///...#L<line>` links, and universal `PrismCop` attribution footer.
 */
export function buildHover(
  originRange: Range,
  matches: readonly IndexedSymbol[],
  doc?: string,
  options: BuildHoverOptions = {}
): Hover | null {
  if (matches.length === 0) return null;

  const top = matches[0]!;
  const sections: string[] = [];

  if (top.schemaColumnMeta) {
    sections.push(formatRubyCodeFence(top.signature));
    sections.push(
      `_Database Column_ on ${formatCodeSpan(top.schemaColumnMeta.tableName)}`
    );
    const delegatedLine = formatDelegatedFromLine(top);
    if (delegatedLine) {
      sections.push(delegatedLine);
    }
    sections.push("---");
    sections.push(
      `Defined in ${formatDefinitionLink(top)} · ${SINGLE_HOVER_ACTIONS}`
    );
    return {
      range: originRange,
      contents: {
        kind: MarkupKind.Markdown,
        value: sections.join("\n\n"),
      },
    };
  }

  if (top.routeMeta) {
    sections.push(formatRubyCodeFence(top.signature));
    const meta = top.routeMeta;
    if (meta.controllerTarget) {
      const ctrlLine = meta.controllerTarget.line + 1;
      const safeCtrlUri = encodeMarkdownLinkUri(meta.controllerTarget.uri);
      const ctrlSpan = formatCodeSpan(meta.controllerTarget.qualifiedName);
      sections.push(
        `_Rails Route_ → [${ctrlSpan}](${safeCtrlUri}#L${ctrlLine})`
      );
    } else if (meta.controller && meta.action) {
      sections.push(`_Rails Route_ → \`${meta.controller}#${meta.action}\``);
    } else {
      sections.push("_Rails Route_");
    }
    sections.push("---");
    sections.push(
      `Defined in ${formatDefinitionLink(top)} · ${SINGLE_HOVER_ACTIONS}`
    );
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
      sections.push("---");
      sections.push(
        `Template: ${formatDefinitionLink(top)} · ${SINGLE_HOVER_ACTIONS}`
      );
    } else {
      const shown = matches.slice(0, MAX_HOVER_DEFINITIONS);
      const linkLines = shown.map((sym) => `- ${formatDefinitionLink(sym)}`);
      sections.push(`**Templates:**\n${linkLines.join("\n")}`);
      sections.push("---");
      if (matches.length > MAX_HOVER_DEFINITIONS) {
        const remaining = matches.length - MAX_HOVER_DEFINITIONS;
        sections.push(
          `*+${remaining} more — press \`F12\` to peek all or \`Shift+F12\` for references · PrismCop*`
        );
      } else {
        sections.push(
          `*Press \`F12\` to peek all or \`Shift+F12\` for references · PrismCop*`
        );
      }
    }
    return {
      range: originRange,
      contents: {
        kind: MarkupKind.Markdown,
        value: sections.join("\n\n"),
      },
    };
  }

  // Multi-definition disambiguation (> 1 matches)
  if (matches.length > 1) {
    const ranked = rankHoverMatches(matches, options.currentFilePath);
    const primary = ranked[0]!;
    sections.push(formatMultiMatchHeader(primary, ranked.length));

    const delegatedSym = ranked.find((sym) => sym.delegateFrom !== undefined);
    const delegatedLine = delegatedSym
      ? formatDelegatedFromLine(delegatedSym)
      : null;
    if (delegatedLine) {
      sections.push(delegatedLine);
    }

    const shown = ranked.slice(0, MAX_HOVER_DEFINITIONS);
    const bulletLines = shown.map((sym) => formatMultiMatchBullet(sym));
    sections.push(bulletLines.join("\n"));
    sections.push("---");

    if (ranked.length > MAX_HOVER_DEFINITIONS) {
      const remaining = ranked.length - MAX_HOVER_DEFINITIONS;
      sections.push(
        `*+${remaining} more — press \`F12\` to peek all or \`Shift+F12\` for references · PrismCop*`
      );
    } else {
      sections.push(
        `*Press \`F12\` to peek all or \`Shift+F12\` for references · PrismCop*`
      );
    }

    return {
      range: originRange,
      contents: {
        kind: MarkupKind.Markdown,
        value: sections.join("\n\n"),
      },
    };
  }

  // Single-definition symbol hover
  sections.push(formatRubyCodeFence(top.signature));

  const label = kindDisplayLabel(top.kind);
  const visibilityBadge =
    top.visibility !== "public" ? ` (\`${top.visibility}\`)` : "";
  if (top.containerName) {
    sections.push(`_${label}_${visibilityBadge} in \`${top.containerName}\``);
  } else {
    sections.push(`_${label}_${visibilityBadge}`);
  }

  const delegatedLine = formatDelegatedFromLine(top);
  if (delegatedLine) {
    sections.push(delegatedLine);
  }

  if (doc && doc.trim().length > 0) {
    sections.push("---");
    sections.push(sanitizeDocMarkdown(formatDocMarkdown(doc)));
  } else if (
    options.snippet &&
    options.snippet.trim().length > 0 &&
    options.snippet.trim() !== top.signature.trim()
  ) {
    sections.push("---");
    sections.push(formatRubyCodeFence(options.snippet));
  }

  if (options.schemaCard) {
    sections.push("---");
    sections.push(formatSchemaCardMarkdown(options.schemaCard));
  }

  sections.push("---");
  sections.push(
    `Defined in ${formatDefinitionLink(top)} · ${SINGLE_HOVER_ACTIONS}`
  );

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
