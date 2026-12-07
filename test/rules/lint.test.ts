import { describe, expect, it } from "vitest";
import { parseRuby } from "../../server/src/parser.js";
import { LINT_RULES } from "../../server/src/rules/index.js";
import {
  autoFixSafeSnippet,
  autoFixSnippet,
  lintSnippet,
} from "../helpers.js";

describe("Lint/* rules", () => {
  it("Lint/Debugger flags debugger calls and safely removes standalone statements & postfix modifiers (C2)", async () => {
    const code = [
      "def process",
      "  binding.pry",
      "  byebug",
      "  debugger",
      "  binding.irb if ENV['DEBUG']",
      "  save_and_open_page unless ok?",
      "  42",
      "end",
    ].join("\n");

    const { fixed, result } = await autoFixSafeSnippet(code, {
      rules: LINT_RULES,
    });
    expect(result.offenses).toHaveLength(5);
    expect(result.offenses.every((o) => o.code === "Lint/Debugger")).toBe(true);
    expect(result.offenses.every((o) => o.fix?.safe === true)).toBe(true);
    expect(fixed).toBe("def process\n  42\nend");
  });

  it("Lint/Debugger omits auto-fix on sub-expressions so Ruby syntax/semantics are never corrupted (C2)", async () => {
    const unsafeContexts = [
      "x = byebug\nsave_record(x)\n",
      "valid? && binding.pry\ndestroy_all\n",
      "def dbg = binding.irb\n",
      "cond ? binding.pry : nil\n",
      "puts binding.pry\n",
    ];

    for (const snippet of unsafeContexts) {
      const { fixed, result } = await autoFixSnippet(snippet, {
        rules: LINT_RULES,
      });
      expect(result.offenses).toHaveLength(1);
      expect(result.offenses[0]?.code).toBe("Lint/Debugger");
      expect(result.offenses[0]?.fix).toBeUndefined();
      expect(fixed).toBe(snippet);

      const reparsed = await parseRuby(fixed);
      expect(reparsed.result.errors).toHaveLength(0);
    }

    // Semicolon-separated standalone statements on one line fix cleanly
    const semiFixed = await autoFixSafeSnippet("setup; binding.pry\n", {
      rules: LINT_RULES,
    });
    expect(semiFixed.fixed).toBe("setup\n");
  });

  it("Lint/AssignmentInCondition flags unparenthesized assignment but allows parenthesized", async () => {
    const bad = "if x = find_user\n  x\nend";
    const good = "if (x = find_user)\n  x\nend";
    const compare = "if x == find_user\n  x\nend";

    const resBad = await lintSnippet(bad, { rules: LINT_RULES });
    expect(resBad.offenses.map((o) => o.code)).toEqual([
      "Lint/AssignmentInCondition",
    ]);

    const resGood = await lintSnippet(good, { rules: LINT_RULES });
    expect(resGood.offenses).toHaveLength(0);

    const resCompare = await lintSnippet(compare, { rules: LINT_RULES });
    expect(resCompare.offenses).toHaveLength(0);
  });

  it("Lint/DuplicateHashKey flags duplicate literal keys", async () => {
    const bad = '{ a: 1, b: 2, a: 3, "x" => 1, "x" => 2 }';
    const good = '{ a: 1, b: 2, "a" => 3 }';

    const resBad = await lintSnippet(bad, { rules: LINT_RULES });
    expect(resBad.offenses.map((o) => o.code)).toEqual([
      "Lint/DuplicateHashKey",
      "Lint/DuplicateHashKey",
    ]);

    const resGood = await lintSnippet(good, { rules: LINT_RULES });
    expect(resGood.offenses).toHaveLength(0);
  });

  it("Lint/EmptyEnsure flags empty ensure blocks but ignores non-empty ones", async () => {
    const bad = "begin\n  work\nensure\nend";
    const good = "begin\n  work\nensure\n  cleanup\nend";

    const resBad = await lintSnippet(bad, { rules: LINT_RULES });
    expect(resBad.offenses.map((o) => o.code)).toEqual(["Lint/EmptyEnsure"]);

    const resGood = await lintSnippet(good, { rules: LINT_RULES });
    expect(resGood.offenses).toHaveLength(0);
  });

  it("Lint/FloatComparison flags == and != against float literals", async () => {
    const bad = "if total == 0.3 || price != 1.5\n  true\nend";
    const good = "if (total - 0.3).abs < 1e-6 && count == 3\n  true\nend";

    const resBad = await lintSnippet(bad, { rules: LINT_RULES });
    expect(resBad.offenses.map((o) => o.code)).toEqual([
      "Lint/FloatComparison",
      "Lint/FloatComparison",
    ]);

    const resGood = await lintSnippet(good, { rules: LINT_RULES });
    expect(resGood.offenses).toHaveLength(0);
  });

  it("Lint/RescueException flags `rescue Exception` with an unsafe quick-fix to `StandardError` (H1)", async () => {
    const bad = "begin\n  risky\nrescue Exception => e\n  log(e)\nend";
    const good = "begin\n  risky\nrescue StandardError => e\n  log(e)\nend";

    const { fixed, result } = await autoFixSnippet(bad, { rules: LINT_RULES });
    expect(result.offenses.map((o) => o.code)).toEqual([
      "Lint/RescueException",
    ]);
    expect(result.offenses[0]?.fix?.safe).toBe(false);
    expect(fixed).toBe(good);

    // Safe-only SourceFixAll leaves rescue Exception untouched
    const safePass = await autoFixSafeSnippet(bad, { rules: LINT_RULES });
    expect(safePass.fixed).toBe(bad);

    const resGood = await lintSnippet(good, { rules: LINT_RULES });
    expect(resGood.offenses).toHaveLength(0);
  });

  it("Lint/PredicateReturn flags predicate methods returning non-boolean values and pure boolean methods missing `?`", async () => {
    const code = [
      "# test only",
      "def sample?",
      '  "test"',
      "end",
      "",
      "def count_ok?(flag)",
      "  return 42 if flag",
      "  true",
      "end",
      "",
      "def admin",
      '  role == "admin"',
      "end",
      "",
      "def active",
      "  return false unless enabled?",
      "  true",
      "end",
      "",
      "# Valid cases (must not be flagged)",
      "def valid_predicate?",
      "  @flag",
      "end",
      "",
      "def sync_data",
      "  update_remote!",
      "  true",
      "end",
      "",
      "def call",
      "  true",
      "end",
      "",
      "def ==(other)",
      "  other.equal?(self)",
      "end",
      "",
      "# Conditionals without `else` implicitly return `nil` (not strictly boolean)",
      "def check_cache",
      "  return true if cached?",
      "end",
      "",
      "def maybe_flag(user)",
      "  if user.active?",
      "    true",
      "  end",
      "end",
      "",
      "def maybe_unless(user)",
      "  unless user.banned?",
      "    true",
      "  end",
      "end",
      "",
      "def maybe_case(role)",
      "  case role",
      "  when :admin then true",
      "  end",
      "end",
      "",
    ].join("\n");

    const res = await lintSnippet(code, { rules: LINT_RULES });
    const predicateOffenses = res.offenses.filter(
      (o) => o.code === "Lint/PredicateReturn"
    );
    expect(predicateOffenses.map((o) => o.message)).toEqual([
      'Predicate method `sample?` returns a non-boolean value (`"test"`). Return `true`/`false` or remove the `?` suffix.',
      "Predicate method `count_ok?` returns a non-boolean value (`42`). Return `true`/`false` or remove the `?` suffix.",
      "Method `admin` only returns boolean values. Consider renaming it to `admin?`.",
      "Method `active` only returns boolean values. Consider renaming it to `active?`.",
    ]);
  });
});
