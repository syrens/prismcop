import { describe, expect, it } from "vitest";
import { LAYOUT_RULES } from "../../server/src/rules/index.js";
import { autoFixSafeSnippet, lintSnippet } from "../helpers.js";

describe("Layout/TrailingWhitespace", () => {
  it("flags trailing spaces and tabs on LF and CRLF lines and removes them safely", async () => {
    const code = "def greet   \n  'hi'\t \nend  ";
    const { fixed, result } = await autoFixSafeSnippet(code, {
      rules: LAYOUT_RULES,
    });

    expect(result.offenses.map((o) => o.code)).toEqual([
      "Layout/TrailingWhitespace",
      "Layout/TrailingWhitespace",
      "Layout/TrailingWhitespace",
    ]);
    expect(result.offenses.every((o) => o.fix?.safe === true)).toBe(true);
    expect(fixed).toBe("def greet\n  'hi'\nend");

    const crlf = "x = 1   \r\ny = 2\t\r\n";
    const crlfRes = await autoFixSafeSnippet(crlf, { rules: LAYOUT_RULES });
    expect(crlfRes.result.offenses).toHaveLength(2);
    expect(crlfRes.fixed).toBe("x = 1\r\ny = 2\r\n");
  });

  it("ignores trailing spaces inside multiline string/heredoc bodies but still flags heredoc opening lines (m1)", async () => {
    const code = [
      'text = "line1   ',
      'line2"',
      "doc = <<~TXT   ",
      "  keep trailing   ",
      "TXT",
    ].join("\n");

    const { fixed, result } = await autoFixSafeSnippet(code, {
      rules: LAYOUT_RULES,
    });
    expect(result.offenses.map((o) => o.code)).toEqual([
      "Layout/TrailingWhitespace",
    ]);
    expect(fixed).toBe(
      [
        'text = "line1   ',
        'line2"',
        "doc = <<~TXT",
        "  keep trailing   ",
        "TXT",
      ].join("\n")
    );
  });
});
