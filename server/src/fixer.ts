import {
  CodeAction,
  CodeActionKind,
  type Diagnostic,
  type Position,
  type Range,
  TextDocumentEdit,
  TextEdit,
} from "vscode-languageserver/node";
import type { SourceMapper } from "./parser.js";
import { getRuleDocUrl } from "./rules/index.js";
import type { ByteSpan, FixEdit, LintOffense } from "./types.js";

interface StoredDocumentFixes {
  version: number;
  mapper: SourceMapper;
  offenses: LintOffense[];
}

export interface BuildCodeActionsOptions {
  includeUnsafeFixAll?: boolean;
}

function comparePositions(a: Position, b: Position): number {
  if (a.line !== b.line) return a.line - b.line;
  return a.character - b.character;
}

function rangesOverlap(a: Range, b: Range): boolean {
  return (
    comparePositions(a.start, b.end) <= 0 &&
    comparePositions(b.start, a.end) <= 0
  );
}

function effectiveSpan(fix: FixEdit): ByteSpan {
  if (fix.nodeRange) {
    return {
      startOffset: Math.min(fix.nodeRange.startOffset, fix.startOffset),
      endOffset: Math.max(fix.nodeRange.endOffset, fix.endOffset),
    };
  }
  return { startOffset: fix.startOffset, endOffset: fix.endOffset };
}

function fixesConflict(a: FixEdit, b: FixEdit): boolean {
  const aStart = a.startOffset;
  const aEnd = a.endOffset;
  const bStart = b.startOffset;
  const bEnd = b.endOffset;

  // 1. Skip child AST fixes when an ancestor node is also rewritten
  if (a.nodeRange || b.nodeRange) {
    const aSpan = effectiveSpan(a);
    const bSpan = effectiveSpan(b);
    if (
      (bSpan.startOffset >= aSpan.startOffset &&
        bSpan.endOffset <= aSpan.endOffset) ||
      (aSpan.startOffset >= bSpan.startOffset &&
        aSpan.endOffset <= bSpan.endOffset)
    ) {
      return true;
    }
  }

  const aZero = aStart === aEnd;
  const bZero = bStart === bEnd;

  // 2. Reject duplicate zero-length insertions at the exact same offset
  if (aZero && bZero) {
    return aStart === bStart;
  }

  // 3. Reject zero-length insertion inside or at the start of a replaced span
  if (aZero && !bZero) {
    return aStart >= bStart && aStart < bEnd;
  }
  if (!aZero && bZero) {
    return bStart >= aStart && bStart < aEnd;
  }

  // 4. Reject overlapping non-empty byte intervals
  return aStart < bEnd && bStart < aEnd;
}

/**
 * Selects non-overlapping, non-nested FixEdits (returned sorted ascending by
 * byte offset). Rejects duplicate zero-length insertions at the same offset
 * and skips child AST fixes when an ancestor node is also rewritten.
 */
