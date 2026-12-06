import { describe, expect, it } from "vitest";
import { PERFORMANCE_RULES } from "../../server/src/rules/index.js";
import {
  autoFixSafeSnippet,
  autoFixSnippet,
  lintSnippet,
} from "../helpers.js";

describe("Performance/* rules", () => {
  describe("Performance/Detect", () => {
    it("safely auto-fixes .first -> .detect, and marks .last -> .reverse_each.detect as unsafe (C2)", async () => {
      const code = [
        "users.select(&:active?).first",
        "users.find_all { |u| u.admin? }.last",
        "users.select { _1.ready? }.first",
      ].join("\n");

      // Safe-only SourceFixAll fixes `.first` safely and skips unsafe `.last`
      const { fixed: safeFixed, result } = await autoFixSafeSnippet(code, {
        rules: PERFORMANCE_RULES,
      });

      expect(result.offenses.map((o) => o.code)).toEqual([
        "Performance/Detect",
        "Performance/Detect",
        "Performance/Detect",
      ]);
      expect(result.offenses[0]?.fix?.safe).toBe(true);
      expect(result.offenses[1]?.fix?.safe).toBe(false);
      expect(result.offenses[2]?.fix?.safe).toBe(true);
      expect(safeFixed).toBe(
        [
          "users.detect(&:active?)",
          "users.find_all { |u| u.admin? }.last",
          "users.detect { _1.ready? }",
        ].join("\n")
      );

      // Opt-in unsafe quick-fix rewrites `.last` to `reverse_each.detect`
      const { fixed: unsafeFixed } = await autoFixSnippet(code, {
        rules: PERFORMANCE_RULES,
      });
      expect(unsafeFixed).toBe(
        [
          "users.detect(&:active?)",
          "users.reverse_each.detect { |u| u.admin? }",
          "users.detect { _1.ready? }",
        ].join("\n")
      );
    });

    it("does NOT flag .first(n) / .last(n) with positional arguments", async () => {
      const code = "users.select(&:active?).first(3)\nusers.find_all(&:ok?).last(2)";
      const res = await lintSnippet(code, { rules: PERFORMANCE_RULES });
      expect(res.offenses).toHaveLength(0);
    });
  });

  describe("Performance/Count", () => {
    it("flags select/reject chained with .count/.size/.length and safely auto-fixes select", async () => {
      const code = [
        "users.select { |u| u.active? }.count",
        "users.select(&:active?).size",
        "users.reject(&:nil?).length",
      ].join("\n");

      const { fixed, result } = await autoFixSafeSnippet(code, {
        rules: PERFORMANCE_RULES,
      });

      expect(result.offenses.map((o) => o.code)).toEqual([
        "Performance/Count",
        "Performance/Count",
        "Performance/Count",
      ]);
      expect(result.offenses[0]?.fix?.safe).toBe(true);
      expect(result.offenses[1]?.fix?.safe).toBe(true);
      expect(result.offenses[2]?.fix).toBeUndefined();
      expect(fixed).toBe(
        [
          "users.count { |u| u.active? }",
          "users.count(&:active?)",
          "users.reject(&:nil?).length",
        ].join("\n")
      );
    });

    it("does NOT flag .count when count has its own arguments or block", async () => {
      const code = [
        "users.select(&:active?).count(target)",
        "users.select(&:active?).count { |u| u.admin? }",
      ].join("\n");
      const res = await lintSnippet(code, { rules: PERFORMANCE_RULES });
      expect(res.offenses).toHaveLength(0);
    });
  });

  describe("Performance/FlatMap", () => {
    it("flags map/collect chained with .flatten(1) and safely auto-fixes to flat_map", async () => {
      const code = [
        "xs.map { |x| [x, x * 2] }.flatten(1)",
        "xs.collect(&:tags).flatten(1)",
      ].join("\n");

      const { fixed, result } = await autoFixSafeSnippet(code, {
        rules: PERFORMANCE_RULES,
      });

      expect(result.offenses.map((o) => o.code)).toEqual([
        "Performance/FlatMap",
        "Performance/FlatMap",
      ]);
      expect(result.offenses.every((o) => o.fix?.safe === true)).toBe(true);
      expect(fixed).toBe(
        ["xs.flat_map { |x| [x, x * 2] }", "xs.flat_map(&:tags)"].join("\n")
      );
    });

    it("does NOT flag recursive .flatten without argument or .flatten(2)", async () => {
      const code = "xs.map(&:items).flatten\nxs.collect(&:items).flatten(2)";
      const res = await lintSnippet(code, { rules: PERFORMANCE_RULES });
      expect(res.offenses).toHaveLength(0);
    });
  });
});
