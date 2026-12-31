import { loadPrism, type Options } from "@ruby/prism";
import type { Position, Range } from "vscode-languageserver/node";

export type PrismParseFn = Awaited<ReturnType<typeof loadPrism>>;
export type PrismParseResult = ReturnType<PrismParseFn>;

let prismPromise: Promise<PrismParseFn> | null = null;
let cachedParser: PrismParseFn | null = null;
let prismLoader: () => Promise<PrismParseFn> = loadPrism;

/**
 * Lazily loads and caches the singleton @ruby/prism WASM parser.
 * Resets cached promise on load failure so subsequent calls can retry cleanly.
 */
export function getPrismParser(): Promise<PrismParseFn> {
  if (cachedParser) {
    return Promise.resolve(cachedParser);
  }
  if (!prismPromise) {
    const activeLoader = prismLoader;
    const pending = activeLoader().then(
      (parser) => {
        if (prismPromise === pending) {
          cachedParser = parser;
        }
        return parser;
      },
      (err: unknown) => {
        if (prismPromise === pending) {
          prismPromise = null;
          cachedParser = null;
        }
        throw err;
      }
    );
    prismPromise = pending;
  }
  return prismPromise;
}

/**
 * Returns the cached synchronous Prism parser function if WASM initialization
 * has already completed, or null otherwise.
 */
export function getPrismParserSync(): PrismParseFn | null {
  return cachedParser;
}

/**
 * Test hook to override or reset the WASM loader (simulating failures or slow loads).
 */
export function setPrismLoaderForTests(
  loader?: () => Promise<PrismParseFn>
): void {
  prismPromise = null;
  cachedParser = null;
  prismLoader = loader ?? loadPrism;
}

/**
 * Maps Prism's target Ruby version to an explicit grammar version flag.
 * - `<= 3.3` -> `"3.3"` (so `it` inside blocks is parsed as a method call)
 * - `< 3.5`  -> `"3.4"`
 * - `< 4.1`  -> `"4.0"`
 * - `>= 4.1` -> `"4.1"`
 */
export function prismVersionForTarget(targetRubyVersion: number): string {
  if (targetRubyVersion <= 3.3) return "3.3";
  if (targetRubyVersion < 3.5) return "3.4";
  if (targetRubyVersion < 4.1) return "4.0";
  return "4.1";
}

/**
 * Maps UTF-8 byte offsets (used by @ruby/prism) to LSP UTF-16 line/character
 * positions and provides safe UTF-8 byte slicing.
 */
export class SourceMapper {
  readonly buffer: Buffer;
  readonly lineStartBytes: number[];

  constructor(source: string | Buffer) {
    this.buffer =
      typeof source === "string" ? Buffer.from(source, "utf8") : source;
    this.lineStartBytes = [0];

    for (let i = 0; i < this.buffer.length; i++) {
      if (this.buffer[i] === 0x0a) {
        this.lineStartBytes.push(i + 1);
      }
    }
  }

  /**
   * Converts a UTF-8 byte offset into a 0-based LSP Position (line, UTF-16 character).
   */
  byteOffsetToPosition(byteOffset: number): Position {
    const clamped = Math.max(0, Math.min(byteOffset, this.buffer.length));
    const line = this.findLineForByteOffset(clamped);
    const lineStart = this.lineStartBytes[line] ?? 0;
    const prefix = this.buffer.subarray(lineStart, clamped).toString("utf8");
    return { line, character: prefix.length };
  }

  /**
   * Converts a UTF-8 byte range (startOffset, length) into an LSP Range.
   */
  byteRangeToLspRange(startOffset: number, length: number): Range {
    const safeLength = Math.max(0, length);
    return {
      start: this.byteOffsetToPosition(startOffset),
      end: this.byteOffsetToPosition(startOffset + safeLength),
    };
  }

  /**
   * Slices the original source using UTF-8 byte offsets.
   */
  sliceBytes(startOffset: number, length: number): string {
    const start = Math.max(0, Math.min(startOffset, this.buffer.length));
    const end = Math.max(
      start,
      Math.min(startOffset + Math.max(0, length), this.buffer.length)
    );
    return this.buffer.subarray(start, end).toString("utf8");
  }

