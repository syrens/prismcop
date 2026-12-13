import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALL_RULES } from "../../server/src/rules/index.js";
import { trailingEmptyLinesRule } from "../../server/src/rules/layout/trailingEmptyLines.js";
import { duplicateMethodsRule } from "../../server/src/rules/lint/duplicateMethods.js";
import { suppressedExceptionRule } from "../../server/src/rules/lint/suppressedException.js";
import { unusedBlockArgumentRule } from "../../server/src/rules/lint/unusedBlockArgument.js";
import { unusedMethodArgumentRule } from "../../server/src/rules/lint/unusedMethodArgument.js";
import { uselessAssignmentRule } from "../../server/src/rules/lint/uselessAssignment.js";
import { railsBlankRule } from "../../server/src/rules/rails/blank.js";
import { hasManyOrHasOneDependentRule } from "../../server/src/rules/rails/hasManyOrHasOneDependent.js";
import { railsPresentRule } from "../../server/src/rules/rails/present.js";
import { hashSyntaxRule } from "../../server/src/rules/style/hashSyntax.js";
import {
  autoFixSafeSnippet,
  autoFixSnippet,
  lintSnippet,
} from "../helpers.js";

describe("Save-time unused code, layout & hash syntax cops", () => {
  it("Lint/UnusedMethodArgument flags unused params, safely prefixes `_` on positional/rest/block, and skips empty/super/_-prefixed", async () => {
    const code = [
      "def greet(name, locale, *extra, opt: 1, **meta, &blk)",
      '  "Hello #{name}"',
      "end",
      "",
      "def noop(a, b)",
      "end",
      "",
      "def delegate(a, b)",
      "  super",
      "end",
      "",
      "def ignored(_a, b = _a)",
      "  b",
      "end",
      "",
      "def with_default_ref(a, b = a + 1)",
      "  b",
      "end",
      "",
    ].join("\n");

    const safeRes = await autoFixSafeSnippet(code, {
      rules: [unusedMethodArgumentRule],
    });
    expect(safeRes.result.offenses).toHaveLength(5);
    // Positional/rest/kwrest/block params get safe: true; keyword param `opt` gets safe: false
    const keywordOff = safeRes.result.offenses.find((o) =>
      o.message.includes("`opt`")
    );
    expect(keywordOff?.fix?.safe).toBe(false);
    expect(safeRes.fixed).toContain(
      "def greet(name, _locale, *_extra, opt: 1, **_meta, &_blk)"
    );

    const allRes = await autoFixSnippet(code, {
      rules: [unusedMethodArgumentRule],
    });
    expect(allRes.fixed).toContain(
      "def greet(name, _locale, *_extra, _opt: 1, **_meta, &_blk)"
    );
  });

  it("Lint/UnusedBlockArgument flags unused block/lambda args and safely prefixes `_`", async () => {
    const code = [
      "users.each_with_index do |user, idx|",
      "  notify(user)",
      "end",
      "fn = ->(a, b) { a * 2 }",
      "items.each { |_ignored| work }",
      "items.each { |empty_body| }",
      "",
    ].join("\n");

    const safeRes = await autoFixSafeSnippet(code, {
      rules: [unusedBlockArgumentRule],
    });
    expect(safeRes.result.offenses).toHaveLength(2);
    expect(safeRes.result.offenses.every((o) => o.fix?.safe === true)).toBe(
      true
    );
    expect(safeRes.fixed).toContain("users.each_with_index do |user, _idx|");
    expect(safeRes.fixed).toContain("fn = ->(a, _b) { a * 2 }");
  });

  it("Lint/UselessAssignment flags unread and overwritten locals while allowing closures, loops, and branches", async () => {
    const code = [
      "def compute(items)",
      "  unused_var = 42",
      "  reassigned = 1",
      "  reassigned = 2",
      "  acc = 0",
      "  acc = acc + 1",
      "  found = false",
      "  items.each do |item|",
      "    tmp_unused = item",
      "    found = true if item.ok?",
      "  end",
      "  if found",
      "    branch_val = 10",
      "  else",
      "    branch_val = 20",
      "  end",
      "  _ignored = 99",
      "  [reassigned, acc, branch_val]",
      "end",
      "",
      "items.each do |x|",
      "  top_unused = x",
      "  puts x",
      "end",
      "",
      "def run_pipeline",
      "  begin",
      "    stage = :connect",
      "    connect!",
      "    stage = :query",
      "    query!",
      "  rescue StandardError => e",
      "    log(stage, e)",
      "  end",
      "end",
      "",
      "def rescue_ignores_unrelated",
      "  begin",
      "    a = 1",
      "    a = 2",
      "    work(a)",
      "  rescue StandardError => e",
      "    log(e)",
      "  end",
      "end",
      "",
    ].join("\n");

    const res = await lintSnippet(code, { rules: [uselessAssignmentRule] });
    expect(res.offenses.map((o) => o.message)).toEqual([
      "Useless assignment to variable `unused_var` — remove the unused variable or prefix with `_`.",
      "Useless assignment to variable `reassigned` (reassigned before being read) — remove the dead assignment.",
      "Useless assignment to variable `tmp_unused` — remove the unused variable or prefix with `_`.",
      "Useless assignment to variable `top_unused` — remove the unused variable or prefix with `_`.",
      "Useless assignment to variable `a` (reassigned before being read) — remove the dead assignment.",
    ]);
  });

  it("Layout/TrailingEmptyLines safely adds missing final newline and trims extra trailing blank lines", async () => {
    const missing = await autoFixSafeSnippet("x = 1", {
      rules: [trailingEmptyLinesRule],
    });
    expect(missing.result.offenses).toHaveLength(1);
    expect(missing.result.offenses[0]?.message).toBe(
      "Final newline missing — add a single trailing newline at the end of the file."
    );
    expect(missing.fixed).toBe("x = 1\n");

    const extra = await autoFixSafeSnippet("x = 1\n\n\n", {
      rules: [trailingEmptyLinesRule],
    });
    expect(extra.result.offenses).toHaveLength(1);
    expect(extra.result.offenses[0]?.message).toBe(
      "2 trailing blank lines — keep a single trailing newline at the end of the file."
    );
    expect(extra.fixed).toBe("x = 1\n");

    const crlf = await autoFixSafeSnippet("a = 1\r\nb = 2\r\n\r\n", {
      rules: [trailingEmptyLinesRule],
    });
    expect(crlf.fixed).toBe("a = 1\r\nb = 2\r\n");

    const clean = await lintSnippet("x = 1\n", {
      rules: [trailingEmptyLinesRule],
    });
    expect(clean.offenses).toHaveLength(0);
  });

  it("Style/HashSyntax safely rewrites Ruby 1.8 symbol hash rockets to Ruby 1.9 shorthand", async () => {
    const code =
      'h = { :foo => 1, :bar=>2, :ok? => true, :"with-dash" => 3, "str" => 4, clean: 5 }\n';
    const safeRes = await autoFixSafeSnippet(code, {
      rubyVersion: 3.3,
      rules: [hashSyntaxRule],
    });
    expect(safeRes.result.offenses).toHaveLength(3);
    expect(safeRes.result.offenses.every((o) => o.fix?.safe === true)).toBe(
      true
    );
    expect(safeRes.fixed).toBe(
      'h = { foo: 1, bar: 2, ok?: true, :"with-dash" => 3, "str" => 4, clean: 5 }\n'
    );

    // Ruby 2.1 skips `?`/`!` symbol labels (`:ok? => true`)
    const ruby21 = await lintSnippet("{ :ok? => true, :foo => 1 }\n", {
      rubyVersion: 2.1,
      rules: [hashSyntaxRule],
    });
    expect(ruby21.offenses).toHaveLength(1);
    expect(ruby21.offenses[0]?.message).toContain("`foo:`");
  });
});

