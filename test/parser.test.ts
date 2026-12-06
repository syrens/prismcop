import { loadPrism, type Node } from "@ruby/prism";
import { afterEach, describe, expect, it } from "vitest";
import {
  getPrismParser,
  parseRuby,
  parseRubySync,
  prismVersionForTarget,
  setPrismLoaderForTests,
  SourceMapper,
} from "../server/src/parser.js";

afterEach(() => {
  setPrismLoaderForTests();
});

function collectNodes(root: Node): Node[] {
  const collected: Node[] = [];
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    collected.push(node);
    const children = node.compactChildNodes();
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) stack.push(child);
    }
  }
  return collected;
}

describe("SourceMapper (UTF-8 byte offset <-> LSP UTF-16 Range)", () => {
  it("maps pure ASCII single-line and multi-line offsets accurately", () => {
    const source = "def hello\n  puts 'hi'\nend";
    const mapper = new SourceMapper(source);

    expect(mapper.byteOffsetToPosition(0)).toEqual({ line: 0, character: 0 });
    expect(mapper.byteOffsetToPosition(4)).toEqual({ line: 0, character: 4 });
    expect(mapper.byteRangeToLspRange(12, 4)).toEqual({
      start: { line: 1, character: 2 },
      end: { line: 1, character: 6 },
    });
    expect(mapper.sliceBytes(12, 4)).toBe("puts");
  });

  it("handles CRLF (\\r\\n) line endings accurately", () => {
    const source = "foo = 1\r\nbar = 2\r\nbaz = 3";
    const mapper = new SourceMapper(source);

    expect(mapper.byteRangeToLspRange(9, 3)).toEqual({
      start: { line: 1, character: 0 },
      end: { line: 1, character: 3 },
    });
    expect(mapper.sliceBytes(9, 3)).toBe("bar");

    expect(mapper.byteRangeToLspRange(18, 3)).toEqual({
      start: { line: 2, character: 0 },
      end: { line: 2, character: 3 },
    });
    expect(mapper.sliceBytes(18, 3)).toBe("baz");
  });

  it("handles empty files, trailing EOF without newline, and UTF-8 BOM (\\uFEFF)", async () => {
    const emptyMapper = new SourceMapper("");
    expect(emptyMapper.byteOffsetToPosition(0)).toEqual({
      line: 0,
      character: 0,
    });

    const noNewline = "x = 1\nbyebug";
    const noNlMapper = new SourceMapper(noNewline);
    expect(noNlMapper.byteRangeToLspRange(6, 6)).toEqual({
      start: { line: 1, character: 0 },
      end: { line: 1, character: 6 },
    });

    const bomSource = "\uFEFFbinding.pry\n";
    const { mapper, result } = await parseRuby(bomSource);
    const callNode = collectNodes(result.value).find(
      (n) => n.constructor.name === "CallNode"
    );
    expect(callNode).toBeDefined();
    // BOM is 3 UTF-8 bytes and 1 UTF-16 code unit
    expect(callNode!.location.startOffset).toBe(3);
    expect(
      mapper.byteRangeToLspRange(
        callNode!.location.startOffset,
        callNode!.location.length
      )
    ).toEqual({
      start: { line: 0, character: 1 },
      end: { line: 0, character: 12 },
    });
  });

  it("handles 2-byte UTF-8 characters (e.g. café) before a token", async () => {
    const source = 'x = "café"; puts x';
    const { mapper, result } = await parseRuby(source);
    const callNode = collectNodes(result.value).find(
      (n) => n.constructor.name === "CallNode"
    );

    expect(callNode).toBeDefined();
    expect(
      mapper.sliceBytes(callNode!.location.startOffset, callNode!.location.length)
    ).toBe("puts x");

    const range = mapper.byteRangeToLspRange(
      callNode!.location.startOffset,
      callNode!.location.length
    );
    expect(range).toEqual({
      start: { line: 0, character: source.indexOf("puts x") },
      end: { line: 0, character: source.indexOf("puts x") + "puts x".length },
    });
  });

  it("handles 3-byte UTF-8 characters (CJK / €) accurately", async () => {
    const source = 'msg = "日本語€"\nputs msg';
    const { mapper, result } = await parseRuby(source);
    const callNode = collectNodes(result.value).find(
      (n) => n.constructor.name === "CallNode"
    );

    expect(callNode).toBeDefined();
    expect(
      mapper.sliceBytes(callNode!.location.startOffset, callNode!.location.length)
    ).toBe("puts msg");
    expect(
      mapper.byteRangeToLspRange(
        callNode!.location.startOffset,
        callNode!.location.length
      )
    ).toEqual({
      start: { line: 1, character: 0 },
      end: { line: 1, character: 8 },
    });
  });

  it("handles 4-byte UTF-8 emojis and ZWJ sequences accurately", async () => {
    const source = 'icon = "🚀 👨‍👩‍👧"; puts icon';
    const { mapper, result } = await parseRuby(source);
    const callNode = collectNodes(result.value).find(
      (n) => n.constructor.name === "CallNode"
    );

    expect(callNode).toBeDefined();
    const text = mapper.sliceBytes(
      callNode!.location.startOffset,
      callNode!.location.length
    );
    expect(text).toBe("puts icon");

    const range = mapper.byteRangeToLspRange(
      callNode!.location.startOffset,
      callNode!.location.length
    );
    const expectedChar = source.indexOf("puts icon");
    expect(range).toEqual({
      start: { line: 0, character: expectedChar },
      end: { line: 0, character: expectedChar + "puts icon".length },
    });
  });

  it("handles multi-line spans crossing lines with emojis and CJK", () => {
    const source = '# 🚀 日本語\ndef foo\n  "café 👨‍👩‍👧‍👦"\nend';
    const mapper = new SourceMapper(source);
    const defByteStart = Buffer.byteLength("# 🚀 日本語\n", "utf8");
    const defByteLen = Buffer.byteLength('def foo\n  "café 👨‍👩‍👧‍👦"\nend', "utf8");

    expect(mapper.byteRangeToLspRange(defByteStart, defByteLen)).toEqual({
      start: { line: 1, character: 0 },
      end: { line: 3, character: 3 },
    });
    expect(mapper.sliceBytes(defByteStart, defByteLen)).toBe(
      'def foo\n  "café 👨‍👩‍👧‍👦"\nend'
    );
  });

  it("clamps out-of-bounds byte offsets safely", () => {
    const mapper = new SourceMapper("abc");
    expect(mapper.byteOffsetToPosition(-10)).toEqual({ line: 0, character: 0 });
    expect(mapper.byteOffsetToPosition(999)).toEqual({ line: 0, character: 3 });
    expect(mapper.byteRangeToLspRange(1, 0)).toEqual({
      start: { line: 0, character: 1 },
      end: { line: 0, character: 1 },
    });
  });
});