  private readLineInfo(line: number): { lineStart: number; lineText: string } {
    const lineStart = this.lineStartBytes[line] ?? 0;
    const nextLineStart =
      line + 1 < this.lineStartBytes.length
        ? this.lineStartBytes[line + 1]!
        : this.buffer.length;

    let contentEnd = nextLineStart;
    if (contentEnd > lineStart && this.buffer[contentEnd - 1] === 0x0a) {
      contentEnd--;
    }
    if (contentEnd > lineStart && this.buffer[contentEnd - 1] === 0x0d) {
      contentEnd--;
    }

    const lineText = this.buffer.subarray(lineStart, contentEnd).toString("utf8");
    return { lineStart, lineText };
  }

  private alignSurrogateChar(lineText: string, charOffset: number): number {
    if (charOffset > 0 && charOffset < lineText.length) {
      const prevCode = lineText.charCodeAt(charOffset - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
        return charOffset - 1;
      }
    }
    return charOffset;
  }

  /**
   * Converts a 0-based LSP Position (line, UTF-16 character) into a UTF-8 byte offset,
   * clamping out-of-range coordinates. Safe with multi-byte UTF-8, surrogate pairs, and CRLF.
   */
  positionToByteOffset(position: Position): number {
    if (this.lineStartBytes.length === 0) return 0;
    const clampedLine = Math.max(
      0,
      Math.min(position.line, this.lineStartBytes.length - 1)
    );
    const { lineStart, lineText } = this.readLineInfo(clampedLine);
    const clampedChar = this.alignSurrogateChar(
      lineText,
      Math.max(0, Math.min(position.character, lineText.length))
    );
    return lineStart + Buffer.byteLength(lineText.slice(0, clampedChar), "utf8");
  }

  /**
   * Strictly converts a 0-based LSP Position to a UTF-8 byte offset, returning
   * `null` when the cursor lies outside the file's lines or past a line's end.
   */
  positionToByteOffsetStrict(position: Position): number | null {
    if (
      position.line < 0 ||
      position.line >= this.lineStartBytes.length ||
      position.character < 0
    ) {
      return null;
    }
    const { lineStart, lineText } = this.readLineInfo(position.line);
    if (position.character > lineText.length) {
      return null;
    }
    const alignedChar = this.alignSurrogateChar(lineText, position.character);
    return lineStart + Buffer.byteLength(lineText.slice(0, alignedChar), "utf8");
  }

  /**
   * Returns the byte offset where a 0-based line starts.
   */
  lineStartByte(line: number): number {
    if (line <= 0) return 0;
    if (line >= this.lineStartBytes.length) return this.buffer.length;
    return this.lineStartBytes[line] ?? this.buffer.length;
  }

  private findLineForByteOffset(byteOffset: number): number {
    let low = 0;
    let high = this.lineStartBytes.length - 1;

    while (low <= high) {
      const mid = (low + high) >>> 1;
      const midStart = this.lineStartBytes[mid]!;
      const nextStart = this.lineStartBytes[mid + 1];

      if (byteOffset < midStart) {
        high = mid - 1;
      } else if (nextStart !== undefined && byteOffset >= nextStart) {
        low = mid + 1;
      } else {
        return mid;
      }
    }

    return Math.max(0, Math.min(low, this.lineStartBytes.length - 1));
  }
}

export interface ParsedRubyDocument {
  source: string;
  buffer: Buffer;
  mapper: SourceMapper;
  result: PrismParseResult;
}

export interface ParseRubyOptions {
  targetRubyVersion?: number;
  filepath?: string;
}

function parseWithLoadedPrism(
  parse: PrismParseFn,
  source: string,
  options: ParseRubyOptions
): ParsedRubyDocument {
  const buffer = Buffer.from(source, "utf8");
  const mapper = new SourceMapper(buffer);
  const prismOptions: Options = {
    version: prismVersionForTarget(options.targetRubyVersion ?? 3.3),
  };
  if (options.filepath) {
    prismOptions.filepath = options.filepath;
  }
  const result = parse(buffer, prismOptions);
  return { source, buffer, mapper, result };
}

/**
 * Parses Ruby source code synchronously if @ruby/prism WASM is already loaded,
 * returning null if WASM initialization has not yet completed.
 */
export function parseRubySync(
  source: string,
  options: ParseRubyOptions = {}
): ParsedRubyDocument | null {
  const parse = getPrismParserSync();
  if (!parse) return null;
  return parseWithLoadedPrism(parse, source, options);
}

/**
 * Parses Ruby source code with @ruby/prism (fault-tolerant: always returns the
 * partial AST even when result.errors.length > 0).
 */
export async function parseRuby(
  source: string,
  options: ParseRubyOptions = {}
): Promise<ParsedRubyDocument> {
  const parse = await getPrismParser();
  return parseWithLoadedPrism(parse, source, options);
}
