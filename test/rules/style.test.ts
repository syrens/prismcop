import { describe, expect, it } from "vitest";
import { STYLE_RULES } from "../../server/src/rules/index.js";
import {
  autoFixSafeSnippet,
  autoFixSnippet,
  lintSnippet,
} from "../helpers.js";

describe("Style/* rules", () => {
  describe("Style/FrozenStringLiteralComment", () => {
    it("flags missing comment on Ruby >= 2.3 and inserts it safely at line 1", async () => {
      const code = "class User\nend\n";
      const { fixed, result } = await autoFixSafeSnippet(code, {
        rubyVersion: 3.2,
        rules: STYLE_RULES,
      });

      expect(result.offenses.map((o) => o.code)).toEqual([
        "Style/FrozenStringLiteralComment",
      ]);
      expect(result.offenses[0]?.fix?.safe).toBe(true);
      expect(fixed).toBe("# frozen_string_literal: true\n\nclass User\nend\n");
    });

    it("inserts comment after shebang and encoding magic comment", async () => {
      const code = "#!/usr/bin/env ruby\n# encoding: utf-8\nputs 'hi'\n";
      const { fixed, result } = await autoFixSafeSnippet(code, {
        rubyVersion: 3.3,
        rules: STYLE_RULES,
      });

      expect(result.offenses).toHaveLength(1);
      expect(fixed).toBe(
        "#!/usr/bin/env ruby\n# encoding: utf-8\n# frozen_string_literal: true\n\nputs 'hi'\n"
      );
    });

    it("skips Ruby < 2.3 (e.g. 2.1.5), empty files, and files that already have the comment", async () => {
      const legacy = await lintSnippet("class Legacy\nend\n", {
        rubyVersion: 2.1,
        rules: STYLE_RULES,
      });
      expect(legacy.offenses).toHaveLength(0);

      const empty = await lintSnippet("   \n\n", {
        rubyVersion: 3.3,
        rules: STYLE_RULES,
      });
      expect(empty.offenses).toHaveLength(0);

      const alreadyPresent = await lintSnippet(
        "# frozen_string_literal: true\n\nclass User; end\n",
        { rubyVersion: 3.3, rules: STYLE_RULES }
      );
      expect(alreadyPresent.offenses).toHaveLength(0);

      const emacsStyle = await lintSnippet(
        "# -*- frozen_string_literal: true -*-\nclass User; end\n",
        { rubyVersion: 3.3, rules: STYLE_RULES }
      );
      expect(emacsStyle.offenses).toHaveLength(0);
    });

    it("supports EnforcedStyle: 'never' to remove frozen_string_literal comments", async () => {
      const code = "# frozen_string_literal: true\nclass User\nend\n";
      const { fixed, result } = await autoFixSafeSnippet(code, {
        rubyVersion: 3.3,
        rules: STYLE_RULES,
        config: {
          copOptions: new Map([
            ["Style/FrozenStringLiteralComment", { EnforcedStyle: "never" }],
          ]),
        },
      });

      expect(result.offenses.map((o) => o.code)).toEqual([
        "Style/FrozenStringLiteralComment",
      ]);
      expect(fixed).toBe("class User\nend\n");
    });

    it("flags `# frozen_string_literal: false` under EnforcedStyle: always with unsafe fix (M1)", async () => {
      const code = "# frozen_string_literal: false\nx = 1\n";
      const safeRes = await autoFixSafeSnippet(code, {
        rubyVersion: 3.3,
        rules: STYLE_RULES,
      });
      expect(safeRes.result.offenses.map((o) => o.code)).toEqual([
        "Style/FrozenStringLiteralComment",
      ]);
      expect(safeRes.result.offenses[0]?.fix?.safe).toBe(false);
      // Safe-only fixAll does not silently mutate `false` -> `true`
      expect(safeRes.fixed).toBe(code);

      const unsafeRes = await autoFixSnippet(code, {
        rubyVersion: 3.3,
        rules: STYLE_RULES,
      });
      expect(unsafeRes.fixed).toBe("# frozen_string_literal: true\nx = 1\n");
    });

    it("never splits multibyte UTF-8 characters or UTF-16 surrogate pairs on line 1 (M2)", async () => {
      const accented = await lintSnippet("é = 1\n", {
        rubyVersion: 3.3,
        rules: STYLE_RULES,
      });
      const accentedOffense = accented.offenses[0]!;
      expect(
        accented.parsed.mapper.sliceBytes(
          accentedOffense.startOffset,
          accentedOffense.length
        )
      ).toBe("é");
      expect(
        accented.parsed.mapper.byteRangeToLspRange(
          accentedOffense.startOffset,
          accentedOffense.length
        )
      ).toEqual({
        start: { line: 0, character: 0 },
        end: { line: 0, character: 1 },
      });

      const emoji = await lintSnippet("# 🚀 launch\nx = 1\n", {
        rubyVersion: 3.3,
        rules: STYLE_RULES,
      });
      expect(emoji.offenses[0]?.length).toBe(1);

      const leadingEmoji = await lintSnippet("🚀 = 1\n", {
        rubyVersion: 3.3,
        rules: STYLE_RULES,
      });
      const emojiOffense = leadingEmoji.offenses.find(
        (o) => o.code === "Style/FrozenStringLiteralComment"
      )!;
      expect(
        leadingEmoji.parsed.mapper.sliceBytes(
          emojiOffense.startOffset,
          emojiOffense.length
        )
      ).toBe("🚀");
      expect(
        leadingEmoji.parsed.mapper.byteRangeToLspRange(
          emojiOffense.startOffset,
          emojiOffense.length
        )
      ).toEqual({
        start: { line: 0, character: 0 },
        end: { line: 0, character: 2 },
      });
    });
  });

  describe("Style/RedundantReturn", () => {
    it("flags single-value final `return` in a method and safely strips `return`", async () => {
      const code = [
        "# frozen_string_literal: true",
        "",
        "def compute(x)",
        "  val = x * 2",
        "  return val + 1",
        "end",
      ].join("\n");

      const { fixed, result } = await autoFixSafeSnippet(code, {
        rules: STYLE_RULES,
      });
      expect(result.offenses.map((o) => o.code)).toEqual([
        "Style/RedundantReturn",
      ]);
      expect(result.offenses[0]?.fix?.safe).toBe(true);
      expect(fixed).toBe(
        [
          "# frozen_string_literal: true",
          "",
          "def compute(x)",
          "  val = x * 2",
          "  val + 1",
          "end",
        ].join("\n")
      );
    });

    it("does NOT flag multi-value returns, bare returns, modifier returns, or splat returns", async () => {
      const code = [
        "# frozen_string_literal: true",
        "",
        "def multi",
        "  return 1, 2",
        "end",
        "",
        "def bare",
        "  return",
        "end",
        "",
        "def guarded(flag)",
        "  return 42 if flag",
        "end",
        "",
        "def splat(arr)",
        "  return *arr",
        "end",
      ].join("\n");

      const res = await lintSnippet(code, { rules: STYLE_RULES });
      expect(res.offenses).toHaveLength(0);
    });
  });
});
