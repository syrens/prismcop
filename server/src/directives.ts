import type { PrismParseResult, SourceMapper } from "./parser.js";

export type PrismComment = PrismParseResult["comments"][number];

export interface DisableDirectiveEntry {
  prefix: "rubocop" | "prismcop";
  kind: "block" | "inline";
  line: number;
  startOffset: number;
  length: number;
  cops: string[];
  usedTokens: Set<string>;
}

interface BlockDirectiveEvent {
  line: number;
  action: "disable" | "enable";
  cops: Set<string>;
  hasReason: boolean;
  directive?: DisableDirectiveEntry;
}

const DIRECTIVE_REGEX =
  /^#\s*(rubocop|prismcop):(disable|enable|todo)\s+(.+)$/;

const REDUNDANT_DISABLE_CODE = "Lint/RedundantCopDisableDirective";

/**
 * Shared reason validator used by both `directives.ts` and
 * `Lint/DisableCommentWithoutReason`: requires `-- <reason>` with at least
 * 3 non-whitespace, non-punctuation characters.
 */
export function hasDisableDirectiveReason(afterDirective: string): boolean {
  const dashMatch = afterDirective.match(/(?:^|\s)--(.*)$/);
  if (!dashMatch) return false;
  const reason = dashMatch[1] ?? "";
  const meaningful = reason.replace(/[\s\p{P}\p{S}]+/gu, "");
  return meaningful.length >= 3;
}

function parseCopList(rawList: string): string[] {
  // Strip optional `-- reason` explanation after cop names
  const beforeReason = rawList.split("--")[0] ?? "";
  const cops: string[] = [];
  const seen = new Set<string>();
  for (const part of beforeReason.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      cops.push(trimmed);
    }
  }
  return cops;
}

function getDepartment(code: string): string {
  const slashIdx = code.indexOf("/");
  return slashIdx >= 0 ? code.slice(0, slashIdx) : code;
}

function pickMostSpecificMatch(
  cops: ReadonlySet<string>,
  code: string,
  department: string
): string | null {
  if (cops.has(code)) return code;
  if (cops.has(department)) return department;
  if (cops.has("all")) return "all";
  return null;
}

export class DirectiveTracker {
  private readonly blockEvents: BlockDirectiveEvent[];
  private readonly singleLineDisables: Map<number, DisableDirectiveEntry[]>;
  readonly disableDirectives: readonly DisableDirectiveEntry[];

  constructor(
    blockEvents: BlockDirectiveEvent[],
    singleLineDisables: Map<number, DisableDirectiveEntry[]>,
    disableDirectives: DisableDirectiveEntry[]
  ) {
    this.blockEvents = blockEvents;
    this.singleLineDisables = singleLineDisables;
    this.disableDirectives = disableDirectives;
  }

  /**
   * Returns true if `code` (or its department, or `all`) is disabled by an
   * inline directive on 0-based `line`, recording the matched token on the
   * specific effective directive instance.
   */
  isDisabled(code: string, line: number): boolean {
    if (code === "Lint/Syntax") {
      return false;
    }
    const isDisableReasonCop = code === "Lint/DisableCommentWithoutReason";
    const isRedundantCop = code === REDUNDANT_DISABLE_CODE;
    const department = getDepartment(code);

    // Check trailing inline directives on the same line first (most specific)
    if (!isDisableReasonCop && !isRedundantCop) {
      const inlineList = this.singleLineDisables.get(line);
      if (inlineList) {
        for (let i = inlineList.length - 1; i >= 0; i--) {
          const entry = inlineList[i]!;
          const copSet = new Set(entry.cops);
          const matched = pickMostSpecificMatch(copSet, code, department);
          if (matched) {
            entry.usedTokens.add(matched);
            return true;
          }
        }
      }
    }

    const activeBlocks: Array<{
      event: BlockDirectiveEvent;
      openTokens: Set<string>;
      excluded: Set<string>;
    }> = [];

    for (const event of this.blockEvents) {
      if (event.line > line) break;

      if (event.action === "enable") {
        if (event.cops.has("all")) {
          activeBlocks.length = 0;
          continue;
        }
        for (let i = activeBlocks.length - 1; i >= 0; i--) {
          const entry = activeBlocks[i]!;
          for (const openTok of [...entry.openTokens]) {
            if (
              event.cops.has(openTok) ||
              (openTok.includes("/") &&
                event.cops.has(getDepartment(openTok)))
            ) {
              entry.openTokens.delete(openTok);
            }
          }
          if (entry.openTokens.size === 0) {
            activeBlocks.splice(i, 1);
            continue;
          }
          // Record selective re-enables carved out of open `all` or department disables
          for (const enTok of event.cops) {
            if (entry.openTokens.has("all")) {
              entry.excluded.add(enTok);
            } else if (
              enTok.includes("/") &&
              entry.openTokens.has(getDepartment(enTok))
            ) {
              entry.excluded.add(enTok);
            }
          }
        }
        continue;
      }

      if (isDisableReasonCop) {
        // Only an explicit, reasoned `Lint/DisableCommentWithoutReason` directive on a
        // preceding line can suppress this cop — never `all`, `Lint`, reasonless, or same-line.
        if (
          event.line < line &&
          event.hasReason &&
          event.directive?.cops.includes(code)
        ) {
          activeBlocks.push({
            event,
            openTokens: new Set([code]),
            excluded: new Set(),
          });
        }
        continue;
      }

      if (isRedundantCop) {
        // Explicit-only check with no self-satisfaction
        if (event.cops.has(REDUNDANT_DISABLE_CODE)) {
          activeBlocks.push({
            event,
            openTokens: new Set([REDUNDANT_DISABLE_CODE]),
            excluded: new Set(),
          });
        }
        continue;
      }

      activeBlocks.push({
        event,
        openTokens: new Set(event.cops),
        excluded: new Set(),
      });
    }

    // Match from newest active disable entry to oldest; mark only the innermost matching entry used.
    for (let i = activeBlocks.length - 1; i >= 0; i--) {
      const entry = activeBlocks[i]!;
      if (entry.excluded.has(code) || entry.excluded.has(department)) {
        continue;
      }
      const matched = pickMostSpecificMatch(entry.openTokens, code, department);
      if (matched) {
        if (!isRedundantCop && entry.event.directive) {
          entry.event.directive.usedTokens.add(matched);
        }
        return true;
      }
    }

    return false;
  }

