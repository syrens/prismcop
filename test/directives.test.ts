import { describe, expect, it } from "vitest";
import { parseDirectives } from "../server/src/directives.js";
import { parseRuby } from "../server/src/parser.js";

describe("parseDirectives (# rubocop:disable / # rubocop:enable / # rubocop:todo)", () => {
  it("handles block disable and enable for multiple comma-separated cops", async () => {
    const code = [
      "puts 'line 0'",
      "# rubocop:disable Rails/Output, Lint/Debugger -- temporary",
      "puts 'line 2'",
      "binding.pry",
      "# rubocop:enable Rails/Output",
      "puts 'line 5'",
      "binding.pry",
    ].join("\n");

    const { result, mapper } = await parseRuby(code);
    const directives = parseDirectives(result.comments, mapper);

    expect(directives.isDisabled("Rails/Output", 0)).toBe(false);
    expect(directives.isDisabled("Rails/Output", 2)).toBe(true);
    expect(directives.isDisabled("Lint/Debugger", 3)).toBe(true);
    expect(directives.isDisabled("Rails/Output", 5)).toBe(false);
    expect(directives.isDisabled("Lint/Debugger", 6)).toBe(true);
  });

  it("handles `disable all` and selective re-enable", async () => {
    const code = [
      "# rubocop:disable all",
      "puts 'suppressed'",
      "# rubocop:enable Rails/Output",
      "puts 'active again'",
      "binding.pry",
    ].join("\n");

    const { result, mapper } = await parseRuby(code);
    const directives = parseDirectives(result.comments, mapper);

    expect(directives.isDisabled("Rails/Output", 1)).toBe(true);
    expect(directives.isDisabled("Lint/Debugger", 1)).toBe(true);
    expect(directives.isDisabled("Rails/Output", 3)).toBe(false);
    expect(directives.isDisabled("Lint/Debugger", 4)).toBe(true);
  });

  it("supports department-level block and trailing disables plus `# rubocop:todo` (H6)", async () => {
    const code = [
      "# rubocop:disable Rails",
      "User.all.each { |u| notify(u) }",
      "# rubocop:enable Rails/Output",
      "puts 're-enabled cop inside disabled department'",
      "User.where(active: true).each { |u| notify(u) }",
      "# rubocop:enable Rails",
      "User.all.each { |u| notify(u) }",
      "binding.pry # rubocop:disable Lint",
      "eval(raw) # rubocop:todo Security/Eval -- legacy",
    ].join("\n");

    const { result, mapper } = await parseRuby(code);
    const directives = parseDirectives(result.comments, mapper);

    expect(directives.isDisabled("Rails/FindEach", 1)).toBe(true);
    expect(directives.isDisabled("Rails/Output", 1)).toBe(true);
    expect(directives.isDisabled("Rails/Output", 3)).toBe(false);
    expect(directives.isDisabled("Rails/FindEach", 4)).toBe(true);
    expect(directives.isDisabled("Rails/FindEach", 6)).toBe(false);
    expect(directives.isDisabled("Lint/Debugger", 7)).toBe(true);
    expect(directives.isDisabled("Lint/Debugger", 6)).toBe(false);
    expect(directives.isDisabled("Security/Eval", 8)).toBe(true);
  });

  it("scopes trailing single-line disables strictly to that line", async () => {
    const code = [
      "binding.pry # rubocop:disable Lint/Debugger",
      "binding.pry",
    ].join("\n");

    const { result, mapper } = await parseRuby(code);
    const directives = parseDirectives(result.comments, mapper);

    expect(directives.isDisabled("Lint/Debugger", 0)).toBe(true);
    expect(directives.isDisabled("Lint/Debugger", 1)).toBe(false);
  });

  it("supports # prismcop:disable / # prismcop:enable while keeping Lint/Syntax non-suppressible (Phase 1)", async () => {
    const code = [
      "# prismcop:disable Performance/Detect",
      "users.select(&:ok?).first",
      "# prismcop:enable Performance/Detect",
      "users.select(&:ok?).first",
      "binding.pry # prismcop:disable Lint/Debugger",
      "def broken # prismcop:disable all, Lint/Syntax",
    ].join("\n");

    const { result, mapper } = await parseRuby(code);
    const directives = parseDirectives(result.comments, mapper);

    expect(directives.isDisabled("Performance/Detect", 1)).toBe(true);
    expect(directives.isDisabled("Performance/Detect", 3)).toBe(false);
    expect(directives.isDisabled("Lint/Debugger", 4)).toBe(true);
    expect(directives.isDisabled("Lint/Syntax", 5)).toBe(false);
  });
});
