import { describe, expect, it } from "vitest";
import { parseRuby } from "../server/src/parser.js";
import { ALL_RULES } from "../server/src/rules/index.js";
import { autoFixSafeSnippet, autoFixSnippet } from "./helpers.js";

const FIXTURE_CORPUS: Array<{
  name: string;
  filePath: string;
  rubyVersions: number[];
  code: string;
}> = [
  {
    name: "adversarial debugger contexts (assignment, &&, modifier if, endless def, ternary, puts)",
    filePath: "app/controllers/orders_controller.rb",
    rubyVersions: [3.0, 3.3, 3.4],
    code: [
      "class OrdersController < ApplicationController",
      "  def create",
      "    binding.pry",
      "    binding.irb if ENV['DEBUG']",
      "    byebug unless ready?",
      "    x = byebug",
      "    valid? && binding.pry",
      "    destroy_all_stale",
      "    cond ? binding.pry : nil",
      "    puts binding.pry",
      "    puts '🚀 processing café'",
      "    render json: { x:, ok: true }, status: 201",
      "  end",
      "  def dbg = binding.irb",
      "end",
    ].join("\n"),
  },
  {
    name: "ActiveRecord scopes, SaveBang, Pluck subscript & YAML.load",
    filePath: "app/services/sync_users.rb",
    rubyVersions: [2.6, 3.0, 3.3],
    code: [
      "class SyncUsers",
      "  STATUSES = %w[pending active]",
      "  def call(user, options)",
      "    STATUSES.each { |s| log(s) }",
      "    options.update(retries: 3)",
      "    Stripe::Customer.create(email: user.email)",
      "    user.save",
      "    User.where(active: true).each { |u| u.update(synced: true) }",
      "    emails = User.where(active: true).map { |u| u[:email] }",
      "    names = User.where(active: true).map(&:full_name)",
      "    cfg = YAML.load(raw_yaml)",
      "    legacy = YAML.load(raw_yaml, 'config.yml')",
      "    [emails, names, cfg, legacy]",
      "  rescue Exception => e",
      "    Rails.logger.error(e)",
      "  end",
      "end",
    ].join("\n"),
  },
  {
    name: "CRLF + UTF-8 BOM + multi-byte emojis + EOF without newline",
    filePath: "app/controllers/unicode_controller.rb",
    rubyVersions: [3.0, 3.2],
    code: [
      "\uFEFF# 日本語 👨‍👩‍👧‍👦",
      "def index",
      "  puts 'café 🚀'",
      "  binding.pry",
      "  payload = { user:, title: '€' }",
      "  render json: payload, status: 422",
      "end",
      "byebug",
    ].join("\r\n"),
  },
  {
    name: "pattern matching hash destructuring mixed with hash literal omission",
    filePath: "app/models/matcher.rb",
    rubyVersions: [2.7, 3.0, 3.2],
    code: [
      "def extract(payload)",
      "  case payload",
      "  in { name:, role: 'admin' }",
      "    { name:, admin: true }",
      "  else",
      "    nil",
      "  end",
      "end",
    ].join("\n"),
  },
];

describe("Property: SourceFixAll always produces syntax-error-free Ruby", () => {
  it("preserves valid Ruby AST (0 parse errors) under both safe-only and includeUnsafe SourceFixAll", async () => {
    for (const fixture of FIXTURE_CORPUS) {
      for (const rubyVersion of fixture.rubyVersions) {
        // Parse under 3.4 grammar to verify resulting Ruby syntax is valid
        const parseCheckVersion = Math.max(rubyVersion, 3.3);

        // 1. Default safe-only SourceFixAll
        const safePass1 = await autoFixSafeSnippet(fixture.code, {
          rubyVersion,
          filePath: fixture.filePath,
          rules: ALL_RULES,
        });
        const parsedSafe1 = await parseRuby(safePass1.fixed, {
          targetRubyVersion: parseCheckVersion,
        });
        expect(
          parsedSafe1.result.errors,
          `Safe fixAll produced syntax errors on "${fixture.name}" (Ruby ${rubyVersion}):\n${safePass1.fixed}`
        ).toHaveLength(0);

        // Second safe pass must be idempotent
        const safePass2 = await autoFixSafeSnippet(safePass1.fixed, {
          rubyVersion,
          filePath: fixture.filePath,
          rules: ALL_RULES,
        });
        expect(safePass2.fixed).toBe(safePass1.fixed);

        // 2. Opt-in includeUnsafe SourceFixAll
        const unsafePass = await autoFixSnippet(fixture.code, {
          rubyVersion,
          filePath: fixture.filePath,
          rules: ALL_RULES,
          safeOnly: false,
        });
        const parsedUnsafe = await parseRuby(unsafePass.fixed, {
          targetRubyVersion: parseCheckVersion,
        });
        expect(
          parsedUnsafe.result.errors,
          `Unsafe fixAll produced syntax errors on "${fixture.name}" (Ruby ${rubyVersion}):\n${unsafePass.fixed}`
        ).toHaveLength(0);
      }
    }
  });
});