  /**
   * Read-only suppression check for `Lint/RedundantCopDisableDirective` that
   * never marks any directive as used.
   */
  isRedundantDirectiveDisabled(line: number): boolean {
    const inlineList = this.singleLineDisables.get(line);
    if (inlineList) {
      for (const entry of inlineList) {
        if (entry.cops.includes(REDUNDANT_DISABLE_CODE)) {
          return true;
        }
      }
    }
    return this.isDisabled(REDUNDANT_DISABLE_CODE, line);
  }
}

/**
 * Parses `# rubocop:disable` / `# rubocop:enable` / `# rubocop:todo` (and
 * `# prismcop:` equivalents) directives from Prism parse comments, tracking
 * usage independently per directive instance.
 */
export function parseDirectives(
  comments: readonly PrismComment[],
  mapper: SourceMapper
): DirectiveTracker {
  const blockEvents: BlockDirectiveEvent[] = [];
  const singleLineDisables = new Map<number, DisableDirectiveEntry[]>();
  const disableDirectives: DisableDirectiveEntry[] = [];

  for (const comment of comments) {
    const text = mapper
      .sliceBytes(comment.location.startOffset, comment.location.length)
      .trim();

    const match = text.match(DIRECTIVE_REGEX);
    if (!match) continue;

    const prefix = match[1] as "rubocop" | "prismcop";
    const rawAction = match[2]!;
    const rawCops = match[3]!;
    const cops = parseCopList(rawCops);
    if (cops.length === 0) continue;

    const action: "disable" | "enable" =
      rawAction === "enable" ? "enable" : "disable";
    const line = mapper.byteOffsetToPosition(comment.location.startOffset).line;
    const lineStart = mapper.lineStartByte(line);
    const prefixBeforeComment = mapper.sliceBytes(
      lineStart,
      comment.location.startOffset - lineStart
    );
    const isTrailingComment = prefixBeforeComment.trim().length > 0;

    if (isTrailingComment) {
      if (action === "disable") {
        const entry: DisableDirectiveEntry = {
          prefix,
          kind: "inline",
          line,
          startOffset: comment.location.startOffset,
          length: comment.location.length,
          cops,
          usedTokens: new Set<string>(),
        };
        disableDirectives.push(entry);
        let list = singleLineDisables.get(line);
        if (!list) {
          list = [];
          singleLineDisables.set(line, list);
        }
        list.push(entry);
      }
    } else {
      const entry: DisableDirectiveEntry | undefined =
        action === "disable"
          ? {
              prefix,
              kind: "block",
              line,
              startOffset: comment.location.startOffset,
              length: comment.location.length,
              cops,
              usedTokens: new Set<string>(),
            }
          : undefined;
      if (entry) {
        disableDirectives.push(entry);
      }
      blockEvents.push({
        line,
        action,
        cops: new Set(cops),
        hasReason: action === "disable" && hasDisableDirectiveReason(rawCops),
        directive: entry,
      });
    }
  }

  blockEvents.sort((a, b) => a.line - b.line);
  disableDirectives.sort((a, b) => a.startOffset - b.startOffset);
  return new DirectiveTracker(
    blockEvents,
    singleLineDisables,
    disableDirectives
  );
}
