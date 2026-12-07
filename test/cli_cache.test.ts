import * as esbuild from "esbuild";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  computeFileCacheHash,
  DEFAULT_CACHE_FILENAME,
  PrismCopCache,
  serializeEffectiveConfig,
} from "../cli/src/cache.js";
import {
  CLI_VERSION,
  type CliExecutionStats,
  parseCliArgs,
  runCli,
} from "../cli/src/index.js";
import { defaultWorkerCount, PARALLEL_FILE_THRESHOLD } from "../cli/src/worker.js";
import {
  loadWorkspaceConfig,
  resetConfigWarningsForTests,
} from "../server/src/config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const tempDirs: string[] = [];
let tempWorkerDir: string;
let builtWorkerPath: string;

function createTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "prismcop-cache-test-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

beforeAll(async () => {
  // Build an isolated copy of cli/src/worker.ts + prism.wasm so real node:worker_threads
  // always execute against the latest TypeScript source even before `npm run build`.
  tempWorkerDir = mkdtempSync(path.join(os.tmpdir(), "prismcop-worker-bundle-"));
  builtWorkerPath = path.join(tempWorkerDir, "cli-worker.js");
  await esbuild.build({
    entryPoints: [path.resolve(repoRoot, "cli/src/worker.ts")],
    outfile: builtWorkerPath,
    bundle: true,
    platform: "node",
    target: "node20",
    format: "cjs",
    keepNames: true,
    banner: {
      js: [
        '(() => { const orig = process.emitWarning; process.emitWarning = function (warning, ...args) { const msg = typeof warning === "string" ? warning : warning && typeof warning.message === "string" ? warning.message : ""; const type = typeof args[0] === "string" ? args[0] : args[0] && typeof args[0] === "object" ? args[0].type : warning && warning.name; if (type === "ExperimentalWarning" && msg.includes("WASI")) return; return orig.call(this, warning, ...args); }; })();',
        'const __import_meta_url = require("node:url").pathToFileURL(__filename).href;',
      ].join("\n"),
    },
    define: {
      "import.meta.url": "__import_meta_url",
    },
  });
  copyFileSync(
    path.resolve(repoRoot, "node_modules/@ruby/prism/src/prism.wasm"),
    path.join(tempWorkerDir, "prism.wasm")
  );
});

afterAll(() => {
  if (tempWorkerDir) {
    rmSync(tempWorkerDir, { recursive: true, force: true });
  }
});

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
    stdinText?: string;
    workerScriptPath?: string | null;
  } = {}
): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  stats?: CliExecutionStats;
}> {
  let stdout = "";
  let stderr = "";
  let stats: CliExecutionStats | undefined;
  const code = await runCli(argv, {
    cwd: options.cwd,
    env: {},
    isTTY: false,
    stdinText: options.stdinText,
    workerScriptPath:
      options.workerScriptPath !== undefined
        ? options.workerScriptPath
        : builtWorkerPath,
    onStats: (s) => {
      stats = s;
    },
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
  });
  return { code, stdout, stderr, stats };
}

describe("CLI cache & parallelism argument parsing", () => {
  it("parses --cache, --no-cache, --cache-file, and --parallel flags", () => {
    const defaults = parseCliArgs(["."]);
    expect(defaults.ok).toBe(true);
    if (defaults.ok) {
      expect(defaults.args.cache).toBe(true);
      expect(defaults.args.cacheFile).toBeUndefined();
      expect(defaults.args.parallel).toBeUndefined();
    }

    const custom = parseCliArgs([
      "--no-cache",
      "--cache-file",
      ".tmp/custom.cache",
      "--parallel",
      "4",
      ".",
    ]);
    expect(custom.ok).toBe(true);
    if (custom.ok) {
      expect(custom.args.cache).toBe(false);
      expect(custom.args.cacheFile).toBe(".tmp/custom.cache");
      expect(custom.args.parallel).toBe(4);
    }

    const inlineEq = parseCliArgs([
      "--no-cache",
      "--cache",
      "--cache-file=/tmp/c",
      "--parallel=1",
    ]);
    expect(inlineEq.ok).toBe(true);
    if (inlineEq.ok) {
      expect(inlineEq.args.cache).toBe(true);
      expect(inlineEq.args.cacheFile).toBe("/tmp/c");
      expect(inlineEq.args.parallel).toBe(1);
    }
  });

  it("rejects invalid --parallel and missing --cache-file values with exit code 2", async () => {
    for (const bad of ["0", "-1", "abc", "1.5"]) {
      const res = await invokeCli(["--parallel", bad, "."]);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("Invalid --parallel");
    }

    const missingCacheFile = await invokeCli(["--cache-file"]);
    expect(missingCacheFile.code).toBe(2);
    expect(missingCacheFile.stderr).toContain("Missing path for --cache-file");
  });
});

