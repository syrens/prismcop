import { describe, expect, it } from "vitest";
import { trailingWhitespaceRule } from "../../server/src/rules/layout/trailingWhitespace.js";
import { autoFixSafeSnippet } from "../helpers.js";

const TRAILING_WS_RULES = [trailingWhitespaceRule];

describe("Layout/TrailingWhitespace", () => {
  it("flags trailing spaces and tabs on LF and CRLF lines and removes them safely", async () => {
    const code = "def greet   \n  'hi'\t \nend  \n";
    const { fixed, result } = await autoFixSafeSnippet(code, {
      rules: TRAILING_WS_RULES,
    });

    expect(result.offenses.map((o) => o.code)).toEqual([
      "Layout/TrailingWhitespace",
      "Layout/TrailingWhitespace",
      "Layout/TrailingWhitespace",
    ]);
    expect(result.offenses.every((o) => o.fix?.safe === true)).toBe(true);
    expect(fixed).toBe("def greet\n  'hi'\nend\n");

    const crlf = "x = 1   \r\ny = 2\t\r\n";
    const crlfRes = await autoFixSafeSnippet(crlf, { rules: TRAILING_WS_RULES });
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
      "",
    ].join("\n");

    const { fixed, result } = await autoFixSafeSnippet(code, {
      rules: TRAILING_WS_RULES,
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
        "",
      ].join("\n")
    );
  });
});
