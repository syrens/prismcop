import { describe, expect, it } from "vitest";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import { outputSafetyRule } from "../../server/src/rules/rails/outputSafety.js";
import { permitAllParametersRule } from "../../server/src/rules/rails/permitAllParameters.js";
import { evalRule } from "../../server/src/rules/security/eval.js";
import { securityOpenRule } from "../../server/src/rules/security/open.js";
import { lintSnippet } from "../helpers.js";

describe("Security guardrail rules (v0.3.0)", () => {
  it("Rails/OutputSafety flags .html_safe and raw(...) with accurate multibyte UTF-8 offsets", async () => {
    const code = [
      'label = "🚀 café ".html_safe',
      "raw(comment.body)",
      "sanitize(comment.body)",
    ].join("\n");

    const res = await lintSnippet(code, { rules: [outputSafetyRule] });
    expect(res.offenses.map((o) => o.code)).toEqual([
      "Rails/OutputSafety",
      "Rails/OutputSafety",
    ]);

    const first = res.offenses[0]!;
    expect(res.parsed.mapper.sliceBytes(first.startOffset, first.length)).toBe(
      "html_safe"
    );
    const firstRange = res.parsed.mapper.byteRangeToLspRange(
      first.startOffset,
      first.length
    );
    expect(firstRange.start.character).toBe(code.indexOf("html_safe"));
  });

  it("Rails/PermitAllParameters flags .permit! but allows explicit .permit(...)", async () => {
    const code = [
      "params[:user].permit!",
      "params.require(:user).permit(:name, :email)",
    ].join("\n");

    const res = await lintSnippet(code, { rules: [permitAllParametersRule] });
    expect(res.offenses.map((o) => o.code)).toEqual([
      "Rails/PermitAllParameters",
    ]);
  });

  it("Security/Open flags dynamic/parenthesized/conditional open & URI.open and pipe commands, while allowing static file paths (m1)", async () => {
    const code = [
      "open(url)",
      "Kernel.open(@path)",
      'URI.open("https://#{host}/feed")',
      'open("|ls -la")',
      'open("|\\xFF")',
      "open((url))",
      "open(cond ? url1 : url2)",
      "URI.open(CONST_URL)",
      'open("README.md")',
      'open(("README.md"))',
      'URI.open("https://example.com/static.json")',
    ].join("\n");

    const res = await lintSnippet(code, { rules: [securityOpenRule] });
    expect(res.offenses.map((o) => o.code)).toEqual([
      "Security/Open",
      "Security/Open",
      "Security/Open",
      "Security/Open",
      "Security/Open",
      "Security/Open",
      "Security/Open",
      "Security/Open",
    ]);
  });

  it("Security/Eval uses Warning severity and flags string/dynamic eval, binding.eval, instance_eval, and class_eval while allowing block forms (M1)", async () => {
    const code = [
      'eval("1 + 1")',
      "binding.eval(params[:code])",
      'obj.instance_eval("foo")',
      "obj.instance_eval(params[:code])",
      'Klass.class_eval("def #{name}; end")',
      "Klass.class_eval(user_input)",
      "Mod.module_eval(@src)",
      "obj.instance_eval { @secret }",
      "obj.instance_eval(&blk)",
      "Klass.class_eval do; def ok; end; end",
      'sandbox.eval("safe custom method")',
    ].join("\n");

    const res = await lintSnippet(code, { rules: [evalRule] });
    expect(res.offenses.map((o) => o.code)).toEqual([
      "Security/Eval",
      "Security/Eval",
      "Security/Eval",
      "Security/Eval",
      "Security/Eval",
      "Security/Eval",
      "Security/Eval",
    ]);
    expect(
      res.offenses.every((o) => o.severity === DiagnosticSeverity.Warning)
    ).toBe(true);
  });
});
