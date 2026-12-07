import { describe, expect, it } from "vitest";
import { documentationRule } from "../../server/src/rules/style/documentation.js";
import { documentationMethodRule } from "../../server/src/rules/style/documentationMethod.js";
import { lintSnippet } from "../helpers.js";

describe("Documentation rules (v0.3.0)", () => {
  describe("Style/Documentation", () => {
    it("flags undocumented top-level classes and modules and ignores magic comments", async () => {
      const code = [
        "# frozen_string_literal: true",
        "class InvoiceCalculator",
        "end",
        "",
        "module BillingHelpers",
        "end",
      ].join("\n");

      const res = await lintSnippet(code, {
        filePath: "app/services/invoice_calculator.rb",
        rules: [documentationRule],
      });

      expect(res.offenses.map((o) => o.code)).toEqual([
        "Style/Documentation",
        "Style/Documentation",
      ]);
      expect(res.offenses[0]?.message).toContain(
        "Missing top-level documentation comment for class `InvoiceCalculator`."
      );
      expect(res.offenses[1]?.message).toContain(
        "Missing top-level documentation comment for module `BillingHelpers`."
      );
    });

    it("accepts contiguous leading comments (including multibyte UTF-8), rejects separated comments", async () => {
      const documented = [
        "# frozen_string_literal: true",
        "",
        "# 日本語 🚀 Computes totals.",
        "class OrderSummary",
        "end",
      ].join("\n");

      const okRes = await lintSnippet(documented, {
        filePath: "app/services/order_summary.rb",
        rules: [documentationRule],
      });
      expect(okRes.offenses).toHaveLength(0);

      // Blank line between comment and class breaks contiguity
      const separated = [
        "# Separated comment",
        "",
        "class DetachedClass",
        "end",
      ].join("\n");
      const badRes = await lintSnippet(separated, {
        filePath: "app/services/detached_class.rb",
        rules: [documentationRule],
      });
      expect(badRes.offenses).toHaveLength(1);
    });

    it("rejects `#` lines inside multiline strings and recognizes `=begin ... =end` doc blocks (m3)", async () => {
      const fakeStringComment = [
        'BANNER = "line1',
        '# not actually a comment"',
        "class FakeDocClass",
        "end",
      ].join("\n");
      const fakeRes = await lintSnippet(fakeStringComment, {
        filePath: "app/services/fake_doc_class.rb",
        rules: [documentationRule],
      });
      expect(fakeRes.offenses).toHaveLength(1);

      const embDoc = [
        "=begin",
        "Embedded YARD documentation block.",
        "=end",
        "class EmbDocClass",
        "end",
      ].join("\n");
      const embRes = await lintSnippet(embDoc, {
        filePath: "app/services/emb_doc_class.rb",
        rules: [documentationRule],
      });
      expect(embRes.offenses).toHaveLength(0);
    });

    it("respects default Exclude paths, Rails base classes, migrations, and documented namespace wrappers", async () => {
      const railsBaseClasses = [
        "class User < ApplicationRecord; end",
        "class UsersController < ApplicationController; end",
        "class SyncJob < ApplicationJob; end",
        "class WelcomeMailer < ApplicationMailer; end",
        "class LegacyMailer < ActionMailer::Base; end",
        "class AddIndex < ActiveRecord::Migration[7.1]; end",
        "module Admin",
        "  # Manages tenant billing settings.",
        "  class BillingPanel; end",
        "end",
      ].join("\n");

      const appRes = await lintSnippet(railsBaseClasses, {
        filePath: "app/models/user.rb",
        rules: [documentationRule],
      });
      expect(appRes.offenses).toHaveLength(0);

      for (const excludedPath of [
        "spec/models/user_spec.rb",
        "test/models/user_test.rb",
        "db/migrate/20260101_create_users.rb",
        "config/application.rb",
      ]) {
        const res = await lintSnippet("class Unchecked; end\n", {
          filePath: excludedPath,
          rules: [documentationRule],
        });
        expect(res.offenses, `Expected ${excludedPath} to be excluded`).toHaveLength(0);
      }
    });
  });

  describe("Style/DocumentationMethod", () => {
    it("flags undocumented public methods in app/services, app/operations, app/queries and skips private/protected", async () => {
      const code = [
        "# Processes payments.",
        "class ChargeInvoice",
        "  def initialize(invoice)",
        "    @invoice = invoice",
        "  end",
        "",
        "  def call",
        "    validate!",
        "  end",
        "",
        "  def self.run_all",
        "    true",
        "  end",
        "",
        "  def self.hidden_class_helper",
        "    true",
        "  end",
        "  private_class_method :hidden_class_helper",
        "",
        "  class << self",
        "    def execute",
        "      true",
        "    end",
        "  end",
        "",
        "  def hidden_later",
        "    true",
        "  end",
        "  private :hidden_later",
        "",
        "  private def inline_helper",
        "    true",
        "  end",
        "",
        "  private",
        "",
        "  def validate!",
        "    true",
        "  end",
        "",
        "  protected",
        "",
        "  def internal_check",
        "    true",
        "  end",
        "end",
      ].join("\n");

      for (const includedPath of [
        "app/services/charge_invoice.rb",
        "app/operations/charge_invoice.rb",
        "app/queries/active_invoices.rb",
      ]) {
        const res = await lintSnippet(code, {
          filePath: includedPath,
          rules: [documentationMethodRule],
        });
        expect(res.offenses).toHaveLength(3);
        expect(res.offenses[0]?.message).toContain("`#call`");
        expect(res.offenses[1]?.message).toContain("`.run_all`");
        expect(res.offenses[2]?.message).toContain("`.execute`");
      }

      // Ignored outside default Include directories
      const modelRes = await lintSnippet(code, {
        filePath: "app/models/invoice.rb",
        rules: [documentationMethodRule],
      });
      expect(modelRes.offenses).toHaveLength(0);
    });

    it("supports inline # prismcop:disable and accurate UTF-8 byte offsets", async () => {
      const code = [
        "# 🚀 café",
        "class Demo",
        "  def skipped # prismcop:disable Style/DocumentationMethod",
        "  end",
        "  def flagged",
        "  end",
        "end",
      ].join("\n");

      const res = await lintSnippet(code, {
        filePath: "app/services/demo.rb",
        rules: [documentationMethodRule],
      });
      expect(res.offenses).toHaveLength(1);
      const off = res.offenses[0]!;
      expect(res.parsed.mapper.sliceBytes(off.startOffset, off.length)).toBe(
        "def flagged"
      );
      expect(
        res.parsed.mapper.byteRangeToLspRange(off.startOffset, off.length)
      ).toEqual({
        start: { line: 4, character: 2 },
        end: { line: 4, character: 13 },
      });
    });
  });
});
