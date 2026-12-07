import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ALL_RULES,
  DOCS_BASE_URL,
  getRuleDocUrl,
} from "../../server/src/rules/index.js";
import { environmentVariableAccessRule } from "../../server/src/rules/rails/environmentVariableAccess.js";
import { findEachRule } from "../../server/src/rules/rails/findEach.js";
import { pluckRule } from "../../server/src/rules/rails/pluck.js";
import { saveBangRule } from "../../server/src/rules/rails/saveBang.js";
import { skipsModelValidationsRule } from "../../server/src/rules/rails/skipsModelValidations.js";
import { timeZoneRule } from "../../server/src/rules/rails/timeZone.js";
import { whereExistsRule } from "../../server/src/rules/rails/whereExists.js";
import { WorkspaceManager } from "../../server/src/workspaceManager.js";
import {
  autoFixSafeSnippet,
  autoFixSnippet,
  lintSnippet,
} from "../helpers.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Rails v0.3.0 mentorship & guardrail rules", () => {
  it("Rails/FindEach safely rewrites .all.each -> .find_each and marks .where(...).each unsafe", async () => {
    const code = [
      "User.all.each { |u| notify(u) }",
      "User.where(active: true).each { |u| notify(u) }",
    ].join("\n");

    const safeRes = await autoFixSafeSnippet(code, { rules: [findEachRule] });
    expect(safeRes.result.offenses).toHaveLength(2);
    expect(safeRes.result.offenses[0]?.fix?.safe).toBe(true);
    expect(safeRes.result.offenses[1]?.fix?.safe).toBe(false);
    expect(safeRes.fixed).toBe(
      [
        "User.find_each { |u| notify(u) }",
        "User.where(active: true).each { |u| notify(u) }",
      ].join("\n")
    );

    const unsafeRes = await autoFixSnippet(code, { rules: [findEachRule] });
    expect(unsafeRes.fixed).toBe(
      [
        "User.find_each { |u| notify(u) }",
        "User.where(active: true).find_each { |u| notify(u) }",
      ].join("\n")
    );
  });

  it("Rails/Pluck flags map(&:attr) / map { |x| x.attr } on AR scopes with unsafe pluck auto-fix", async () => {
    const code = [
      "User.where(active: true).map(&:email)",
      "User.order(:id).limit(10).collect(&:name)",
      "User.distinct.map { |u| u.id }",
    ].join("\n");

    const { fixed, result } = await autoFixSnippet(code, {
      rules: [pluckRule],
    });
    expect(result.offenses).toHaveLength(3);
    expect(result.offenses.every((o) => o.fix?.safe === false)).toBe(true);
    expect(fixed).toBe(
      [
        "User.where(active: true).pluck(:email)",
        "User.order(:id).limit(10).pluck(:name)",
        "User.distinct.pluck(:id)",
      ].join("\n")
    );
  });

  it("Rails/WhereExists safely auto-fixes Hash/Array .where(...).exists? and avoids unsafe SQL/PK rewrites (C1)", async () => {
    const code = [
      "User.where(email: email).exists?",
      "User.where({ email: email }).exists?",
      'User.where(["age > ?", 18]).exists?',
      'User.where("age > ?", 18).exists?',
      'User.where("active = 1").exists?',
      "User.where(nil).exists?",
      "User.where(cond).exists?",
      "User.where(active: true).any?",
      "User.where(active: true).present?",
      "User.where(active: true).any? { |u| u.admin? }",
    ].join("\n");

    const safeRes = await autoFixSafeSnippet(code, {
      rules: [whereExistsRule],
    });
    expect(safeRes.result.offenses).toHaveLength(9);
    // Only Hash / KeywordHash / Array single-arg `.exists?` are safe: true
    expect(safeRes.result.offenses[0]?.fix?.safe).toBe(true);
    expect(safeRes.result.offenses[1]?.fix?.safe).toBe(true);
    expect(safeRes.result.offenses[2]?.fix?.safe).toBe(true);
    // Multi-arg SQL template gets unsafe array-wrapped fix (`exists?(["age > ?", 18])`)
    expect(safeRes.result.offenses[3]?.fix?.safe).toBe(false);
    expect(safeRes.result.offenses[3]?.fix?.newText).toBe(
      'exists?(["age > ?", 18])'
    );
    // Single String, nil, and dynamic var have NO auto-fix (PK/IS NULL trap)
    expect(safeRes.result.offenses[4]?.fix).toBeUndefined();
    expect(safeRes.result.offenses[5]?.fix).toBeUndefined();
    expect(safeRes.result.offenses[6]?.fix).toBeUndefined();
    // `.any?` and `.present?` with Hash arg remain unsafe
    expect(safeRes.result.offenses[7]?.fix?.safe).toBe(false);
    expect(safeRes.result.offenses[8]?.fix?.safe).toBe(false);

    expect(safeRes.fixed).toBe(
      [
        "User.exists?(email: email)",
        "User.exists?({ email: email })",
        'User.exists?(["age > ?", 18])',
        'User.where("age > ?", 18).exists?',
        'User.where("active = 1").exists?',
        "User.where(nil).exists?",
        "User.where(cond).exists?",
        "User.where(active: true).any?",
        "User.where(active: true).present?",
        "User.where(active: true).any? { |u| u.admin? }",
      ].join("\n")
    );
  });

  it("Rails/SaveBang scopes to services/jobs/workers/operations by default and skips predicate methods", async () => {
    const code = [
      "def sync(user)",
      "  user.save",
      "  :done",
      "end",
      "def save?",
      "  @record.save",
      "  true",
      "end",
    ].join("\n");

    const serviceRes = await lintSnippet(code, {
      filePath: "app/services/sync_user.rb",
      rules: [saveBangRule],
    });
    expect(serviceRes.offenses).toHaveLength(1);

    const jobRes = await lintSnippet(code, {
      filePath: "app/jobs/sync_user_job.rb",
      rules: [saveBangRule],
    });
    expect(jobRes.offenses).toHaveLength(1);

    // Ignored outside default Include paths (e.g. controllers/models) unless overridden
    const modelRes = await lintSnippet(code, {
      filePath: "app/models/user.rb",
      rules: [saveBangRule],
    });
    expect(modelRes.offenses).toHaveLength(0);
  });

  it("Rails/SkipsModelValidations flags validation-bypassing AR methods", async () => {
    const code = [
      "User.where(old: true).update_all(archived: true)",
      "user.update_column(:name, 'Bob')",
      "user.update_columns(a: 1, b: 2)",
      "Order.delete_all",
      "user.toggle!(:admin)",
      "user.touch",
      "post.increment!(:views)",
      "post.decrement!(:stock)",
    ].join("\n");

    const res = await lintSnippet(code, { rules: [skipsModelValidationsRule] });
    expect(res.offenses).toHaveLength(8);
    expect(
      res.offenses.every((o) => o.code === "Rails/SkipsModelValidations")
    ).toBe(true);
  });

  it("Rails/TimeZone flags Time.now, Date.today, and Time.parse(...) with safe auto-fixes while skipping blocks and plain-Ruby root files (M2)", async () => {
    const code = [
      "a = Time.now",
      "b = Date.today",
      'c = Time.parse("2026-12-06")',
      'with_block = Time.parse("26-01-01") { |y| y + 2000 }',
      "d = Time.current",
      "e = Time.zone.parse('2026-12-06')",
    ].join("\n");

    const { fixed, result } = await autoFixSafeSnippet(code, {
      rules: [timeZoneRule],
    });
    expect(result.offenses.map((o) => o.code)).toEqual([
      "Rails/TimeZone",
      "Rails/TimeZone",
      "Rails/TimeZone",
    ]);
    expect(result.offenses.every((o) => o.fix?.safe === true)).toBe(true);
    expect(fixed).toBe(
      [
        "a = Time.current",
        "b = Date.current",
        'c = Time.zone.parse("2026-12-06")',
        'with_block = Time.parse("26-01-01") { |y| y + 2000 }',
        "d = Time.current",
        "e = Time.zone.parse('2026-12-06')",
      ].join("\n")
    );

    for (const excludedPath of [
      "Gemfile",
      "my_gem.gemspec",
      "Rakefile",
      "bin/setup",
      "db/migrate/20260101_init.rb",
    ]) {
      const res = await lintSnippet("Time.now\nDate.today\n", {
        filePath: excludedPath,
        rules: [timeZoneRule],
      });
      expect(res.offenses, `Expected ${excludedPath} to be excluded`).toHaveLength(0);
    }
  });

  it("Rails/EnvironmentVariableAccess flags ENV[] and ENV.fetch in app layers and ignores config/initializers", async () => {
    const code = "key = ENV['SECRET']\ntimeout = ENV.fetch('TIMEOUT', 5)\n";

    const svcRes = await lintSnippet(code, {
      filePath: "app/services/stripe_client.rb",
      rules: [environmentVariableAccessRule],
    });
    expect(svcRes.offenses).toHaveLength(2);

    const initRes = await lintSnippet(code, {
      filePath: "config/initializers/stripe.rb",
      rules: [environmentVariableAccessRule],
    });
    expect(initRes.offenses).toHaveLength(0);
  });

  it("attaches codeDescription.href to LSP diagnostics and backs every docSlug with a docs/cops guide", async () => {
    const docsRoot = path.resolve(process.cwd(), "docs/cops");
    const documentedRules = ALL_RULES.filter((r) => Boolean(r.docSlug));
    expect(documentedRules.length).toBeGreaterThanOrEqual(13);

    for (const rule of documentedRules) {
      const url = getRuleDocUrl(rule.code);
      expect(url).toBe(`${DOCS_BASE_URL}/${rule.docSlug}.md`);
      expect(
        existsSync(path.join(docsRoot, `${rule.docSlug}.md`)),
        `Missing guide file docs/cops/${rule.docSlug}.md`
      ).toBe(true);
    }

    const dir = mkdtempSync(path.join(os.tmpdir(), "prismcop-doclink-"));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, "app/services"), { recursive: true });
    const fileUri = pathToFileURL(
      path.join(dir, "app/services/mailer_service.rb")
    ).href;

    const manager = new WorkspaceManager();
    manager.setWorkspaceFolders([pathToFileURL(dir).href]);
    const diagnostics = await manager.validateDocument(
      fileUri,
      "# frozen_string_literal: true\n\nnow = Time.now\n",
      1
    );

    const tzDiag = diagnostics.find((d) => d.code === "Rails/TimeZone");
    expect(tzDiag?.codeDescription?.href).toBe(
      `${DOCS_BASE_URL}/rails/time_zone.md`
    );
  });
});