export function selectNonOverlappingFixes(
  fixes: readonly FixEdit[]
): FixEdit[] {
  const prioritized = [...fixes].sort((a, b) => {
    const aSpan = effectiveSpan(a);
    const bSpan = effectiveSpan(b);
    if (aSpan.startOffset !== bSpan.startOffset) {
      return aSpan.startOffset - bSpan.startOffset;
    }
    const aWidth = aSpan.endOffset - aSpan.startOffset;
    const bWidth = bSpan.endOffset - bSpan.startOffset;
    if (bWidth !== aWidth) {
      // Prefer wider/ancestor rewrite before inner/zero-length edit
      return bWidth - aWidth;
    }
    if (a.startOffset !== b.startOffset) {
      return a.startOffset - b.startOffset;
    }
    return b.endOffset - b.startOffset - (a.endOffset - a.startOffset);
  });

  const selected: FixEdit[] = [];
  for (const candidate of prioritized) {
    if (selected.some((existing) => fixesConflict(existing, candidate))) {
      continue;
    }
    selected.push(candidate);
  }

  return selected.sort(
    (a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset
  );
}

/**
 * Applies a set of UTF-8 byte-offset FixEdits to a source string.
 * Overlapping or nested edits are safely skipped.
 */
export function applyFixes(source: string, fixes: readonly FixEdit[]): string {
  const nonOverlapping = selectNonOverlappingFixes(fixes);
  if (nonOverlapping.length === 0) return source;

  const buffer = Buffer.from(source, "utf8");
  const chunks: Buffer[] = [];
  let cursor = 0;

  for (const fix of nonOverlapping) {
    const start = Math.max(cursor, Math.min(fix.startOffset, buffer.length));
    const end = Math.max(start, Math.min(fix.endOffset, buffer.length));
    if (start > cursor) {
      chunks.push(buffer.subarray(cursor, start));
    }
    chunks.push(Buffer.from(fix.newText, "utf8"));
    cursor = end;
  }

  if (cursor < buffer.length) {
    chunks.push(buffer.subarray(cursor));
  }

  return Buffer.concat(chunks).toString("utf8");
}

function buildDisableLineEdit(
  mapper: SourceMapper,
  line: number,
  copCode: string
): TextEdit {
  const buf = mapper.buffer;
  const lineStart = mapper.lineStartByte(line);
  let lineEnd = lineStart;
  while (lineEnd < buf.length && buf[lineEnd] !== 0x0a) {
    lineEnd++;
  }
  const contentEnd =
    lineEnd > lineStart && buf[lineEnd - 1] === 0x0d ? lineEnd - 1 : lineEnd;
  const lineText = buf.subarray(lineStart, contentEnd).toString("utf8");

  const existingMatch = lineText.match(
    /(#\s*(?:rubocop|prismcop):(?:disable|todo)\s+[^#\r\n]*?)(\s+--.*)?$/
  );

  if (existingMatch && existingMatch.index !== undefined) {
    const beforeReason = existingMatch[1]!.trimEnd();
    const insertCharOffset = existingMatch.index + beforeReason.length;
    const insertByteOffset =
      lineStart + Buffer.byteLength(lineText.slice(0, insertCharOffset), "utf8");
    const pos = mapper.byteOffsetToPosition(insertByteOffset);
    return TextEdit.insert(pos, `, ${copCode}`);
  }

  const endPos = mapper.byteOffsetToPosition(contentEnd);
  return TextEdit.insert(endPos, ` # rubocop:disable ${copCode}`);
}

/**
 * Stores pending auto-fixes per document URI + version and builds versioned LSP
 * CodeActions (`quickfix` and `source.fixAll`) with safe/unsafe tiers.
 */
export class FixerStore {
  private readonly store = new Map<string, StoredDocumentFixes>();

  set(
    uri: string,
    version: number,
    mapper: SourceMapper,
    offenses: LintOffense[]
  ): void {
    this.store.set(uri, { version, mapper, offenses });
  }

  getVersion(uri: string): number | undefined {
    return this.store.get(uri)?.version;
  }

  hasVersion(uri: string, version: number): boolean {
    return this.store.get(uri)?.version === version;
  }

  has(uri: string): boolean {
    return this.store.has(uri);
  }

  delete(uri: string): void {
    this.store.delete(uri);
  }

  clear(): void {
    this.store.clear();
  }

  buildCodeActions(
    uri: string,
    range: Range,
    options: BuildCodeActionsOptions = {}
  ): CodeAction[] {
    const entry = this.store.get(uri);
    if (!entry) return [];

    const { version, mapper, offenses } = entry;
    const includeUnsafe = options.includeUnsafeFixAll === true;
    const safeFixActions: CodeAction[] = [];
    const unsafeFixActions: CodeAction[] = [];
    const disableActions: CodeAction[] = [];
    const fixAllActions: CodeAction[] = [];
    const fixAllCandidates: FixEdit[] = [];
    const seenDisableKeys = new Set<string>();

    for (const offense of offenses) {
      if (offense.fix && (offense.fix.safe || includeUnsafe)) {
        fixAllCandidates.push(offense.fix);
      }

      const offenseRange = mapper.byteRangeToLspRange(
        offense.startOffset,
        offense.length
      );
      if (!rangesOverlap(offenseRange, range)) continue;

      const docUrl = getRuleDocUrl(offense.code);
      const diagnostic: Diagnostic = {
        range: offenseRange,
        severity: offense.severity,
        code: offense.code,
        ...(docUrl ? { codeDescription: { href: docUrl } } : {}),
        source: "PrismCop",
        message: offense.message,
      };

      if (offense.fix) {
        const fixRange = mapper.byteRangeToLspRange(
          offense.fix.startOffset,
          offense.fix.endOffset - offense.fix.startOffset
        );

        const isSafe = offense.fix.safe;
        const title = isSafe
          ? `PrismCop: Fix ${offense.code}`
          : `PrismCop: Fix ${offense.code} (unsafe)`;

        const action: CodeAction = {
          title,
          kind: CodeActionKind.QuickFix,
          isPreferred: isSafe,
          diagnostics: [diagnostic],
          edit: {
            documentChanges: [
              TextDocumentEdit.create({ uri, version }, [
                TextEdit.replace(fixRange, offense.fix.newText),
              ]),
            ],
          },
        };
        if (isSafe) {
          safeFixActions.push(action);
        } else {
          unsafeFixActions.push(action);
        }
      }

      // Universal inline disable quick-fix for every suppressible diagnostic
      // (never Lint/Syntax or Lint/DisableCommentWithoutReason)
      if (
        offense.code !== "Lint/Syntax" &&
        offense.code !== "Lint/DisableCommentWithoutReason"
      ) {
        const disableKey = `${offenseRange.start.line}:${offense.code}`;
        if (!seenDisableKeys.has(disableKey)) {
          seenDisableKeys.add(disableKey);
          const disableEdit = buildDisableLineEdit(
            mapper,
            offenseRange.start.line,
            offense.code
          );
          disableActions.push({
            title: `Disable ${offense.code} for this line`,
            kind: CodeActionKind.QuickFix,
            isPreferred: false,
            diagnostics: [diagnostic],
            edit: {
              documentChanges: [
                TextDocumentEdit.create({ uri, version }, [disableEdit]),
              ],
            },
          });
        }
      }
    }

    if (fixAllCandidates.length > 0) {
      const nonOverlapping = selectNonOverlappingFixes(fixAllCandidates);
      if (nonOverlapping.length > 0) {
        const edits = nonOverlapping.map((fix) =>
          TextEdit.replace(
            mapper.byteRangeToLspRange(
              fix.startOffset,
              fix.endOffset - fix.startOffset
            ),
            fix.newText
          )
        );

        fixAllActions.push({
          title: "PrismCop: Fix all auto-fixable offenses",
          kind: CodeActionKind.SourceFixAll,
          edit: {
            documentChanges: [
              TextDocumentEdit.create(
                { uri, version },
                [...edits].reverse()
              ),
            ],
          },
        });
      }
    }

    const compareActionsByDiagnosticPos = (
      a: CodeAction,
      b: CodeAction
    ): number => {
      const aPos = a.diagnostics?.[0]?.range.start;
      const bPos = b.diagnostics?.[0]?.range.start;
      if (aPos && bPos) {
        const cmp = comparePositions(aPos, bPos);
        if (cmp !== 0) return cmp;
      }
      return a.title.localeCompare(b.title);
    };

    safeFixActions.sort(compareActionsByDiagnosticPos);
    unsafeFixActions.sort(compareActionsByDiagnosticPos);
    disableActions.sort(compareActionsByDiagnosticPos);

    return [
      ...safeFixActions,
      ...unsafeFixActions,
      ...disableActions,
      ...fixAllActions,
    ];
  }
}
