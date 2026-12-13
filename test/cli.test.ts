import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_VERSION, runCli } from "../cli/src/index.js";
import { resetConfigWarningsForTests } from "../server/src/config.js";

const tempDirs: string[] = [];

function createTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "prismcop-cli-test-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  resetConfigWarningsForTests();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function invokeCli(
  argv: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    isTTY?: boolean;
    stdinText?: string;
  } = {}
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(argv, {
    cwd: options.cwd,
    env: options.env ?? {},
    isTTY: options.isTTY ?? false,
    stdinText: options.stdinText,
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
  });
  return { code, stdout, stderr };
}

describe("PrismCop CLI (cli/src/index.ts)", () => {
  it("prints --version and --help and exits 0", async () => {
    const ver = await invokeCli(["--version"]);
    expect(ver.code).toBe(0);
    expect(ver.stdout.trim()).toBe(`PrismCop v${CLI_VERSION}`);

    const help = await invokeCli(["-h"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Usage: prismcop [options] [paths...]");
  });

  it("renders RuboCop-style text output with ^^^ caret frames, [Correctable], and ANSI color in TTY", async () => {
    const dir = createTempProject({
      "app/models/user.rb": [
        "# frozen_string_literal: true",
        "",
        "users.select(&:active?).first",
        "",
      ].join("\n"),
      "app/controllers/orders_controller.rb": [
        "# frozen_string_literal: true",
        "",
        "def create",
        "  samples",
        "",
      ].join("\n"),
      // Excluded by default
      "db/schema.rb": "users.select(&:active?).first\n",
      "vendor/bundle/gem.rb": "binding.pry\n",
    });

    const plain = await invokeCli(["."], { cwd: dir, isTTY: false });
    expect(plain.code).toBe(1);
    expect(plain.stdout).toContain("Inspecting 2 files");
    expect(plain.stdout).toContain(
      "app/models/user.rb:3:7: W: [Correctable] Performance/Detect: Use `detect` instead of `select.first` to stop iterating on the first match."
    );
    expect(plain.stdout).toContain("users.select(&:active?).first");
    expect(plain.stdout).toContain("      ^^^^^^^^^^^^^^^^^^^^^^^");
    expect(plain.stdout).toContain("E: Lint/Syntax:");
    expect(plain.stdout).toContain("2 files inspected");
    expect(plain.stdout).toContain("1 offense autocorrectable");
    // No ANSI escape codes when not TTY
    expect(plain.stdout).not.toContain("\x1b[");

    // TTY enables ANSI colors unless --no-color is passed
    const colored = await invokeCli(["."], { cwd: dir, isTTY: true });
    expect(colored.stdout).toContain("\x1b[");

    const noColor = await invokeCli(["--no-color", "."], {
      cwd: dir,
      isTTY: true,
    });
    expect(noColor.stdout).not.toContain("\x1b[");
  });

  it("outputs RuboCop-compatible JSON with --format json", async () => {
    const dir = createTempProject({
      "app/models/item.rb":
        "# frozen_string_literal: true\n\nusers.select(&:ok?).count\n",
    });

    const res = await invokeCli(["-f", "json", "."], { cwd: dir });
    expect(res.code).toBe(1);

    const parsed = JSON.parse(res.stdout) as {
      metadata: { prismcop_version: string };
      files: Array<{
        path: string;
        offenses: Array<{
          severity: string;
          cop_name: string;
          correctable: boolean;
          location: { start_line: number; start_column: number };
        }>;
      }>;
      summary: { offense_count: number; inspected_file_count: number };
    };

    expect(parsed.metadata.prismcop_version).toBe(CLI_VERSION);
    expect(parsed.summary.inspected_file_count).toBe(1);
    expect(parsed.summary.offense_count).toBe(1);
    expect(parsed.files[0]?.path).toBe("app/models/item.rb");
    expect(parsed.files[0]?.offenses[0]).toMatchObject({
      severity: "warning",
      cop_name: "Performance/Count",
      correctable: true,
      location: { start_line: 3, start_column: 7 },
    });
  });

  it("auto-switches to github formatter when GITHUB_ACTIONS=true and allows -f text override", async () => {
    const dir = createTempProject({
      "app/models/user.rb":
        "# frozen_string_literal: true\n\nusers.select(&:active?).first\n",
    });

    const ghAuto = await invokeCli(["."], {
      cwd: dir,
      env: { GITHUB_ACTIONS: "true" },
    });
    expect(ghAuto.code).toBe(1);
    expect(ghAuto.stdout).toContain(
      "::warning file=app/models/user.rb,line=3,col=7,title=Performance/Detect::Use `detect` instead of `select.first` to stop iterating on the first match."
    );

    const textOverride = await invokeCli(["-f", "text", "."], {
      cwd: dir,
      env: { GITHUB_ACTIONS: "true" },
    });
    expect(textOverride.stdout).toContain("Inspecting 1 file");
  });

  it("applies safe auto-fixes in-place with --auto-correct (-a) and exits 0 when resolved", async () => {
    const dir = createTempProject({
      "app/models/cleanme.rb": [
        "def run   ",
        "  xs = items.map { |x| [x] }.flatten(1)",
        "  return xs",
        "end",
        "",
      ].join("\n"),
    });

    const res = await invokeCli(["-a", "."], { cwd: dir });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("0 offenses detected");
    expect(res.stdout).toContain("corrected");

    const updated = readFileSync(
      path.join(dir, "app/models/cleanme.rb"),
      "utf8"
    );
    expect(updated).toBe(
      [
        "# frozen_string_literal: true",
        "",
        "def run",
        "  xs = items.flat_map { |x| [x] }",
        "  xs",
        "end",
        "",
      ].join("\n")
    );
  });

  it("supports --only, --except, --target-ruby-version, --fail-level, and --stdin", async () => {
    const stdinCode =
      "# frozen_string_literal: true\n\nuser&.name\nusers.select(&:ok?).first\n";

    // Target Ruby 2.1 flags &. (Error) and Performance/Detect (Warning)
    const onlyDetect = await invokeCli(
      ["--only", "Performance/Detect", "--stdin", "app/models/u.rb"],
      { stdinText: stdinCode }
    );
    expect(onlyDetect.code).toBe(1);
    expect(onlyDetect.stdout).toContain("Performance/Detect");
    expect(onlyDetect.stdout).not.toContain("SyntaxCompat/SafeNavigation");

    // --fail-level error ignores Warning-level Performance/Detect -> exits 0
    const failErrorOnly = await invokeCli(
      [
        "--only",
        "Performance/Detect",
        "--fail-level",
        "error",
        "--stdin",
        "app/models/u.rb",
      ],
      { stdinText: stdinCode }
    );
    expect(failErrorOnly.code).toBe(0);

    // --target-ruby-version 2.1 + --except Performance flags SafeNavigation (Error) -> exits 1
    const legacy = await invokeCli(
      [
        "--target-ruby-version",
        "2.1",
        "--except",
        "Performance",
        "--stdin",
        "app/models/u.rb",
      ],
      { stdinText: stdinCode }
    );
    expect(legacy.code).toBe(1);
    expect(legacy.stdout).toContain("SyntaxCompat/SafeNavigation");
    expect(legacy.stdout).not.toContain("Performance/Detect");
  });

  it("exits 2 on invalid arguments, missing paths, or malformed explicit --config YAML", async () => {
    const unknownFlag = await invokeCli(["--bogus"]);
    expect(unknownFlag.code).toBe(2);
    expect(unknownFlag.stderr).toContain("Unknown option");

    const badFormat = await invokeCli(["--format", "xml"]);
    expect(badFormat.code).toBe(2);

    const missingPath = await invokeCli(["does/not/exist.rb"]);
    expect(missingPath.code).toBe(2);

    const dir = createTempProject({
      "broken.yml": "AllCops:\n  TargetRubyVersion: [unclosed\n",
      "scalar.yml": "- not_a_mapping\n",
      "a.rb": "# frozen_string_literal: true\nx = 1\n",
    });
    const badCfg = await invokeCli(["--config", "broken.yml", "."], {
      cwd: dir,
    });
    expect(badCfg.code).toBe(2);
    expect(badCfg.stderr).toContain("Failed to parse");

    // Repeated call on the same malformed config must still exit 2 (M4)
    const badCfgRepeat = await invokeCli(["--config", "broken.yml", "."], {
      cwd: dir,
    });
    expect(badCfgRepeat.code).toBe(2);

    // Non-mapping YAML config must exit 2 (M4)
    const scalarCfg = await invokeCli(["--config", "scalar.yml", "."], {
      cwd: dir,
    });
    expect(scalarCfg.code).toBe(2);

    // Malformed auto-discovered .prismcop.yml must exit 2 (M4)
    const autoBadDir = createTempProject({
      ".prismcop.yml": "AllCops:\n  TargetRubyVersion: [unclosed\n",
      "a.rb": "# frozen_string_literal: true\nx = 1\n",
    });
    const autoBad = await invokeCli(["."], { cwd: autoBadDir });
    expect(autoBad.code).toBe(2);
  });

  it("discovers per-subproject .ruby-version/.prismcop.yml from target files when run from a parent cwd (C1)", async () => {
    const outer = createTempProject({
      "subapp/.ruby-version": "2.1.5\n",
      "subapp/u.rb": "user&.name\n",
    });

    const res = await invokeCli(["-f", "json", "subapp"], { cwd: outer });
    expect(res.code).toBe(1);
    const parsed = JSON.parse(res.stdout) as {
      metadata: { target_ruby_version: number };
      files: Array<{ offenses: Array<{ cop_name: string }> }>;
    };
    expect(parsed.metadata.target_ruby_version).toBe(2.1);
    // Must flag Ruby 2.1 &. error and NOT Ruby 2.3+ FrozenStringLiteralComment
    expect(parsed.files[0]?.offenses.map((o) => o.cop_name)).toEqual([
      "SyntaxCompat/SafeNavigation",
    ]);
  });

  it("converges nested safe fixes across multiple passes in -a and records corrected: true in JSON (M3, m3)", async () => {
    const dir = createTempProject({
      "app/models/nested.rb": "def f\n  return xs.select(&:ok?).first\nend\n",
    });

    const res = await invokeCli(["-a", "-f", "json", "."], { cwd: dir });
    expect(res.code).toBe(0);

    const updated = readFileSync(
      path.join(dir, "app/models/nested.rb"),
      "utf8"
    );
    expect(updated).toBe(
      "# frozen_string_literal: true\n\ndef f\n  xs.detect(&:ok?)\nend\n"
    );

    const parsed = JSON.parse(res.stdout) as {
      metadata: { prismcop_version: string; target_ruby_version: number };
      files: Array<{
        offenses: Array<{ cop_name: string; corrected: boolean }>;
      }>;
      summary: { offense_count: number; corrected_count: number };
    };
    expect(parsed.metadata.target_ruby_version).toBe(3.3);
    expect(parsed.summary.offense_count).toBe(0);
    expect(parsed.summary.corrected_count).toBe(3);
    expect(parsed.files[0]?.offenses.every((o) => o.corrected === true)).toBe(
      true
    );
    expect(
      parsed.files[0]?.offenses.map((o) => o.cop_name).sort()
    ).toEqual([
      "Performance/Detect",
      "Style/FrozenStringLiteralComment",
      "Style/RedundantReturn",
    ]);
  });

  it("preserves leading tabs in text formatter caret alignment (m2)", async () => {
    const dir = createTempProject({
      "tabbed.rb":
        "# frozen_string_literal: true\n\t\tusers.select(&:ok?).first\n",
    });

    const res = await invokeCli(["tabbed.rb"], { cwd: dir });
    expect(res.code).toBe(1);
    expect(res.stdout).toContain(
      "\t\tusers.select(&:ok?).first\n\t\t      ^^^^^^^^^^^^^^^^^^^"
    );
  });
});