describe("SHA-256 content-hash cache (cli/src/cache.ts)", () => {
  it("serializes WorkspaceConfig Set/Map fields deterministically so rule changes change the hash", () => {
    const dir = createTempProject({
      ".prismcop.yml": "AllCops:\n  TargetRubyVersion: 3.3\n",
    });
    const cfg1 = loadWorkspaceConfig(dir, null);
    const s1 = serializeEffectiveConfig(cfg1, [], []);
    const h1 = computeFileCacheHash({
      prismcopVersion: "0.3.0",
      serializedConfig: s1,
      relativePath: "app/models/user.rb",
      content: "x = 1\n",
    });

    // Mutate disabledRules Set -> hash must change
    cfg1.disabledRules.add("Performance/Detect");
    const s2 = serializeEffectiveConfig(cfg1, [], []);
    const h2 = computeFileCacheHash({
      prismcopVersion: "0.3.0",
      serializedConfig: s2,
      relativePath: "app/models/user.rb",
      content: "x = 1\n",
    });
    expect(h2).not.toBe(h1);

    // Different PrismCop version -> hash must change
    const h3 = computeFileCacheHash({
      prismcopVersion: "0.3.1",
      serializedConfig: s2,
      relativePath: "app/models/user.rb",
      content: "x = 1\n",
    });
    expect(h3).not.toBe(h2);
  });

  it("caches offenses on cold run, hits cache on warm run, and invalidates only modified files", async () => {
    const dir = createTempProject({
      "app/models/a.rb":
        "# frozen_string_literal: true\n\nusers.select(&:active?).first\n",
      "app/models/b.rb":
        "# frozen_string_literal: true\n\nitems.select(&:ok?).count\n",
    });

    const cachePath = path.join(dir, DEFAULT_CACHE_FILENAME);
    expect(existsSync(cachePath)).toBe(false);

    // 1. Cold run populates `.prismcop_cache`
    const cold = await invokeCli(["-f", "json", "."], { cwd: dir });
    expect(cold.code).toBe(1);
    expect(cold.stats).toEqual({
      cacheHits: 0,
      cacheMisses: 2,
      workersUsed: 1,
    });
    expect(existsSync(cachePath)).toBe(true);

    // 2. Warm run gets 100% cache hits with identical output
    const warm = await invokeCli(["-f", "json", "."], { cwd: dir });
    expect(warm.code).toBe(1);
    expect(warm.stats).toEqual({
      cacheHits: 2,
      cacheMisses: 0,
      workersUsed: 0,
    });
    expect(warm.stdout).toBe(cold.stdout);

    // 3. Modify only `a.rb` -> 1 hit (`b.rb`) and 1 miss (`a.rb`)
    writeFileSync(
      path.join(dir, "app/models/a.rb"),
      "# frozen_string_literal: true\n\nusers.detect(&:active?)\n",
      "utf8"
    );
    const partial = await invokeCli(["-f", "json", "."], { cwd: dir });
    expect(partial.code).toBe(1);
    expect(partial.stats).toEqual({
      cacheHits: 1,
      cacheMisses: 1,
      workersUsed: 1,
    });
    const parsedPartial = JSON.parse(partial.stdout) as {
      summary: { offense_count: number };
    };
    expect(parsedPartial.summary.offense_count).toBe(1);
  });

  it("invalidates cache when .prismcop.yml or --only filters change", async () => {
    const dir = createTempProject({
      ".prismcop.yml": "AllCops:\n  TargetRubyVersion: 3.3\n",
      "app/models/user.rb":
        "# frozen_string_literal: true\n\nusers.select(&:active?).first\n",
    });

    const first = await invokeCli(["-f", "json", "."], { cwd: dir });
    expect(first.code).toBe(1);
    expect(first.stats?.cacheHits).toBe(0);

    // Changing --only filter must miss cache
    const onlyCount = await invokeCli(
      ["-f", "json", "--only", "Performance/Count", "."],
      { cwd: dir }
    );
    expect(onlyCount.code).toBe(0);
    expect(onlyCount.stats?.cacheHits).toBe(0);

    // Disabling Performance/Detect in .prismcop.yml must miss cache
    writeFileSync(
      path.join(dir, ".prismcop.yml"),
      "AllCops:\n  TargetRubyVersion: 3.3\nPerformance/Detect:\n  Enabled: false\n",
      "utf8"
    );
    const disabled = await invokeCli(["-f", "json", "."], { cwd: dir });
    expect(disabled.code).toBe(0);
    expect(disabled.stats?.cacheHits).toBe(0);
  });

  it("supports --no-cache, custom --cache-file, corrupt cache recovery, and bypasses cache for -a and --stdin", async () => {
    const dir = createTempProject({
      "app/models/user.rb":
        "# frozen_string_literal: true\n\nusers.select(&:active?).first\n",
    });

    // --no-cache does not create `.prismcop_cache`
    const noCache = await invokeCli(["--no-cache", "."], { cwd: dir });
    expect(noCache.code).toBe(1);
    expect(existsSync(path.join(dir, DEFAULT_CACHE_FILENAME))).toBe(false);

    // Custom --cache-file
    const customCache = ".cache/my_prismcop.json";
    const customRun = await invokeCli(["--cache-file", customCache, "."], {
      cwd: dir,
    });
    expect(customRun.code).toBe(1);
    expect(existsSync(path.join(dir, customCache))).toBe(true);

    // Corrupt cache file recovers gracefully without failing CLI
    writeFileSync(path.join(dir, customCache), "{not valid json", "utf8");
    const recovered = await invokeCli(["--cache-file", customCache, "."], {
      cwd: dir,
    });
    expect(recovered.code).toBe(1);
    expect(recovered.stats?.cacheHits).toBe(0);
    expect(recovered.stats?.cacheMisses).toBe(1);

    // Mismatched PrismCop version in cache file is discarded cleanly
    const versionMismatch = new PrismCopCache(
      path.join(dir, customCache),
      "999.0.0-future"
    );
    await versionMismatch.load();
    expect(versionMismatch.size).toBe(0);

    // --stdin bypasses cache
    const stdinRun = await invokeCli(["--stdin", "app/models/user.rb"], {
      cwd: dir,
      stdinText: "# frozen_string_literal: true\n\nx = 1\n",
    });
    expect(stdinRun.code).toBe(0);
    expect(stdinRun.stats?.cacheHits).toBe(0);
    expect(existsSync(path.join(dir, DEFAULT_CACHE_FILENAME))).toBe(false);

    // --auto-correct (-a) bypasses cache
    const autoCorrect = await invokeCli(["-a", "."], { cwd: dir });
    expect(autoCorrect.code).toBe(0);
    expect(autoCorrect.stats?.cacheHits).toBe(0);
    expect(existsSync(path.join(dir, DEFAULT_CACHE_FILENAME))).toBe(false);
  });

  it("prunes oldest entries when cache exceeds MAX_CACHE_ENTRIES (m4)", async () => {
    const dir = createTempProject({});
    const cachePath = path.join(dir, ".prismcop_cache");
    const bounded = new PrismCopCache(cachePath, CLI_VERSION, 3);
    bounded.set("file1.rb", "h1", []);
    bounded.set("file2.rb", "h2", []);
    bounded.set("file3.rb", "h3", []);
    bounded.set("file4.rb", "h4", []);
    bounded.set("file5.rb", "h5", []);

    expect(bounded.size).toBe(3);
    expect(bounded.get("file1.rb", "h1")).toBeNull();
    expect(bounded.get("file2.rb", "h2")).toBeNull();
    expect(bounded.get("file3.rb", "h3")).toEqual([]);
    expect(bounded.get("file4.rb", "h4")).toEqual([]);
    expect(bounded.get("file5.rb", "h5")).toEqual([]);

    await bounded.save();
    const reloaded = new PrismCopCache(cachePath, CLI_VERSION, 3);
    await reloaded.load();
    expect(reloaded.size).toBe(3);
    expect(reloaded.get("file5.rb", "h5")).toEqual([]);
  });
});

