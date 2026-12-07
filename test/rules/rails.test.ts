import { describe, expect, it } from "vitest";
import { RAILS_RULES } from "../../server/src/rules/index.js";
import {
  autoFixSafeSnippet,
  autoFixSnippet,
  lintSnippet,
} from "../helpers.js";

describe("Rails/* rules", () => {
  describe("Rails/Output (H2)", () => {
    it("flags single-arg puts/p/pp/print in relative app/ with unsafe quick-fix, and omits fix on multi-arg puts", async () => {
      const code = 'puts "hello"\np user\nputs "a", "b"';
      const { fixed, result } = await autoFixSnippet(code, {
        filePath: "/workspace/app/services/notify.rb",
        workspaceRoot: "/workspace",
        rules: RAILS_RULES,
      });

      expect(result.offenses.map((o) => o.code)).toEqual([
        "Rails/Output",
        "Rails/Output",
        "Rails/Output",
      ]);
      expect(result.offenses[0]?.fix?.safe).toBe(false);
      expect(result.offenses[1]?.fix?.safe).toBe(false);
      expect(result.offenses[2]?.fix).toBeUndefined();
      expect(fixed).toBe(
        'Rails.logger.info "hello"\nRails.logger.info user\nputs "a", "b"'
      );
    });

    it("ignores /app/lib/... container mounts, project folders named app, and zero-arg `p` calls (H2)", async () => {
      const containerRake = await lintSnippet('puts "seeding"', {
        filePath: "/app/lib/tasks/seed.rake",
        workspaceRoot: "/app",
        rules: RAILS_RULES,
      });
      expect(containerRake.offenses).toHaveLength(0);

      const namedAppFolder = await lintSnippet('puts "script"', {
        filePath: "/Users/dev/app/script/run.rb",
        workspaceRoot: "/Users/dev/app",
        rules: RAILS_RULES,
      });
      expect(namedAppFolder.offenses).toHaveLength(0);

      const barePCall = await lintSnippet("cfg = File.read(p)", {
        filePath: "app/models/user.rb",
        rules: RAILS_RULES,
      });
      expect(barePCall.offenses).toHaveLength(0);
    });
  });

  describe("Rails/FindEach (C3)", () => {
    it("flags void-context .each on core ActiveRecord scopes with an unsafe quick-fix", async () => {
      const code = [
        "User.all.each { |u| notify(u) }",
        "User.where(active: true).each { |u| notify(u) }",
        "User.where.not(role: :guest).includes(:posts).each { |u| notify(u) }",
      ].join("\n");

      const { fixed, result } = await autoFixSnippet(code, {
        rules: RAILS_RULES,
      });
      expect(result.offenses.map((o) => o.code)).toEqual([
        "Rails/FindEach",
        "Rails/FindEach",
        "Rails/FindEach",
      ]);
      expect(result.offenses[0]?.fix?.safe).toBe(true);
      expect(result.offenses[1]?.fix?.safe).toBe(false);
      expect(result.offenses[2]?.fix?.safe).toBe(false);
      expect(fixed).toBe(
        [
          "User.find_each { |u| notify(u) }",
          "User.where(active: true).find_each { |u| notify(u) }",
          "User.where.not(role: :guest).includes(:posts).find_each { |u| notify(u) }",
        ].join("\n")
      );
    });

    it("does NOT flag bare constants (STATUSES, ENV), order/limit/group chains, or value-returning .each (C3)", async () => {
      const code = [
        "STATUSES = %w[draft live]",
        "STATUSES.each { |s| puts_helper(s) }",
        "ENV.each { |k, v| register(k, v) }",
        "User.order(:created_at).each { |u| notify(u) }",
        "User.where(active: true).limit(10).each { |u| notify(u) }",
        "User.order(:id).where(active: true).each { |u| notify(u) }",
        "def cached_users",
        "  User.all.each { |u| notify(u) }",
        "end",
        "assigned = User.where(active: true).each { |u| notify(u) }",
      ].join("\n");

      const res = await lintSnippet(code, { rules: RAILS_RULES });
      expect(res.offenses).toHaveLength(0);
    });
  });

  describe("Rails/Pluck (C3)", () => {
    it("flags subscript, &:attr, and { |u| u.email } on AR scopes with unsafe pluck quick-fix", async () => {
      const code = [
        "User.where(active: true).map { |u| u[:email] }",
        "User.where(active: true).map(&:id)",
        "User.joins(:roles).collect { |u| u.email }",
      ].join("\n");

      const { fixed, result } = await autoFixSnippet(code, {
        rules: RAILS_RULES,
      });
      expect(result.offenses.map((o) => o.code)).toEqual([
        "Rails/Pluck",
        "Rails/Pluck",
        "Rails/Pluck",
      ]);
      expect(result.offenses.every((o) => o.fix?.safe === false)).toBe(true);
      expect(fixed).toBe(
        [
          "User.where(active: true).pluck(:email)",
          "User.where(active: true).pluck(:id)",
          "User.joins(:roles).pluck(:email)",
        ].join("\n")
      );
    });

    it("does NOT flag constants, predicate/Object methods (`admin?`, `to_s`), or plain arrays", async () => {
      const code = [
        "labels = ROLES.map(&:to_s)",
        "flags = User.all.map { |u| u.admin? }",
        "strs = User.where(active: true).map(&:to_s)",
        "items.map(&:id)",
      ].join("\n");

      const res = await lintSnippet(code, { rules: RAILS_RULES });
      expect(res.offenses).toHaveLength(0);
    });
  });

  describe("Rails/HttpStatus (M5)", () => {
    it("flags numeric status codes inside app/controllers/ with unsafe quick-fixes, and ignores non-controller files", async () => {
      const code = [
        "render json: errors, status: 422",
        "head 200",
        "render plain: 'missing', status: :not_found",
      ].join("\n");

      const { fixed, result } = await autoFixSnippet(code, {
        filePath: "app/controllers/users_controller.rb",
        rules: RAILS_RULES,
      });
      expect(result.offenses.map((o) => o.code)).toEqual([
        "Rails/HttpStatus",
        "Rails/HttpStatus",
      ]);
      expect(result.offenses.every((o) => o.fix?.safe === false)).toBe(true);
      expect(fixed).toBe(
        [
          "render json: errors, status: :unprocessable_entity",
          "head :ok",
          "render plain: 'missing', status: :not_found",
        ].join("\n")
      );

      // Ignored outside app/controllers/
      const inLib = await lintSnippet("head 200\nrender status: 422", {
        filePath: "lib/http_client.rb",
        rules: RAILS_RULES,
      });
      expect(inLib.offenses).toHaveLength(0);
    });
  });

  describe("Rails/SaveBang (C4)", () => {
    it("flags standalone .save, .create, .update in void context with unsafe quick-fixes", async () => {
      const code = [
        "def sync_user(user)",
        "  user.save",
        "  User.create(name: 'Ada')",
        "  user.update(active: true)",
        "  :done",
        "end",
      ].join("\n");

      const { fixed, result } = await autoFixSnippet(code, {
        filePath: "app/services/sync_user.rb",
        rules: RAILS_RULES,
      });
      expect(result.offenses.map((o) => o.code)).toEqual([
        "Rails/SaveBang",
        "Rails/SaveBang",
        "Rails/SaveBang",
      ]);
      expect(result.offenses.every((o) => o.fix?.safe === false)).toBe(true);
      expect(fixed).toBe(
        [
          "def sync_user(user)",
          "  user.save!",
          "  User.create!(name: 'Ada')",
          "  user.update!(active: true)",
          "  :done",
          "end",
        ].join("\n")
      );

      // Safe-only SourceFixAll leaves SaveBang untouched
      const safePass = await autoFixSafeSnippet(code, {
        filePath: "app/services/sync_user.rb",
        rules: RAILS_RULES,
      });
      expect(safePass.fixed).toBe(code);
    });

    it("flags standalone .save inside void blocks like .each and .transaction", async () => {
      const code = [
        "def activate_all(users)",
        "  users.each do |u|",
        "    u.update(active: true)",
        "  end",
        "end",
      ].join("\n");

      const res = await lintSnippet(code, {
        filePath: "app/services/activate_all.rb",
        rules: RAILS_RULES,
      });
      expect(res.offenses.map((o) => o.code)).toEqual(["Rails/SaveBang"]);
    });

    it("skips Hash#update, hash-like variables (options/params/session), block calls, non-AR constants, and checked calls (C4)", async () => {
      const code = [
        "def build_opts(options, attrs)",
        "  options.update(timeout: 5)",
        "  attrs.update(role: 'admin')",
        "  params.update(page: 1)",
        "  session.update(seen: true)",
        "  { a: 1 }.update(b: 2)",
        "  Stripe::Customer.create(email: 'a@b.com')",
        "  Tempfile.create('export') { |f| f.write('ok') }",
        "  Dir.create('tmp_dir')",
        "  :done",
        "end",
        "",
        "def checked_calls(user, flag)",
        "  record = User.create(name: 'Ada')",
        "  user.save ? :ok : :fail",
        "  user.save || raise('failed')",
        "  user.save && notify",
        "  user.save rescue false",
        "  if flag",
        "    user.save",
        "  else",
        "    user.update(active: false)",
        "  end",
        "end",
      ].join("\n");

      const res = await lintSnippet(code, {
        filePath: "app/services/build_opts.rb",
        rules: RAILS_RULES,
      });
      expect(res.offenses).toHaveLength(0);
    });
  });
});
