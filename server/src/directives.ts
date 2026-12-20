import type { PrismParseResult, SourceMapper } from "./parser.js";

export type PrismComment = PrismParseResult["comments"][number];

interface BlockDirectiveEvent {
  line: number;
  action: "disable" | "enable";
  cops: Set<string>;
  hasReason: boolean;
}

const DIRECTIVE_REGEX = /^#\s*(?:rubocop|prismcop):(disable|enable|todo)\s+(.+)$/;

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

function parseCopList(rawList: string): Set<string> {
  // Strip optional `-- reason` explanation after cop names
  const beforeReason = rawList.split("--")[0] ?? "";
  const cops = new Set<string>();
  for (const part of beforeReason.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) {
      cops.add(trimmed);
    }
  }
  return cops;
}

function getDepartment(code: string): string {
  const slashIdx = code.indexOf("/");
  return slashIdx >= 0 ? code.slice(0, slashIdx) : code;
}

export class DirectiveTracker {
  private readonly blockEvents: BlockDirectiveEvent[];
  private readonly singleLineDisables: Map<number, Set<string>>;

  constructor(
    blockEvents: BlockDirectiveEvent[],
    singleLineDisables: Map<number, Set<string>>
  ) {
    this.blockEvents = blockEvents;
    this.singleLineDisables = singleLineDisables;
  }

  /**
   * Returns true if `code` (or its department, or `all`) is disabled by an
   * inline directive on 0-based `line`.
   */
  isDisabled(code: string, line: number): boolean {
    if (code === "Lint/Syntax") {
      return false;
    }
    const isDisableReasonCop = code === "Lint/DisableCommentWithoutReason";
    const department = getDepartment(code);
    const inlineSet = this.singleLineDisables.get(line);
    if (
      !isDisableReasonCop &&
      inlineSet &&
      (inlineSet.has("all") ||
        inlineSet.has(code) ||
        inlineSet.has(department))
    ) {
      return true;
    }

    let disabled = false;
    for (const event of this.blockEvents) {
      if (event.line > line) break;
      if (isDisableReasonCop) {
        if (event.action === "disable") {
          // Only an explicit, reasoned `Lint/DisableCommentWithoutReason` directive on a
          // preceding line can suppress this cop — never `all`, `Lint`, reasonless, or same-line.
          if (event.line < line && event.hasReason && event.cops.has(code)) {
            disabled = true;
          }
        } else if (
          event.cops.has("all") ||
          event.cops.has(code) ||
          event.cops.has(department)
        ) {
          disabled = false;
        }
        continue;
      }
      if (
        event.cops.has("all") ||
        event.cops.has(code) ||
        event.cops.has(department)
      ) {
        disabled = event.action === "disable";
      }
    }
    return disabled;
  }
}

/**
 * Parses `# rubocop:disable` / `# rubocop:enable` / `# rubocop:todo` directives
 * (including department-level directives like `# rubocop:disable Rails`) from
 * Prism parse comments.
 */
export function parseDirectives(
  comments: readonly PrismComment[],
  mapper: SourceMapper
): DirectiveTracker {
  const blockEvents: BlockDirectiveEvent[] = [];
  const singleLineDisables = new Map<number, Set<string>>();

  for (const comment of comments) {
    const text = mapper
      .sliceBytes(comment.location.startOffset, comment.location.length)
      .trim();

    const match = text.match(DIRECTIVE_REGEX);
    if (!match) continue;

    const rawAction = match[1]!;
    const rawCops = match[2]!;
    const cops = parseCopList(rawCops);
    if (cops.size === 0) continue;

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
        let lineSet = singleLineDisables.get(line);
        if (!lineSet) {
          lineSet = new Set<string>();
          singleLineDisables.set(line, lineSet);
        }
        for (const cop of cops) {
          lineSet.add(cop);
        }
      }
    } else {
      blockEvents.push({
        line,
        action,
        cops,
        hasReason: action === "disable" && hasDisableDirectiveReason(rawCops),
      });
    }
  }

  blockEvents.sort((a, b) => a.line - b.line);
  return new DirectiveTracker(blockEvents, singleLineDisables);
}
