import { describe, expect, it } from "vitest";
import { SYNTAX_COMPAT_RULES } from "../../server/src/rules/index.js";
import { autoFixSafeSnippet, lintSnippet } from "../helpers.js";

describe("SyntaxCompat/* rules", () => {
  it("SyntaxCompat/SafeNavigation flags &. calls and operator-writes on Ruby <= 2.2, but not 2.3+ (M4)", async () => {
    const code = [
      "user&.profile&.name",
      "user&.count += 1",
      "user&.token ||= 'x'",
      "user&.active &&= false",
    ].join("\n");

    const res22 = await lintSnippet(code, {
      rubyVersion: 2.2,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(res22.offenses).toHaveLength(5);
    expect(
      res22.offenses.every((o) => o.code === "SyntaxCompat/SafeNavigation")
    ).toBe(true);

    const res23 = await lintSnippet(code, {
      rubyVersion: 2.3,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(res23.offenses).toHaveLength(0);
  });

  it("SyntaxCompat/SquigglyHeredoc flags <<~ string and command heredocs on Ruby <= 2.2, but not 2.3+ (M4)", async () => {
    const squiggly = [
      "sql = <<~SQL",
      "  SELECT 1",
      "SQL",
      "out = <<~`SH`",
      "  echo hi",
      "SH",
      "interp = <<~`SH`",
      "  echo #{sql}",
      "SH",
    ].join("\n");
    const dash = "sql = <<-SQL\n  SELECT 1\nSQL\n";

    const resSquiggly22 = await lintSnippet(squiggly, {
      rubyVersion: 2.2,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(resSquiggly22.offenses.map((o) => o.code)).toEqual([
      "SyntaxCompat/SquigglyHeredoc",
      "SyntaxCompat/SquigglyHeredoc",
      "SyntaxCompat/SquigglyHeredoc",
    ]);

    const resDash21 = await lintSnippet(dash, {
      rubyVersion: 2.1,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(resDash21.offenses).toHaveLength(0);

    const resSquiggly23 = await lintSnippet(squiggly, {
      rubyVersion: 2.3,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(resSquiggly23.offenses).toHaveLength(0);
  });

  it("SyntaxCompat/NumberedParameters flags _1 on Ruby 2.6 but not 2.7+", async () => {
    const code = "[1, 2, 3].map { _1 * 2 }";

    const res26 = await lintSnippet(code, {
      rubyVersion: 2.6,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(res26.offenses.map((o) => o.code)).toEqual([
      "SyntaxCompat/NumberedParameters",
    ]);

    const res27 = await lintSnippet(code, {
      rubyVersion: 2.7,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(res27.offenses).toHaveLength(0);
  });

  it("SyntaxCompat/PatternMatching gates `case ... in` at <= 2.6 and rightward `=>` at <= 2.7 (M4)", async () => {
    const caseIn = "case payload\nin { id: Integer => id }\n  id\nend";
    const rightward = "payload => { id: }";

    const resCase26 = await lintSnippet(caseIn, {
      rubyVersion: 2.6,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(resCase26.offenses.map((o) => o.code)).toEqual([
      "SyntaxCompat/PatternMatching",
    ]);

    // `case ... in` is valid on Ruby 2.7, while `payload => ...` still requires Ruby 3.0+
    const resCase27 = await lintSnippet(caseIn, {
      rubyVersion: 2.7,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(resCase27.offenses).toHaveLength(0);

    const resRightward27 = await lintSnippet(rightward, {
      rubyVersion: 2.7,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(resRightward27.offenses.map((o) => o.code)).toEqual([
      "SyntaxCompat/PatternMatching",
    ]);

    const resRightward30 = await lintSnippet(rightward, {
      rubyVersion: 3.0,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(resRightward30.offenses).toHaveLength(0);
  });

  it("SyntaxCompat/EndlessMethod flags `def foo = bar` on Ruby 2.7 with safe auto-fix and allows on 3.0+", async () => {
    const endless = "  def self.find(id) = where(id: id)";
    const normal = "def square(x)\n  x * x\nend";

    const { fixed, result: res27 } = await autoFixSafeSnippet(endless, {
      rubyVersion: 2.7,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(res27.offenses.map((o) => o.code)).toEqual([
      "SyntaxCompat/EndlessMethod",
    ]);
    expect(res27.offenses[0]?.fix?.safe).toBe(true);
    expect(fixed).toBe("  def self.find(id)\n    where(id: id)\n  end");

    const resNormal27 = await lintSnippet(normal, {
      rubyVersion: 2.7,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(resNormal27.offenses).toHaveLength(0);

    const res30 = await lintSnippet(endless, {
      rubyVersion: 3.0,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(res30.offenses).toHaveLength(0);
  });

  it("SyntaxCompat/HashValueOmission flags `{ user: }` on <= 3.0 with safe fix, while ignoring `in { name: }` patterns (H5)", async () => {
    const hashLiteral = "render json: { user:, status: :ok }";

    const { fixed, result } = await autoFixSafeSnippet(hashLiteral, {
      rubyVersion: 3.0,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(result.offenses.map((o) => o.code)).toEqual([
      "SyntaxCompat/HashValueOmission",
    ]);
    expect(result.offenses[0]?.fix?.safe).toBe(true);
    expect(fixed).toBe("render json: { user: user, status: :ok }");

    const res31 = await lintSnippet(hashLiteral, {
      rubyVersion: 3.1,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(res31.offenses).toHaveLength(0);

    // Pattern matching `in { name:, age: }` is valid Ruby 2.7/3.0 syntax and must NOT be flagged
    const hashPattern = "case payload\nin { name:, age: }\n  [name, age]\nend";
    const resPattern27 = await lintSnippet(hashPattern, {
      rubyVersion: 2.7,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(resPattern27.offenses).toHaveLength(0);

    const resPattern30 = await lintSnippet(hashPattern, {
      rubyVersion: 3.0,
      rules: SYNTAX_COMPAT_RULES,
    });
    expect(resPattern30.offenses).toHaveLength(0);
  });
});
