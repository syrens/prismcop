import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import pkg from "../../package.json";
import {
  buildRubyTolerantYamlSchema,
  canonicalizePath,
  computeRelativePath,
  findConfigFile,
  findProjectRoot,
  isFileExcluded,
  isPathInside,
  loadWorkspaceConfig,
  normalizePathKey,
  normalizePosixPath,
  parseRubyVersion,
} from "../../server/src/config.js";
import { LintEngine } from "../../server/src/engine.js";
import {
  applyFixes,
  selectNonOverlappingFixes,
} from "../../server/src/fixer.js";
import type { WorkspaceConfig } from "../../server/src/types.js";
import {
  computeFileCacheHash,
  DEFAULT_CACHE_FILENAME,
  PrismCopCache,
  serializeEffectiveConfig,
} from "./cache.js";
import { formatGitHub } from "./formatters/github.js";
import { formatJson } from "./formatters/json.js";
import { formatText } from "./formatters/text.js";
import {
  type CliFileReport,
  type CliFormat,
  type CliOffense,
  type CliRunReport,
  type CliSeverity,
  severityRank,
} from "./types.js";
import {
  defaultWorkerCount,
  matchesCopFilter,
  PARALLEL_FILE_THRESHOLD,
  runWorkerPool,
  selectRules,
  toCliOffense,
  type WorkerLintTask,
} from "./worker.js";

export const CLI_VERSION: string = pkg.version;

const MAX_AUTOCORRECT_PASSES = 10;
const RUBY_EXTENSIONS = new Set([".rb", ".rake", ".ru", ".gemspec"]);
const RUBY_BASENAMES = new Set(["Gemfile", "Rakefile"]);
const PRUNE_DIRS = new Set([
  ".git",
  "node_modules",
  "vendor",
  "tmp",
  "log",
  "bin",
]);

export interface ParsedCliArgs {
  paths: string[];
  format?: CliFormat;
  autoCorrect: boolean;
  autoGenConfig: boolean;
  only: string[];
  except: string[];
  configPath?: string;
  targetRubyVersion?: number;
  targetRailsVersion?: number;
  failLevel: CliSeverity;
  noColor: boolean;
  cache: boolean;
  cacheFile?: string;
  parallel?: number;
  stdinFilename?: string;
  showVersion: boolean;
  showHelp: boolean;
}

export interface CliExecutionStats {
  cacheHits: number;
  cacheMisses: number;
  workersUsed: number;
}

export interface CliIo {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  stdinText?: string;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  workerScriptPath?: string | null;
  onStats?: (stats: CliExecutionStats) => void;
}

const HELP_TEXT = `Usage: prismcop [options] [paths...]

Zero-dependency Ruby & Ruby on Rails linter powered by @ruby/prism WASM.

Options:
  -f, --format <fmt>              Output format: text | json | github (default: text; github in GitHub Actions)
  -a, --auto-correct              Apply safe auto-fixes in-place
      --auto-gen-config           Generate .prismcop_todo.yml baselining existing offenses and wire .prismcop.yml
      --only <cop1,cop2>          Run only specified cops or departments
      --except <cop1,cop2>        Exclude specified cops or departments
  -c, --config <path>             Explicit path to .prismcop.yml or .rubocop.yml
      --target-ruby-version <v>   Override target Ruby version (e.g. 2.1, 3.2, 3.4)
      --target-rails-version <v>  Override target Rails version (e.g. 3.2, 5.2, 7.1, 8.0)
      --fail-level <level>        Minimum severity to exit 1: convention | warning | error (default: convention)
      --cache / --no-cache        Enable or disable SHA-256 content-hash cache (default: enabled)
      --cache-file <path>         Custom cache file path (default: .prismcop_cache)
      --parallel <n>              Number of worker threads (default: auto when >= 32 uncached files; 1 to disable)
      --no-color                  Disable ANSI color output
      --stdin <filename>          Read Ruby source from stdin using virtual filename
  -v, --version                   Print PrismCop version
  -h, --help                      Show this help message
`;

