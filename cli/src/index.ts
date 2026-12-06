import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import pkg from "../../package.json";
import {
  canonicalizePath,
  computeRelativePath,
  findConfigFile,
  findProjectRoot,
  isFileExcluded,
  loadWorkspaceConfig,
  normalizePathKey,
  parseRubyVersion,
} from "../../server/src/config.js";
import { LintEngine } from "../../server/src/engine.js";
import {
  applyFixes,
  selectNonOverlappingFixes,
} from "../../server/src/fixer.js";
import type { SourceMapper } from "../../server/src/parser.js";
import { ALL_RULES } from "../../server/src/rules/index.js";
import type {
  LintOffense,
  LintRule,
  WorkspaceConfig,
} from "../../server/src/types.js";
import { formatGitHub } from "./formatters/github.js";
import { formatJson } from "./formatters/json.js";
import { formatText } from "./formatters/text.js";
import {
  type CliFileReport,
  type CliFormat,
  type CliOffense,
  type CliRunReport,
  type CliSeverity,
  diagnosticSeverityToCli,
  severityRank,
} from "./types.js";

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
  only: string[];
  except: string[];
  configPath?: string;
  targetRubyVersion?: number;
  failLevel: CliSeverity;
  noColor: boolean;
  stdinFilename?: string;
  showVersion: boolean;
  showHelp: boolean;
}

export interface CliIo {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  stdinText?: string;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

const HELP_TEXT = `Usage: prismcop [options] [paths...]

Zero-dependency Ruby & Ruby on Rails linter powered by @ruby/prism WASM.

Options:
  -f, --format <fmt>              Output format: text | json | github (default: text; github in GitHub Actions)
  -a, --auto-correct              Apply safe auto-fixes in-place
      --only <cop1,cop2>          Run only specified cops or departments
      --except <cop1,cop2>        Exclude specified cops or departments
  -c, --config <path>             Explicit path to .prismcop.yml or .rubocop.yml
      --target-ruby-version <v>   Override target Ruby version (e.g. 2.1, 3.2, 3.4)
      --fail-level <level>        Minimum severity to exit 1: convention | warning | error (default: convention)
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
    only: [],
    except: [],
    failLevel: "convention",
    noColor: false,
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
      case "--no-color":
        args.noColor = true;
        break;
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

function matchesCopFilter(code: string, list: readonly string[]): boolean {
  const department = code.includes("/") ? code.slice(0, code.indexOf("/")) : code;
  return list.includes(code) || list.includes(department);
}

function selectRules(
  only: readonly string[],
  except: readonly string[]
): readonly LintRule[] {
  return ALL_RULES.filter((rule) => {
    if (only.length > 0 && !matchesCopFilter(rule.code, only)) {
      return false;
    }
    if (except.length > 0 && matchesCopFilter(rule.code, except)) {
      return false;
    }
    return true;
  });
}

function extractSourceLine(mapper: SourceMapper, zeroBasedLine: number): string {
  const buf = mapper.buffer;
  const lineStart = mapper.lineStartByte(zeroBasedLine);
  let lineEnd = lineStart;
  while (lineEnd < buf.length && buf[lineEnd] !== 0x0a) {
    lineEnd++;
  }
  const contentEnd =
    lineEnd > lineStart && buf[lineEnd - 1] === 0x0d ? lineEnd - 1 : lineEnd;
  return buf.subarray(lineStart, contentEnd).toString("utf8");
}

function toCliOffense(
  offense: LintOffense,
  mapper: SourceMapper,
  corrected = false
): CliOffense {
  const range = mapper.byteRangeToLspRange(offense.startOffset, offense.length);
  return {
    severity: diagnosticSeverityToCli(offense.severity),
    message: offense.message,
    cop_name: offense.code,
    corrected,
    correctable: offense.fix?.safe === true,
    location: {
      start_line: range.start.line + 1,
      start_column: range.start.character + 1,
      last_line: range.end.line + 1,
      last_column: range.end.character + 1,
    },
    sourceLine: extractSourceLine(mapper, range.start.line),
  };
}

async function readStdinAll(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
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
      strictConfig: true,
      onWarning: (msg) => {
        if (!configParseError) {
          configParseError = msg;
        }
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
    const fileDir = path.dirname(canonicalizePath(absFilePath));
    const stopDir = fileDir.startsWith(defaultStopBoundary)
      ? defaultStopBoundary
      : undefined;
    const projectRoot = findProjectRoot(fileDir, stopDir);
    return loadConfigAtRoot(projectRoot);
  };

  const activeRules = selectRules(opts.only, opts.except);
  const engine = new LintEngine(activeRules);
  const filterSyntax =
    opts.only.length > 0 && !matchesCopFilter("Lint/Syntax", opts.only);

  const fileReports: CliFileReport[] = [];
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
    const stdinSource =
      io.stdinText !== undefined ? io.stdinText : await readStdinAll();
    const absVirtual = path.resolve(cwd, opts.stdinFilename);
    const resolved = resolveConfigForFile(absVirtual);
    if (configParseError) {
      stderr(`${configParseError}\n`);
      return 2;
    }
    await lintContent(opts.stdinFilename, absVirtual, stdinSource, false, resolved);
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
      await lintContent(displayPath, absFile, source, true, fileResolved);
    }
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