describe("Junior-dev Rails & Ruby guardrail cops", () => {
  it("Lint/SuppressedException flags empty rescues (unless commented) and inline rescue modifiers", async () => {
    const code = [
      "begin",
      "  risky",
      "rescue StandardError",
      "end",
      "",
      "begin",
      "  optional_task",
      "rescue StandardError",
      "  # intentionally ignored when cache is cold",
      "end",
      "",
      "begin",
      "  safe_task",
      "rescue StandardError => e",
      "  log(e)",
      "end",
      "",
      "x = parse(body) rescue nil",
      "",
    ].join("\n");

    const res = await lintSnippet(code, { rules: [suppressedExceptionRule] });
    expect(res.offenses).toHaveLength(2);
    expect(res.offenses[0]?.message).toContain("empty `rescue` block");
    expect(res.offenses[1]?.message).toContain("inline `rescue`");
  });

  it("Lint/DuplicateMethods flags duplicate instance or singleton methods while separating instance vs. class scope", async () => {
    const code = [
      "class User",
      "  def name",
      "    @name",
      "  end",
      "",
      "  def self.name",
      "    'User'",
      "  end",
      "",
      "  private def name",
      "    @other",
      "  end",
      "",
      "  class << self",
      "    def name",
      "      'DupSingleton'",
      "    end",
      "  end",
      "end",
      "",
    ].join("\n");

    const res = await lintSnippet(code, { rules: [duplicateMethodsRule] });
    expect(res.offenses).toHaveLength(2);
    expect(res.offenses[0]?.message).toContain("`User#name`");
    expect(res.offenses[1]?.message).toContain("`User.name`");
  });

  it("Rails/HasManyOrHasOneDependent flags missing dependent: in app/models and exempts through: and **opts", async () => {
    const code = [
      "class Account < ApplicationRecord",
      "  has_many :invoices",
      "  has_one :profile",
      "  has_many :payments, dependent: :destroy",
      "  has_many :tags, through: :taggings",
      "  has_one :settings, **default_opts",
      "end",
      "",
    ].join("\n");

    const modelRes = await lintSnippet(code, {
      filePath: "app/models/account.rb",
      rules: [hasManyOrHasOneDependentRule],
    });
    expect(modelRes.offenses).toHaveLength(2);

    const svcRes = await lintSnippet(code, {
      filePath: "app/services/account_builder.rb",
      rules: [hasManyOrHasOneDependentRule],
    });
    expect(svcRes.offenses).toHaveLength(0);
  });

  it("Rails/Blank and Rails/Present safely rewrite !x.present? and !x.blank? while skipping safe navigation", async () => {
    const code = [
      "a = !user.email.present?",
      "b = !user.email.blank?",
      "c = !user&.present?",
      "d = !user&.blank?",
      "",
    ].join("\n");

    const safeRes = await autoFixSafeSnippet(code, {
      rules: [railsBlankRule, railsPresentRule],
    });
    expect(safeRes.result.offenses.map((o) => o.code)).toEqual([
      "Rails/Blank",
      "Rails/Present",
    ]);
    expect(safeRes.fixed).toBe(
      [
        "a = user.email.blank?",
        "b = user.email.present?",
        "c = !user&.present?",
        "d = !user&.blank?",
        "",
      ].join("\n")
    );
  });

  it("backs every registered rule docSlug with an existing Markdown guide under docs/cops/", () => {
    const docsRoot = path.resolve(process.cwd(), "docs/cops");
    const documented = ALL_RULES.filter((r) => Boolean(r.docSlug));
    expect(documented.length).toBeGreaterThanOrEqual(25);
    for (const rule of documented) {
      expect(
        existsSync(path.join(docsRoot, `${rule.docSlug}.md`)),
        `Missing docs/cops/${rule.docSlug}.md for ${rule.code}`
      ).toBe(true);
    }
  });
});
