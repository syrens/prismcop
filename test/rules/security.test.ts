import { describe, expect, it } from "vitest";
import { SECURITY_RULES } from "../../server/src/rules/index.js";
import {
  autoFixSafeSnippet,
  autoFixSnippet,
  lintSnippet,
} from "../helpers.js";

describe("Security/* rules", () => {
  it("Security/Eval flags eval(...) and Kernel.eval(...) but not obj.eval(...)", async () => {
    const code = [
      'eval("1 + 1")',
      'Kernel.eval("1 + 1")',
      'sandbox.eval("1 + 1")',
    ].join("\n");

    const res = await lintSnippet(code, { rules: SECURITY_RULES });
    expect(res.offenses.map((o) => o.code)).toEqual([
      "Security/Eval",
      "Security/Eval",
    ]);
  });

  it("Security/YAMLLoad gates at maxRubyVersion 3.0, marks fix unsafe, and omits fix when >1 argument (H4)", async () => {
    const singleArg = "data = YAML.load(raw)\nsafe = YAML.safe_load(raw)";

    const { fixed, result } = await autoFixSnippet(singleArg, {
      rubyVersion: 3.0,
      rules: SECURITY_RULES,
    });
    expect(result.offenses.map((o) => o.code)).toEqual(["Security/YAMLLoad"]);
    expect(result.offenses[0]?.fix?.safe).toBe(false);
    expect(fixed).toBe("data = YAML.safe_load(raw)\nsafe = YAML.safe_load(raw)");

    // Safe-only SourceFixAll leaves YAML.load untouched
    const safePass = await autoFixSafeSnippet(singleArg, {
      rubyVersion: 3.0,
      rules: SECURITY_RULES,
    });
    expect(safePass.fixed).toBe(singleArg);

    // Legacy 2-argument `YAML.load(src, filename)` reports offense with NO auto-fix
    const legacyTwoArg = "cfg = YAML.load(src, 'config.yml')";
    const twoArgRes = await lintSnippet(legacyTwoArg, {
      rubyVersion: 2.6,
      rules: SECURITY_RULES,
    });
    expect(twoArgRes.offenses).toHaveLength(1);
    expect(twoArgRes.offenses[0]?.fix).toBeUndefined();

    // Ruby 3.1+ (Psych 4): YAML.load is safe_load by default -> no offense
    const ruby31Res = await lintSnippet(singleArg, {
      rubyVersion: 3.1,
      rules: SECURITY_RULES,
    });
    expect(ruby31Res.offenses).toHaveLength(0);

    const ruby33Res = await lintSnippet(singleArg, {
      rubyVersion: 3.3,
      rules: SECURITY_RULES,
    });
    expect(ruby33Res.offenses).toHaveLength(0);
  });

  it("Security/MarshalLoad flags Marshal.load and Marshal.restore", async () => {
    const code = "Marshal.load(blob)\n::Marshal.restore(blob)\nJSON.parse(blob)";

    const res = await lintSnippet(code, { rules: SECURITY_RULES });
    expect(res.offenses.map((o) => o.code)).toEqual([
      "Security/MarshalLoad",
      "Security/MarshalLoad",
    ]);
  });
});