function splitCommaList(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function parseCliArgs(
  argv: readonly string[]
): { ok: true; args: ParsedCliArgs } | { ok: false; error: string } {
  const args: ParsedCliArgs = {
    paths: [],
    autoCorrect: false,
    autoGenConfig: false,
    only: [],
    except: [],
    failLevel: "convention",
    noColor: false,
    cache: true,
    showVersion: false,
    showHelp: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    if (raw === "--") {
      args.paths.push(...argv.slice(i + 1));
      break;
    }

    if (!raw.startsWith("-") || raw === "-") {
      args.paths.push(raw);
      continue;
    }

    const eqIdx = raw.indexOf("=");
    const flag = eqIdx >= 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx >= 0 ? raw.slice(eqIdx + 1) : undefined;

    const readValue = (): string | null => {
      if (inlineVal !== undefined) return inlineVal;
      if (i + 1 >= argv.length) return null;
      i++;
      return argv[i]!;
    };

    switch (flag) {
      case "-h":
      case "--help":
        args.showHelp = true;
        break;
      case "-v":
      case "--version":
        args.showVersion = true;
        break;
      case "-a":
      case "--auto-correct":
        args.autoCorrect = true;
        break;
      case "--auto-gen-config":
        args.autoGenConfig = true;
        break;
      case "--no-color":
        args.noColor = true;
        break;
      case "--cache":
        args.cache = true;
        break;
      case "--no-cache":
        args.cache = false;
        break;
      case "--cache-file": {
        const val = readValue();
        if (!val) {
          return { ok: false, error: "Missing path for --cache-file." };
        }
        args.cacheFile = val;
        break;
      }
      case "--parallel": {
        const val = readValue();
        if (!val || !/^[1-9]\d*$/.test(val)) {
          return {
            ok: false,
            error: `Invalid --parallel value '${val ?? ""}'. Expected a positive integer.`,
          };
        }
        args.parallel = Number.parseInt(val, 10);
        break;
      }
      case "-f":
      case "--format": {
        const val = readValue();
        if (val !== "text" && val !== "json" && val !== "github") {
          return {
            ok: false,
            error: `Invalid --format value '${val ?? ""}'. Expected text, json, or github.`,
          };
        }
        args.format = val;
        break;
      }
      case "--only": {
        const val = readValue();
        if (!val) return { ok: false, error: "Missing value for --only." };
        args.only.push(...splitCommaList(val));
        break;
      }
      case "--except": {
        const val = readValue();
        if (!val) return { ok: false, error: "Missing value for --except." };
        args.except.push(...splitCommaList(val));
        break;
      }
      case "-c":
      case "--config": {
        const val = readValue();
        if (!val) return { ok: false, error: "Missing value for --config." };
        args.configPath = val;
        break;
      }
      case "--target-ruby-version": {
        const val = readValue();
        const parsed = parseRubyVersion(val);
        if (parsed === null) {
          return {
            ok: false,
            error: `Invalid --target-ruby-version value '${val ?? ""}'.`,
          };
        }
        args.targetRubyVersion = parsed;
        break;
      }
      case "--target-rails-version": {
        const val = readValue();
        const parsed = parseRubyVersion(val);
        if (parsed === null) {
          return {
            ok: false,
            error: `Invalid --target-rails-version value '${val ?? ""}'.`,
          };
        }
        args.targetRailsVersion = parsed;
        break;
      }
      case "--fail-level": {
        const val = readValue();
        if (val !== "convention" && val !== "warning" && val !== "error") {
          return {
            ok: false,
            error: `Invalid --fail-level value '${val ?? ""}'. Expected convention, warning, or error.`,
          };
        }
        args.failLevel = val;
        break;
      }
      case "--stdin": {
        const val = readValue();
        if (!val) return { ok: false, error: "Missing filename for --stdin." };
        args.stdinFilename = val;
        break;
      }
      default:
        return { ok: false, error: `Unknown option '${flag}'.` };
    }
  }

  return { ok: true, args };
}

function isRubyTargetFile(filePath: string): boolean {
  const base = path.basename(filePath);
  if (RUBY_BASENAMES.has(base)) return true;
  return RUBY_EXTENSIONS.has(path.extname(base).toLowerCase());
}

function collectRubyFiles(targetPath: string, results: string[]): void {
  const stats = statSync(targetPath);
  if (stats.isFile()) {
    results.push(canonicalizePath(targetPath));
    return;
  }
  if (!stats.isDirectory()) return;

  const entries = readdirSync(targetPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (PRUNE_DIRS.has(entry.name)) continue;
      collectRubyFiles(path.join(targetPath, entry.name), results);
    } else if (entry.isFile() && isRubyTargetFile(entry.name)) {
      results.push(canonicalizePath(path.join(targetPath, entry.name)));
    }
  }
}