describe("Multi-core worker_threads pool (cli/src/worker.ts)", () => {
  it("produces identical deterministic JSON output across --parallel 2 worker threads vs --parallel 1", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 8; i++) {
      files[`app/models/model_${String(i).padStart(2, "0")}.rb`] = [
        "# frozen_string_literal: true",
        "",
        `class Model${i} < ApplicationRecord`,
        "  def check",
        i % 2 === 0
          ? "    users.select(&:active?).first"
          : "    User.where(active: true).exists?",
        "  end",
        "end",
        "",
      ].join("\n");
    }
    const dir = createTempProject(files);

    const single = await invokeCli(
      ["--no-cache", "--parallel", "1", "-f", "json", "."],
      { cwd: dir }
    );
    expect(single.code).toBe(1);
    expect(single.stats?.workersUsed).toBe(1);

    const multi = await invokeCli(
      ["--no-cache", "--parallel", "2", "-f", "json", "."],
      { cwd: dir }
    );
    expect(multi.code).toBe(1);
    expect(multi.stats?.workersUsed).toBe(2);
    expect(multi.stdout).toBe(single.stdout);
  });

  it("auto-enables worker pool at >= 32 uncached files and serves warm runs from cache", async () => {
    const totalFiles = PARALLEL_FILE_THRESHOLD + 4; // 36 files
    const files: Record<string, string> = {};
    for (let i = 0; i < totalFiles; i++) {
      files[`app/models/record_${String(i).padStart(2, "0")}.rb`] = [
        "# frozen_string_literal: true",
        "",
        `class Record${i} < ApplicationRecord`,
        "  def active_items",
        "    items.select(&:ok?).count",
        "  end",
        "end",
        "",
      ].join("\n");
    }
    const dir = createTempProject(files);

    // Cold run auto-activates multi-core worker pool
    const cold = await invokeCli(["-f", "json", "."], { cwd: dir });
    expect(cold.code).toBe(1);
    expect(cold.stats?.cacheHits).toBe(0);
    expect(cold.stats?.cacheMisses).toBe(totalFiles);
    expect(cold.stats?.workersUsed).toBe(defaultWorkerCount());

    const parsed = JSON.parse(cold.stdout) as {
      metadata: { prismcop_version: string };
      summary: { inspected_file_count: number; offense_count: number };
    };
    expect(parsed.metadata.prismcop_version).toBe(CLI_VERSION);
    expect(parsed.summary.inspected_file_count).toBe(totalFiles);
    expect(parsed.summary.offense_count).toBe(totalFiles);

    // Warm run serves all 36 files from `.prismcop_cache` with 0 workers spawned
    const warm = await invokeCli(["-f", "json", "."], { cwd: dir });
    expect(warm.code).toBe(1);
    expect(warm.stats).toEqual({
      cacheHits: totalFiles,
      cacheMisses: 0,
      workersUsed: 0,
    });
    expect(warm.stdout).toBe(cold.stdout);

    // --parallel 1 disables worker threads even with >= 32 uncached files
    const forcedSingle = await invokeCli(
      ["--no-cache", "--parallel", "1", "-f", "json", "."],
      { cwd: dir }
    );
    expect(forcedSingle.code).toBe(1);
    expect(forcedSingle.stats?.workersUsed).toBe(1);
    expect(forcedSingle.stdout).toBe(cold.stdout);
  });
});