describe("parseRuby (Prism WASM loader & explicit grammar version mapping)", () => {
  it("maps Prism grammar versions explicitly ('3.3', '3.4', '4.0')", () => {
    expect(prismVersionForTarget(2.1)).toBe("3.3");
    expect(prismVersionForTarget(2.6)).toBe("3.3");
    expect(prismVersionForTarget(3.3)).toBe("3.3");
    expect(prismVersionForTarget(3.4)).toBe("3.4");
    expect(prismVersionForTarget(3.5)).toBe("4.0");
    expect(prismVersionForTarget(4.0)).toBe("4.0");
  });

  it("parses `it` inside blocks as CallNode under Ruby 3.3 and ItLocalVariableReadNode under Ruby 3.4", async () => {
    const code = "[1, 2].map { it + 1 }";

    const parsed33 = await parseRuby(code, { targetRubyVersion: 3.3 });
    const types33 = collectNodes(parsed33.result.value).map(
      (n) => n.constructor.name
    );
    expect(types33).not.toContain("ItLocalVariableReadNode");

    const parsed34 = await parseRuby(code, { targetRubyVersion: 3.4 });
    const types34 = collectNodes(parsed34.result.value).map(
      (n) => n.constructor.name
    );
    expect(types34).toContain("ItLocalVariableReadNode");
  });

  it("resets prismPromise on WASM load rejection so subsequent retries succeed (H3)", async () => {
    let attempts = 0;
    setPrismLoaderForTests(async () => {
      attempts++;
      if (attempts === 1) {
        throw new Error("simulated WASM read failure");
      }
      return loadPrism();
    });

    expect(parseRubySync("x = 1")).toBeNull();
    await expect(getPrismParser()).rejects.toThrow(
      "simulated WASM read failure"
    );
    expect(attempts).toBe(1);

    // Next attempt must retry instead of returning a permanently cached rejected promise
    const parsed = await parseRuby("x = 1");
    expect(attempts).toBe(2);
    expect(parsed.result.errors).toHaveLength(0);

    // Synchronous parser is now warm
    const syncParsed = parseRubySync("y = 2");
    expect(syncParsed).not.toBeNull();
    expect(syncParsed!.result.errors).toHaveLength(0);
  });

  it("is fault-tolerant and returns a traversable partial AST when syntax errors exist", async () => {
    const incompleteCode = "def broken\n  binding.pry\n";
    const { result } = await parseRuby(incompleteCode);

    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.value.constructor.name).toBe("ProgramNode");

    const nodeTypes = collectNodes(result.value).map((n) => n.constructor.name);
    expect(nodeTypes).toContain("CallNode");
  });
});