async function readStdinAll(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function formatYamlPath(filePath: string): string {
  const escaped = normalizePosixPath(filePath).replace(/'/g, "''");
  return `'${escaped}'`;
}

function buildTodoYaml(
  offensesByCop: Map<string, Set<string>>,
  totalOffenses: number,
  totalFiles: number
): string {
  const date = new Date().toISOString().slice(0, 10);
  const lines: string[] = [
    "# This configuration was automatically generated by",
    `# PrismCop v${CLI_VERSION} (--auto-gen-config) on ${date}.`,
    "#",
    `# Offense count: ${totalOffenses} across ${totalFiles} file${totalFiles === 1 ? "" : "s"}.`,
    "# Fix offenses incrementally and remove entries as you go.",
  ];

  const sortedCops = [...offensesByCop.keys()].sort((a, b) =>
    a.localeCompare(b)
  );
  for (const cop of sortedCops) {
    const files = [...offensesByCop.get(cop)!].sort((a, b) =>
      a.localeCompare(b)
    );
    if (files.length === 0) continue;
    lines.push("");
    lines.push(`${cop}:`);
    lines.push("  Exclude:");
    for (const file of files) {
      lines.push(`    - ${formatYamlPath(file)}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

function referencesTodoFile(rawYaml: string): boolean {
  try {
    const schema = buildRubyTolerantYamlSchema(rawYaml);
    const parsed = yaml.load(rawYaml, { schema });
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const inherit = (parsed as Record<string, unknown>)["inherit_from"];
      const list =
        typeof inherit === "string"
          ? [inherit]
          : Array.isArray(inherit)
            ? inherit.filter((x): x is string => typeof x === "string")
            : [];
      return list.some((entry) =>
        /^(?:\.\/)?\.prismcop_todo\.yml$/.test(entry.trim())
      );
    }
  } catch {
    // Fall back to regex check
  }
  return /^\s*(?:inherit_from:\s*(?:["']?(?:\.\/)?\.prismcop_todo\.yml["']?|\[[^\]]*(?:\.\/)?\.prismcop_todo\.yml[^\]]*\])|-\s*["']?(?:\.\/)?\.prismcop_todo\.yml["']?)/m.test(
    rawYaml
  );
}

function wireInheritFromTodo(
  projectRoot: string
): "created" | "updated" | "unchanged" {
  const prismcopPath = path.join(projectRoot, ".prismcop.yml");
  const rubocopPath = path.join(projectRoot, ".rubocop.yml");

  if (!existsSync(prismcopPath)) {
    const content = existsSync(rubocopPath)
      ? "inherit_from:\n  - .rubocop.yml\n  - .prismcop_todo.yml\n"
      : "inherit_from: .prismcop_todo.yml\n";
    writeFileSync(prismcopPath, content, "utf8");
    return "created";
  }

  const raw = readFileSync(prismcopPath, "utf8");
  if (referencesTodoFile(raw)) {
    return "unchanged";
  }

  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  let updated: string;

  const flowRe = /^(inherit_from:[ \t]*\[)([^\]]*)(\])/m;
  const blockSeqRe =
    /^(inherit_from:[ \t]*(?:#[^\r\n]*)?\r?\n)((?:(?:[ \t]*#[^\r\n]*|[ \t]*)\r?\n)*[ \t]+-[^\r\n]*(?:\r?\n(?:(?:[ \t]*#[^\r\n]*|[ \t]*)\r?\n)*[ \t]+-[^\r\n]*)*)/m;
  const emptyInheritRe =
    /^inherit_from:[ \t]*(?:~|null)?([ \t]*#[^\r\n]*)?$/m;
  const scalarInheritRe =
    /^inherit_from:[ \t]*([^\r\n#]+?)([ \t]*#[^\r\n]*)?$/m;
  const leadingDocStartRe =
    /^((?:(?:[ \t]*#[^\r\n]*|[ \t]*)\r?\n)*---[ \t]*(?:#[^\r\n]*)?\r?\n)/;

  // 1. Existing flow array: `inherit_from: [a.yml, b.yml]`
  const flowMatch = raw.match(flowRe);
  if (flowMatch) {
    const inner = flowMatch[2]!.trim();
    const nextInner =
      inner.length > 0 ? `${inner}, .prismcop_todo.yml` : ".prismcop_todo.yml";
    updated = raw.replace(flowRe, `$1${nextInner}$3`);
  } else if (blockSeqRe.test(raw)) {
    // 2. Existing block sequence (including intervening comments/blank lines)
    updated = raw.replace(
      blockSeqRe,
      (_match, header: string, items: string) => {
        const indentMatch = items.match(/^([ \t]+)-/m);
        const indent = indentMatch?.[1] ?? "  ";
        return `${header}${items}${eol}${indent}- .prismcop_todo.yml`;
      }
    );
  } else if (emptyInheritRe.test(raw)) {
    // 3. Existing bare/null `inherit_from:` key -> fill in-place to avoid duplicate key
    updated = raw.replace(
      emptyInheritRe,
      (_match, comment: string | undefined) =>
        `inherit_from: .prismcop_todo.yml${comment ?? ""}`
    );
  } else if (scalarInheritRe.test(raw)) {
    // 4. Existing scalar `inherit_from: other.yml` -> convert to sequence
    updated = raw.replace(
      scalarInheritRe,
      (_match, existing: string, comment: string | undefined) => {
        const cleanExisting = existing.trim();
        const headerComment = comment ?? "";
        return `inherit_from:${headerComment}${eol}  - ${cleanExisting}${eol}  - .prismcop_todo.yml`;
      }
    );
  } else if (raw.trim().length === 0) {
    updated = `inherit_from: .prismcop_todo.yml${eol}`;
  } else if (leadingDocStartRe.test(raw)) {
    // 5. Preserve leading comments and YAML `---` document start marker
    updated = raw.replace(
      leadingDocStartRe,
      `$1inherit_from: .prismcop_todo.yml${eol}${eol}`
    );
  } else {
    updated = `inherit_from: .prismcop_todo.yml${eol}${eol}${raw}`;
  }

  writeFileSync(prismcopPath, updated, "utf8");
  return "updated";
}

interface ResolvedFileConfig {
  configRoot: string;
  config: WorkspaceConfig;
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = {}
): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = io.stderr ?? ((s: string) => process.stderr.write(s));
  const cwd = canonicalizePath(io.cwd ?? process.cwd());
  const env = io.env ?? process.env;
  const isTTY = io.isTTY ?? Boolean(process.stdout.isTTY);

  const parsedArgs = parseCliArgs(argv);
  if (!parsedArgs.ok) {
    stderr(`prismcop: ${parsedArgs.error}\n`);
    return 2;
  }

  const opts = parsedArgs.args;
  if (opts.showHelp) {
    stdout(HELP_TEXT);
    return 0;
  }
  if (opts.showVersion) {
    stdout(`PrismCop v${CLI_VERSION}\n`);
    return 0;
  }

  const format: CliFormat =
    opts.format ?? (env["GITHUB_ACTIONS"] === "true" ? "github" : "text");
  const useColor = !opts.noColor && isTTY;

  let explicitConfigFile: string | undefined;
  if (opts.configPath) {
    explicitConfigFile = path.isAbsolute(opts.configPath)
      ? opts.configPath
      : path.resolve(cwd, opts.configPath);
    if (!existsSync(explicitConfigFile)) {
      stderr(`prismcop: Config file not found: ${opts.configPath}\n`);
      return 2;
    }
  }

  let configParseError: string | null = null;
  const configCache = new Map<string, ResolvedFileConfig>();
  const discoveredCwdConfig = explicitConfigFile
    ? undefined
    : findConfigFile(cwd);
  const defaultStopBoundary = discoveredCwdConfig
    ? path.dirname(discoveredCwdConfig)
    : cwd;

  const loadConfigAtRoot = (
    rootDir: string,
    explicitPath?: string
  ): ResolvedFileConfig => {
    const cacheKey = `${normalizePathKey(rootDir)}::${explicitPath ?? ""}`;
    const cached = configCache.get(cacheKey);
    if (cached) return cached;

    const loaded = loadWorkspaceConfig(rootDir, opts.targetRubyVersion ?? null, {
      configPath: explicitPath,
      fallbackRoot: defaultStopBoundary,
      targetRailsVersion: opts.targetRailsVersion ?? null,
      strictConfig: true,
      ignoreInheritBasenames: opts.autoGenConfig
        ? [".prismcop_todo.yml"]
        : undefined,
      onError: (msg) => {
        if (!configParseError) {
          configParseError = msg;
        }
      },
      onWarning: (msg) => {
        stderr(`${msg}\n`);
      },
    });
    const entry: ResolvedFileConfig = { configRoot: rootDir, config: loaded };
    configCache.set(cacheKey, entry);
    return entry;
  };

  // Validate explicit `--config` or cwd-level config up front (exits 2 on malformed YAML)
  const baseConfigRoot = explicitConfigFile
    ? path.dirname(explicitConfigFile)
    : defaultStopBoundary;
  const baseResolved = loadConfigAtRoot(baseConfigRoot, explicitConfigFile);
  if (configParseError) {
    stderr(`${configParseError}\n`);
    return 2;
  }

  const resolveConfigForFile = (absFilePath: string): ResolvedFileConfig => {
    if (explicitConfigFile) {
      return baseResolved;
    }
    const canonicalFile = canonicalizePath(absFilePath);
    const fileDir = path.dirname(canonicalFile);
    const stopDir = isPathInside(fileDir, defaultStopBoundary)
      ? defaultStopBoundary
      : undefined;
    const projectRoot = findProjectRoot(canonicalFile, stopDir);
    return loadConfigAtRoot(projectRoot);
  };

  const activeRules = selectRules(opts.only, opts.except);
  const forcedRules = opts.only.length > 0 ? new Set(opts.only) : undefined;
  const engine = new LintEngine(activeRules, { forcedRules });
  const filterSyntax =
    opts.only.length > 0 && !matchesCopFilter("Lint/Syntax", opts.only);

  const fileReports: CliFileReport[] = [];
  const fileAbsPaths = new Map<string, string>();
  let totalCorrected = 0;
  let lastTargetRubyVersion = baseResolved.config.targetRubyVersion;

  const lintContent = async (
    displayPath: string,
    absPath: string,
    initialSource: string,
    writeBack: boolean,
    resolved: ResolvedFileConfig
  ): Promise<void> => {
    lastTargetRubyVersion = resolved.config.targetRubyVersion;
    const correctedOffenses: CliOffense[] = [];
    let source = initialSource;
    let res = await engine.lint(
      source,
      absPath,
      resolved.config,
      resolved.configRoot
    );
    let offenses = filterSyntax
      ? res.offenses.filter((o) => o.code !== "Lint/Syntax")
      : res.offenses;

    if (opts.autoCorrect) {
      for (let pass = 0; pass < MAX_AUTOCORRECT_PASSES; pass++) {
        const safeOffenses = offenses.filter(
          (o) => o.fix !== undefined && o.fix.safe === true
        );
        if (safeOffenses.length === 0) break;

        const selectedFixes = selectNonOverlappingFixes(
          safeOffenses.map((o) => o.fix!)
        );
        if (selectedFixes.length === 0) break;

        const selectedSet = new Set(selectedFixes);
        const appliedThisPass = safeOffenses.filter(
          (o) => o.fix && selectedSet.has(o.fix)
        );
        const updated = applyFixes(source, selectedFixes);
        if (updated === source) break;

        for (const fixedOffense of appliedThisPass) {
          correctedOffenses.push(
            toCliOffense(fixedOffense, res.parsed.mapper, true)
          );
        }
        totalCorrected += appliedThisPass.length;
        source = updated;

        res = await engine.lint(
          source,
          absPath,
          resolved.config,
          resolved.configRoot
        );
        offenses = filterSyntax
          ? res.offenses.filter((o) => o.code !== "Lint/Syntax")
          : res.offenses;
      }

      if (writeBack && source !== initialSource) {
        writeFileSync(absPath, source, "utf8");
      }
    }

    const remainingCliOffenses = offenses.map((o) =>
      toCliOffense(o, res.parsed.mapper, false)
    );

    fileReports.push({
      path: displayPath,
      offenses: [...correctedOffenses, ...remainingCliOffenses],
    });
  };

  if (opts.stdinFilename) {
    // Cache and worker pool are bypassed for --stdin
    const stdinSource =
      io.stdinText !== undefined ? io.stdinText : await readStdinAll();
    const absVirtual = path.resolve(cwd, opts.stdinFilename);
    const resolved = resolveConfigForFile(absVirtual);
    if (configParseError) {
      stderr(`${configParseError}\n`);
      return 2;
    }
    await lintContent(opts.stdinFilename, absVirtual, stdinSource, false, resolved);
    io.onStats?.({ cacheHits: 0, cacheMisses: 1, workersUsed: 1 });
  } else {
    const rawTargets = opts.paths.length > 0 ? opts.paths : ["."];
    const discoveredFiles: Array<{ absFile: string; isDirectFile: boolean }> = [];
    const seenFiles = new Set<string>();

    for (const target of rawTargets) {
      const resolvedTarget = path.resolve(cwd, target);
      if (!existsSync(resolvedTarget)) {
        stderr(`prismcop: No such file or directory: ${target}\n`);
        return 2;
      }
      const stats = statSync(resolvedTarget);
      const isDirectFile = stats.isFile();
      const batch: string[] = [];
      try {
        collectRubyFiles(resolvedTarget, batch);
      } catch (err) {
        stderr(
          `prismcop: Unable to read ${target}: ${
            err instanceof Error ? err.message : String(err)
          }\n`
        );
        return 2;
      }

      for (const file of batch) {
        if (seenFiles.has(file)) continue;
        seenFiles.add(file);
        discoveredFiles.push({ absFile: file, isDirectFile });
      }
    }

    discoveredFiles.sort((a, b) => a.absFile.localeCompare(b.absFile));

    const includedFiles: Array<{
      absFile: string;
      displayPath: string;
      source: string;
      resolved: ResolvedFileConfig;
    }> = [];

    for (const { absFile, isDirectFile } of discoveredFiles) {
      const fileResolved = resolveConfigForFile(absFile);
      if (configParseError) {
        stderr(`${configParseError}\n`);
        return 2;
      }
      if (
        !isDirectFile &&
        isFileExcluded(absFile, fileResolved.configRoot, fileResolved.config)
      ) {
        continue;
      }

      let source: string;
      try {
        source = readFileSync(absFile, "utf8");
      } catch (err) {
        stderr(
          `prismcop: Unable to read ${absFile}: ${
            err instanceof Error ? err.message : String(err)
          }\n`
        );
        return 2;
      }

      const displayPath = computeRelativePath(cwd, absFile) || path.basename(absFile);
      fileAbsPaths.set(displayPath, absFile);
      includedFiles.push({
        absFile,
        displayPath,
        source,
        resolved: fileResolved,
      });
    }

    if (opts.autoCorrect) {
      // Cache is automatically bypassed when --auto-correct (-a) is used
      for (const item of includedFiles) {
        await lintContent(
          item.displayPath,
          item.absFile,
          item.source,
          true,
          item.resolved
        );
      }
      io.onStats?.({
        cacheHits: 0,
        cacheMisses: includedFiles.length,
        workersUsed: includedFiles.length > 0 ? 1 : 0,
      });
    } else {
      const useCache = opts.cache && !opts.autoGenConfig;
      let cache: PrismCopCache | null = null;
      if (useCache) {
        const cachePath = opts.cacheFile
          ? path.isAbsolute(opts.cacheFile)
            ? opts.cacheFile
            : path.resolve(cwd, opts.cacheFile)
          : path.resolve(cwd, DEFAULT_CACHE_FILENAME);
        cache = new PrismCopCache(cachePath, CLI_VERSION);
        await cache.load();
      }

      const configs: WorkspaceConfig[] = [];
      const configToIndex = new Map<WorkspaceConfig, number>();
      const serializedConfigByRef = new Map<WorkspaceConfig, string>();

      const getConfigIndex = (cfg: WorkspaceConfig): number => {
        const existing = configToIndex.get(cfg);
        if (existing !== undefined) return existing;
        const idx = configs.length;
        configs.push(cfg);
        configToIndex.set(cfg, idx);
        return idx;
      };

      const getSerializedConfig = (cfg: WorkspaceConfig): string => {
        const existing = serializedConfigByRef.get(cfg);
        if (existing !== undefined) return existing;
        const serialized = serializeEffectiveConfig(cfg, opts.only, opts.except);
        serializedConfigByRef.set(cfg, serialized);
        return serialized;
      };

      const orderedReports: Array<CliFileReport | undefined> = new Array(
        includedFiles.length
      );
      const uncachedTasks: WorkerLintTask[] = [];
      let cacheHits = 0;

      for (let i = 0; i < includedFiles.length; i++) {
        const item = includedFiles[i]!;
        lastTargetRubyVersion = item.resolved.config.targetRubyVersion;

        let cacheKey: string | undefined;
        let cacheHash: string | undefined;

        if (cache) {
          const relToRoot =
            computeRelativePath(item.resolved.configRoot, item.absFile) ||
            path.basename(item.absFile);
          cacheKey = normalizePathKey(item.absFile);
          cacheHash = computeFileCacheHash({
            prismcopVersion: CLI_VERSION,
            serializedConfig: getSerializedConfig(item.resolved.config),
            relativePath: relToRoot,
            content: item.source,
          });
          const cachedOffenses = cache.get(cacheKey, cacheHash);
          if (cachedOffenses !== null) {
            orderedReports[i] = {
              path: item.displayPath,
              offenses: cachedOffenses,
            };
            cacheHits++;
            continue;
          }
        }

        uncachedTasks.push({
          index: i,
          displayPath: item.displayPath,
          absPath: item.absFile,
          source: item.source,
          configIndex: getConfigIndex(item.resolved.config),
          configRoot: item.resolved.configRoot,
          cacheKey,
          cacheHash,
        });
      }

      const desiredWorkers =
        opts.parallel !== undefined
          ? opts.parallel
          : uncachedTasks.length >= PARALLEL_FILE_THRESHOLD
            ? defaultWorkerCount()
            : 1;

      const { results, workersUsed } = await runWorkerPool(
        uncachedTasks,
        configs,
        {
          only: opts.only,
          except: opts.except,
          workerCount: desiredWorkers,
          workerScriptPath: io.workerScriptPath,
        }
      );

      for (const res of results) {
        orderedReports[res.index] = {
          path: res.displayPath,
          offenses: res.offenses,
        };
        if (cache && res.cacheKey && res.cacheHash) {
          cache.set(res.cacheKey, res.cacheHash, res.offenses);
        }
      }

      for (const reportEntry of orderedReports) {
        if (reportEntry) {
          fileReports.push(reportEntry);
        }
      }

      if (cache) {
        await cache.save();
      }

      io.onStats?.({
        cacheHits,
        cacheMisses: uncachedTasks.length,
        workersUsed,
      });
    }
  }

  if (opts.autoGenConfig) {
    let todoProjectRoot = cwd;
    if (opts.paths.length === 1) {
      const candidate = path.resolve(cwd, opts.paths[0]!);
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        const stopDir = isPathInside(candidate, defaultStopBoundary)
          ? defaultStopBoundary
          : undefined;
        todoProjectRoot = findProjectRoot(
          path.join(candidate, "_probe.rb"),
          stopDir
        );
      }
    }

    const offensesByCop = new Map<string, Set<string>>();
    const baselinedFiles = new Set<string>();
    let totalBaselinedOffenses = 0;

    for (const fileReport of fileReports) {
      const absFile =
        fileAbsPaths.get(fileReport.path) ?? path.resolve(cwd, fileReport.path);
      const relPosix =
        computeRelativePath(todoProjectRoot, absFile) ||
        path.posix.basename(normalizePosixPath(absFile));

      for (const offense of fileReport.offenses) {
        if (offense.corrected || offense.cop_name === "Lint/Syntax") continue;
        let files = offensesByCop.get(offense.cop_name);
        if (!files) {
          files = new Set<string>();
          offensesByCop.set(offense.cop_name, files);
        }
        files.add(relPosix);
        baselinedFiles.add(relPosix);
        totalBaselinedOffenses++;
      }
    }

    const todoPath = path.join(todoProjectRoot, ".prismcop_todo.yml");
    writeFileSync(
      todoPath,
      buildTodoYaml(offensesByCop, totalBaselinedOffenses, baselinedFiles.size),
      "utf8"
    );

    const wireStatus = wireInheritFromTodo(todoProjectRoot);
    const todoDisplay = computeRelativePath(cwd, todoPath) || ".prismcop_todo.yml";
    const prismcopDisplay =
      computeRelativePath(cwd, path.join(todoProjectRoot, ".prismcop.yml")) ||
      ".prismcop.yml";

    stdout(
      `Created ${todoDisplay} (${totalBaselinedOffenses} offense${
        totalBaselinedOffenses === 1 ? "" : "s"
      } baselined across ${baselinedFiles.size} file${
        baselinedFiles.size === 1 ? "" : "s"
      }).\n`
    );
    if (wireStatus === "created") {
      stdout(
        `Created ${prismcopDisplay} with inherit_from: .prismcop_todo.yml.\n`
      );
    } else if (wireStatus === "updated") {
      stdout(
        `Updated ${prismcopDisplay} to inherit from .prismcop_todo.yml.\n`
      );
    } else {
      stdout(`${prismcopDisplay} already inherits from .prismcop_todo.yml.\n`);
    }

    return 0;
  }

  const report: CliRunReport = {
    prismcopVersion: CLI_VERSION,
    targetRubyVersion: lastTargetRubyVersion,
    files: fileReports,
    correctedCount: totalCorrected,
  };

  if (format === "json") {
    stdout(formatJson(report));
  } else if (format === "github") {
    stdout(formatGitHub(report));
  } else {
    stdout(formatText(report, useColor));
  }

  const failRank = severityRank(opts.failLevel);
  const hasFailingOffense = report.files.some((file) =>
    file.offenses.some(
      (o) => !o.corrected && severityRank(o.severity) >= failRank
    )
  );

  return hasFailingOffense ? 1 : 0;
}

if (!process.env["VITEST"] && process.env["PRISMCOP_CLI_NO_AUTORUN"] !== "1") {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(
        `prismcop: ${err instanceof Error ? err.message : String(err)}\n`
      );
      process.exitCode = 2;
    });
}
