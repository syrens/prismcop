import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { minimatch } from "minimatch";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { WorkspaceConfig } from "./types.js";

export const DEFAULT_TARGET_RUBY_VERSION = 3.3;

export const DEFAULT_EXCLUDE_PATTERNS: readonly string[] = [
  "vendor/**",
  "node_modules/**",
  "tmp/**",
  "log/**",
  "db/schema.rb",
  "bin/**",
  ".git/**",
];

export const CONFIG_MARKER_FILES: readonly string[] = [
  ".prismcop.yml",
  ".rubocop.yml",
  ".ruby-version",
  ".tool-versions",
  "Gemfile.lock",
  "Gemfile",
];

const NON_COP_TOP_LEVEL_KEYS = new Set([
  "AllCops",
  "require",
  "plugins",
  "inherit_from",
  "inherit_gem",
  "inherit_mode",
]);

const CASE_INSENSITIVE_FS =
  process.platform === "darwin" || process.platform === "win32";

const warnedConfigPaths = new Set<string>();

export interface LoadWorkspaceConfigOptions {
  fallbackRoot?: string;
  configPath?: string | null;
  targetRailsVersion?: string | number | null;
  strictConfig?: boolean;
  onWarning?: (message: string) => void;
}

export function resetConfigWarningsForTests(): void {
  warnedConfigPaths.clear();
}

/**
 * Resolves symlinks using `fs.realpathSync.native` up to the deepest existing
 * ancestor directory so unsaved/in-memory files inside symlinked workspaces
 * still canonicalize cleanly without throwing ENOENT.
 */
export function canonicalizePath(
  inputPath: string,
  realpathFn: (p: string) => string = realpathSync.native
): string {
  const resolved = path.resolve(inputPath);
  const tail: string[] = [];
  let current = resolved;

  while (true) {
    try {
      const real = realpathFn(current);
      if (tail.length === 0) return real;
      return path.join(real, ...tail.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Produces a normalized comparison key for file/folder paths, applying
 * `realpathSync.native` and case-folding on macOS/Windows.
 */
export function normalizePathKey(
  inputPath: string,
  caseInsensitive: boolean = CASE_INSENSITIVE_FS
): string {
  const canonical = canonicalizePath(inputPath);
  return caseInsensitive ? canonical.toLowerCase() : canonical;
}

/**
 * Computes a forward-slash path of `targetPath` relative to `rootDir`, safely
 * handling symlinks and case differences on macOS/Windows.
 */
export function computeRelativePath(
  rootDir: string,
  targetPath: string,
  caseInsensitive: boolean = CASE_INSENSITIVE_FS
): string {
  if (!path.isAbsolute(targetPath)) {
    return targetPath.replace(/\\/g, "/").replace(/^\.\//, "");
  }
  if (!rootDir) {
    return path.basename(targetPath);
  }

  const canonRoot = canonicalizePath(rootDir);
  const canonTarget = canonicalizePath(targetPath);

  if (caseInsensitive) {
    const rootLower = canonRoot.toLowerCase();
    const targetLower = canonTarget.toLowerCase();
    if (targetLower === rootLower) {
      return "";
    }
    const prefix = rootLower.endsWith(path.sep)
      ? rootLower
      : rootLower + path.sep;
    if (targetLower.startsWith(prefix)) {
      return canonTarget
        .slice(prefix.length)
        .split(path.sep)
        .join("/");
    }
  }

  return path
    .relative(canonRoot, canonTarget)
    .split(path.sep)
    .join("/");
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function mapJRubyVersion(major: number, minor: number): number | null {
  if (major === 9) {
    if (minor === 0) return 2.2;
    if (minor === 1) return 2.3;
    if (minor === 2) return 2.5;
    if (minor === 3) return 2.6;
    if (minor >= 4) return 3.1;
  }
  if (major === 10) {
    return 3.4;
  }
  return null;
}

/**
 * Extracts a numeric MAJOR.MINOR MRI-compatible Ruby version from a string or number.
 * Examples:
 *  - 2.6 -> 2.6
 *  - "2.1.5" -> 2.1
 *  - "ruby-2.6.10" -> 2.6
 *  - "ruby 3.2.2p53" -> 3.2
 *  - "~> 3.1.0" -> 3.1
 *  - "jruby-9.4.5.0" -> 3.1 (mapped to MRI target; truffleruby-* / system -> null)
 */
export function parseRubyVersion(
  raw: string | number | null | undefined
): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const str = raw.toString();
    const match = str.match(/^(\d+)(?:\.(\d+))?/);
    if (!match) return null;
    return parseFloat(`${match[1]}.${match[2] ?? "0"}`);
  }

  const trimmed = stripBom(raw).trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  if (lower === "system" || lower === "default") {
    return null;
  }

  const jrubyMatch = lower.match(/^jruby[- ](\d+)\.(\d+)/);
  if (jrubyMatch) {
    return mapJRubyVersion(
      parseInt(jrubyMatch[1]!, 10),
      parseInt(jrubyMatch[2]!, 10)
    );
  }

  if (
    /^(?:truffleruby|rbx|rubinius|mruby|picoruby|macruby|ironruby|maglev)\b/.test(
      lower
    )
  ) {
    return null;
  }

  const match = trimmed.match(/(\d+)\.(\d+)/);
  if (!match) return null;
  const parsed = parseFloat(`${match[1]}.${match[2]}`);
  return Number.isFinite(parsed) ? parsed : null;
}

function safeReadFile(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    return stripBom(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

interface RubyRegexpWrapper {
  readonly __rubyRegexp: string;
  readonly compiled: RegExp | null;
}

function isRubyRegexpWrapper(val: unknown): val is RubyRegexpWrapper {
  return (
    Boolean(val) &&
    typeof val === "object" &&
    "__rubyRegexp" in (val as Record<string, unknown>)
  );
}

function compileRubyRegexpTag(raw: unknown): RubyRegexpWrapper {
  const str = typeof raw === "string" ? raw : String(raw ?? "");
  const slashMatch = str.match(/^\/(.*)\/([gimsuy]*)$/s);
  const patternBody = slashMatch ? slashMatch[1]! : str;
  const rawFlags = slashMatch ? slashMatch[2]! : "";
  const validFlags = rawFlags.replace(/[^gimsuy]/g, "");

  // Convert common Ruby anchors \A and \z to JS ^ and $
  const normalizedBody = patternBody
    .replace(/\\A/g, "^")
    .replace(/\\z/g, "$")
    .replace(/\\Z/g, "$");

  try {
    return {
      __rubyRegexp: str,
      compiled: new RegExp(normalizedBody, validFlags),
    };
  } catch {
    return { __rubyRegexp: str, compiled: null };
  }
}

function buildRubyTolerantYamlSchema(content: string): yaml.Schema {
  const tags = new Set<string>(["!ruby/regexp"]);
  for (const match of content.matchAll(/!(ruby\/[^\s,\]{}#]+)/g)) {
    if (match[1]) {
      tags.add(`!${match[1]}`);
    }
  }

  const customTypes: yaml.Type[] = [];
  for (const tag of tags) {
    if (tag === "!ruby/regexp") {
      customTypes.push(
        new yaml.Type(tag, {
          kind: "scalar",
          construct: (data: unknown) => compileRubyRegexpTag(data),
        })
      );
      continue;
    }

    for (const kind of ["scalar", "sequence", "mapping"] as const) {
      customTypes.push(
        new yaml.Type(tag, {
          kind,
          construct: (data: unknown) => data,
        })
      );
    }
  }

  return yaml.DEFAULT_SCHEMA.extend(customTypes);
}

function extractFallbackTargetRubyFromBrokenYaml(content: string): number | null {
  const match = content.match(
    /^\s*TargetRubyVersion\s*:\s*["']?(\d+\.\d+(?:\.\d+)?)["']?\s*(?:#.*)?$/m
  );
  if (!match?.[1]) return null;
  return parseRubyVersion(match[1]);
}

function emitWarningOnce(
  yamlPath: string,
  message: string,
  onWarning?: (msg: string) => void,
  strictConfig = false
): void {
  if (!strictConfig) {
    const key = normalizePathKey(yamlPath);
    if (warnedConfigPaths.has(key)) return;
    warnedConfigPaths.add(key);
  }
  if (onWarning) {
    onWarning(message);
  }
}

function loadSingleRubocopYamlFile(
  yamlPath: string,
  onWarning?: (msg: string) => void,
  strictConfig = false
): { parsed: Record<string, unknown> | null; fallbackRubyVersion: number | null } {
  const content = safeReadFile(yamlPath);
  if (!content) return { parsed: null, fallbackRubyVersion: null };

  try {
    const schema = buildRubyTolerantYamlSchema(content);
    const loaded = yaml.load(content, { schema });
    if (loaded === null || loaded === undefined) {
      return { parsed: null, fallbackRubyVersion: null };
    }
    if (typeof loaded === "object" && !Array.isArray(loaded)) {
      return {
        parsed: loaded as Record<string, unknown>,
        fallbackRubyVersion: null,
      };
    }
    if (strictConfig) {
      emitWarningOnce(
        yamlPath,
        `PrismCop: Failed to parse ${yamlPath} (expected a YAML mapping at root).`,
        onWarning,
        true
      );
    }
    return { parsed: null, fallbackRubyVersion: null };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    emitWarningOnce(
      yamlPath,
      `PrismCop: Failed to parse ${yamlPath} (${detail}). Falling back to remaining version/config sources.`,
      onWarning,
      strictConfig
    );
    return {
      parsed: null,
      fallbackRubyVersion: extractFallbackTargetRubyFromBrokenYaml(content),
    };
  }
}

function extractMergeableArrayKeys(
  rawConfig: Record<string, unknown>
): Set<string> {
  const mergeKeys = new Set<string>();
  const inheritMode = rawConfig["inherit_mode"];
  if (
    inheritMode &&
    typeof inheritMode === "object" &&
    !Array.isArray(inheritMode)
  ) {
    const mergeList = (inheritMode as Record<string, unknown>)["merge"];
    if (Array.isArray(mergeList)) {
      for (const k of mergeList) {
        if (typeof k === "string") mergeKeys.add(k);
      }
    }
  }
  return mergeKeys;
}

function relativizePatternFromChildDir(
  pattern: unknown,
  inheritedDir: string,
  rootConfigDir: string
): unknown {
  if (typeof pattern !== "string") return pattern;
  const trimmed = pattern.trim();
  if (!trimmed || path.isAbsolute(trimmed)) return pattern;
  if (normalizePathKey(inheritedDir) === normalizePathKey(rootConfigDir)) {
    return trimmed;
  }
  const joined = path.resolve(inheritedDir, trimmed);
  return computeRelativePath(rootConfigDir, joined);
}

function normalizeRubocopPatternsForRoot(
  raw: Record<string, unknown>,
  fileDir: string,
  rootConfigDir: string
): Record<string, unknown> {
  if (normalizePathKey(fileDir) === normalizePathKey(rootConfigDir)) {
    return raw;
  }
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const section = { ...(value as Record<string, unknown>) };
      for (const listKey of ["Exclude", "Include"]) {
        if (Array.isArray(section[listKey])) {
          section[listKey] = (section[listKey] as unknown[]).map((p) =>
            relativizePatternFromChildDir(p, fileDir, rootConfigDir)
          );
        }
      }
      result[key] = section;
    } else {
      result[key] = value;
    }
  }
  return result;
}

function mergeRubocopObjects(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  const overlayMergeKeys = extractMergeableArrayKeys(overlay);

  for (const [key, overlayVal] of Object.entries(overlay)) {
    if (key === "inherit_from") continue;
    const baseVal = merged[key];
    if (
      baseVal &&
      typeof baseVal === "object" &&
      !Array.isArray(baseVal) &&
      overlayVal &&
      typeof overlayVal === "object" &&
      !Array.isArray(overlayVal)
    ) {
      const baseSection = baseVal as Record<string, unknown>;
      const overlaySection = overlayVal as Record<string, unknown>;
      const combined: Record<string, unknown> = {
        ...baseSection,
        ...overlaySection,
      };

      const sectionMergeKeys = extractMergeableArrayKeys(overlaySection);
      for (const arrKey of ["Exclude", "Include"]) {
        if (
          (overlayMergeKeys.has(arrKey) || sectionMergeKeys.has(arrKey)) &&
          Array.isArray(baseSection[arrKey]) &&
          Array.isArray(overlaySection[arrKey])
        ) {
          combined[arrKey] = [
            ...(baseSection[arrKey] as unknown[]),
            ...(overlaySection[arrKey] as unknown[]),
          ];
        }
      }

      merged[key] = combined;
    } else {
      merged[key] = overlayVal;
    }
  }

  return merged;
}

function loadRubocopYamlRecursive(
  yamlPath: string,
  rootConfigDir: string,
  visited: Set<string>,
  onWarning?: (msg: string) => void,
  strictConfig = false
): { parsed: Record<string, unknown> | null; fallbackRubyVersion: number | null } {
  const visitKey = normalizePathKey(yamlPath);
  if (visited.has(visitKey)) {
    return { parsed: null, fallbackRubyVersion: null };
  }
  visited.add(visitKey);

  const { parsed, fallbackRubyVersion } = loadSingleRubocopYamlFile(
    yamlPath,
    onWarning,
    strictConfig
  );
  if (!parsed) {
    return { parsed: null, fallbackRubyVersion };
  }

  const fileDir = path.dirname(yamlPath);
  const normalizedSelf = normalizeRubocopPatternsForRoot(
    parsed,
    fileDir,
    rootConfigDir
  );

  const rawInherit = parsed["inherit_from"];
  const inheritEntries: string[] =
    typeof rawInherit === "string"
      ? [rawInherit]
      : Array.isArray(rawInherit)
        ? rawInherit.filter((item): item is string => typeof item === "string")
        : [];

  let accumulated: Record<string, unknown> = {};
  for (const rel of inheritEntries) {
    const trimmed = rel.trim();
    if (!trimmed || /^https?:\/\//i.test(trimmed)) continue;
    const inheritedPath = path.resolve(fileDir, trimmed);
    const childLoaded = loadRubocopYamlRecursive(
      inheritedPath,
      rootConfigDir,
      visited,
      onWarning,
      strictConfig
    );
    if (childLoaded.parsed) {
      accumulated = mergeRubocopObjects(accumulated, childLoaded.parsed);
    }
  }

  return {
    parsed: mergeRubocopObjects(accumulated, normalizedSelf),
    fallbackRubyVersion: null,
  };
}

/**
 * Walks upward from `startDir` (stopping at `stopDir`, a `.git` repository root,
 * or filesystem root) to find the nearest `.prismcop.yml` or `.rubocop.yml` file.
 */
export function findConfigFile(
  startDir: string,
  stopDir?: string
): string | null {
  let current = canonicalizePath(startDir);
  const stopKey = stopDir ? normalizePathKey(stopDir) : null;

  while (true) {
    const prismcopPath = path.join(current, ".prismcop.yml");
    if (existsSync(prismcopPath)) return prismcopPath;

    const rubocopPath = path.join(current, ".rubocop.yml");
    if (existsSync(rubocopPath)) return rubocopPath;

    if (
      (stopKey !== null && normalizePathKey(current) === stopKey) ||
      existsSync(path.join(current, ".git"))
    ) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return null;
}

/**
 * Walks upward from `startDir` to find the nearest project/config root containing
 * any PrismCop/Ruby version marker (`.prismcop.yml`, `.rubocop.yml`, `.ruby-version`,
 * `.tool-versions`, `Gemfile.lock`, `Gemfile`), stopping at `stopDir`, `.git` root,
 * or filesystem root.
 */
export function findProjectRoot(
  startDir: string,
  stopDir?: string
): string {
  let current = canonicalizePath(startDir);
  const stopKey = stopDir ? normalizePathKey(stopDir) : null;

  while (true) {
    for (const marker of CONFIG_MARKER_FILES) {
      if (existsSync(path.join(current, marker))) {
        return current;
      }
    }
    if (
      (stopKey !== null && normalizePathKey(current) === stopKey) ||
      existsSync(path.join(current, ".git"))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return stopDir ? canonicalizePath(stopDir) : canonicalizePath(startDir);
}

function resolveConfigFileInDir(
  workspaceRoot: string,
  explicitConfigPath?: string | null
): string {
  if (explicitConfigPath && explicitConfigPath.trim().length > 0) {
    return path.isAbsolute(explicitConfigPath)
      ? explicitConfigPath
      : path.resolve(workspaceRoot, explicitConfigPath);
  }
  const prismcopYaml = path.join(workspaceRoot, ".prismcop.yml");
  if (existsSync(prismcopYaml)) {
    return prismcopYaml;
  }
  return path.join(workspaceRoot, ".rubocop.yml");
}

function parseRubocopYaml(
  workspaceRoot: string,
  onWarning?: (msg: string) => void,
  explicitConfigPath?: string | null,
  strictConfig = false
): {
  parsed: Record<string, unknown> | null;
  fallbackRubyVersion: number | null;
  configDir: string;
} {
  const rootYaml = resolveConfigFileInDir(workspaceRoot, explicitConfigPath);
  const configDir = canonicalizePath(
    explicitConfigPath ? path.dirname(rootYaml) : workspaceRoot
  );
  const loaded = loadRubocopYamlRecursive(
    rootYaml,
    configDir,
    new Set<string>(),
    onWarning,
    strictConfig
  );
  return {
    parsed: loaded.parsed,
    fallbackRubyVersion: loaded.fallbackRubyVersion,
    configDir,
  };
}

function readRubyVersionFile(workspaceRoot: string): number | null {
  const content = safeReadFile(path.join(workspaceRoot, ".ruby-version"));
  if (!content) return null;
  const firstLine = content
    .split(/\r?\n/)
    .map((l) => l.replace(/#.*$/, "").trim())
    .find((line) => line.length > 0);
  return parseRubyVersion(firstLine);
}

function readToolVersionsRubyVersion(workspaceRoot: string): number | null {
  const content = safeReadFile(path.join(workspaceRoot, ".tool-versions"));
  if (!content) return null;
  for (const line of content.split(/\r?\n/)) {
    const cleaned = line.replace(/#.*$/, "").trim();
    if (!cleaned) continue;
    const match = cleaned.match(/^ruby\s+(\S+)/);
    if (match?.[1]) {
      const parsed = parseRubyVersion(match[1]);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

function readGemfileLockRubyVersion(workspaceRoot: string): number | null {
  const content = safeReadFile(path.join(workspaceRoot, "Gemfile.lock"));
  if (!content) return null;

  const sectionMatch = content.match(/^RUBY VERSION\r?\n[ \t]+([^\r\n]+)/m);
  if (!sectionMatch?.[1]) return null;
  return parseRubyVersion(sectionMatch[1]);
}

function readGemfileRubyVersion(workspaceRoot: string): number | null {
  const content = safeReadFile(path.join(workspaceRoot, "Gemfile"));
  if (!content) return null;

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^ruby(?:\s+|\s*\(\s*)["']([^"']+)["']/);
    if (match?.[1]) {
      const parsed = parseRubyVersion(match[1]);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

function readFilesRubyVersionInDir(dir: string): number | null {
  const fromRubyVersion = readRubyVersionFile(dir);
  if (fromRubyVersion !== null) return fromRubyVersion;

  const fromToolVersions = readToolVersionsRubyVersion(dir);
  if (fromToolVersions !== null) return fromToolVersions;

  const fromGemfileLock = readGemfileLockRubyVersion(dir);
  if (fromGemfileLock !== null) return fromGemfileLock;

  const fromGemfile = readGemfileRubyVersion(dir);
  if (fromGemfile !== null) return fromGemfile;

  return null;
}

function readGemfileLockRailsVersion(workspaceRoot: string): number | null {
  const content = safeReadFile(path.join(workspaceRoot, "Gemfile.lock"));
  if (!content) return null;

  // Match pinned spec versions in GEM -> specs: (e.g. `    rails (7.1.3.2)`)
  for (const gemName of ["rails", "railties", "activerecord"]) {
    const match = content.match(
      new RegExp(`^[ \\t]{4}${gemName} \\(([^)\\r\\n]+)\\)`, "m")
    );
    if (match?.[1]) {
      const parsed = parseRubyVersion(match[1]);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

function readGemfileRailsVersion(workspaceRoot: string): number | null {
  const content = safeReadFile(path.join(workspaceRoot, "Gemfile"));
  if (!content) return null;

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) continue;
    const match = trimmed.match(
      /^gem(?:\s+|\s*\(\s*)["'](?:rails|railties|activerecord)["']\s*,\s*["']([^"']+)["']/
    );
    if (match?.[1]) {
      const parsed = parseRubyVersion(match[1]);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

function readFilesRailsVersionInDir(dir: string): number | null {
  const fromLock = readGemfileLockRailsVersion(dir);
  if (fromLock !== null) return fromLock;
  return readGemfileRailsVersion(dir);
}

/**
 * Resolves TargetRailsVersion (`3.2` through `8.x`) in priority order:
 * 1. Explicit setting / CLI override (`targetRailsVersion`)
 * 2. `.prismcop.yml` / `.rubocop.yml` -> `AllCops.TargetRailsVersion`
 * 3. `Gemfile.lock` (`rails` / `railties` / `activerecord`) -> `Gemfile`
 * 4. Optional parent fallback root
 * Returns `null` when no Rails version can be detected.
 */
export function resolveTargetRailsVersion(
  workspaceRoot: string,
  settingsOverride?: string | number | null,
  parsedRubocop?: Record<string, unknown> | null,
  fallbackRoot?: string
): number | null {
  const fromSetting = parseRubyVersion(settingsOverride);
  if (fromSetting !== null) return fromSetting;

  let rubocop = parsedRubocop;
  if (rubocop === undefined) {
    rubocop = parseRubocopYaml(workspaceRoot).parsed;
  }

  if (rubocop) {
    const allCops = rubocop["AllCops"];
    if (allCops && typeof allCops === "object" && !Array.isArray(allCops)) {
      const target = (allCops as Record<string, unknown>)["TargetRailsVersion"];
      if (typeof target === "string" || typeof target === "number") {
        const fromRubocop = parseRubyVersion(target);
        if (fromRubocop !== null) return fromRubocop;
      }
    }
  }

  const fromRootFiles = readFilesRailsVersionInDir(workspaceRoot);
  if (fromRootFiles !== null) return fromRootFiles;

  if (
    fallbackRoot &&
    normalizePathKey(fallbackRoot) !== normalizePathKey(workspaceRoot)
  ) {
    const parentRubocop = parseRubocopYaml(fallbackRoot).parsed;
    if (parentRubocop) {
      const allCops = parentRubocop["AllCops"];
      if (allCops && typeof allCops === "object" && !Array.isArray(allCops)) {
        const target = (allCops as Record<string, unknown>)[
          "TargetRailsVersion"
        ];
        if (typeof target === "string" || typeof target === "number") {
          const v = parseRubyVersion(target);
          if (v !== null) return v;
        }
      }
    }
    const fromFallbackFiles = readFilesRailsVersionInDir(fallbackRoot);
    if (fromFallbackFiles !== null) return fromFallbackFiles;
  }

  return null;
}

function mapRubocopSeverity(raw: unknown): DiagnosticSeverity | null {
  if (typeof raw !== "string") return null;
  switch (raw.toLowerCase()) {
    case "fatal":
    case "error":
      return DiagnosticSeverity.Error;
    case "warning":
      return DiagnosticSeverity.Warning;
    case "refactor":
    case "convention":
    case "info":
      return DiagnosticSeverity.Information;
    case "hint":
      return DiagnosticSeverity.Hint;
    default:
      return null;
  }
}

/**
 * Resolves TargetRubyVersion for a workspace root in strict priority order:
 * 1. Explicit VS Code setting (`prismcop.targetRubyVersion`)
 * 2. `.rubocop.yml` -> `AllCops.TargetRubyVersion`
 * 3. `.ruby-version` / `.tool-versions`
 * 4. `Gemfile.lock` (`RUBY VERSION`) -> `Gemfile` (`ruby "x.y.z"`)
 * 5. Fallback: 3.3
 */
export function resolveTargetRubyVersion(
  workspaceRoot: string,
  settingsOverride?: string | number | null,
  parsedRubocop?: Record<string, unknown> | null,
  fallbackRubyFromYaml?: number | null,
  fallbackRoot?: string
): number {
  // 1. Explicit VS Code setting
  const fromSetting = parseRubyVersion(settingsOverride);
  if (fromSetting !== null) return fromSetting;

  // 2. .rubocop.yml -> AllCops.TargetRubyVersion
  let yamlFallback = fallbackRubyFromYaml ?? null;
  let rubocop = parsedRubocop;
  if (rubocop === undefined) {
    const loaded = parseRubocopYaml(workspaceRoot);
    rubocop = loaded.parsed;
    yamlFallback = loaded.fallbackRubyVersion;
  }

  if (rubocop) {
    const allCops = rubocop["AllCops"];
    if (allCops && typeof allCops === "object" && !Array.isArray(allCops)) {
      const target = (allCops as Record<string, unknown>)["TargetRubyVersion"];
      if (typeof target === "string" || typeof target === "number") {
        const fromRubocop = parseRubyVersion(target);
        if (fromRubocop !== null) return fromRubocop;
      }
    }
  } else if (yamlFallback !== null) {
    return yamlFallback;
  }

  // 3 & 4. .ruby-version, .tool-versions, Gemfile.lock, Gemfile in workspaceRoot
  const fromRootFiles = readFilesRubyVersionInDir(workspaceRoot);
  if (fromRootFiles !== null) return fromRootFiles;

  // Optional parent workspace root fallback (e.g. monorepo sub-package `.rubocop.yml`)
  if (
    fallbackRoot &&
    normalizePathKey(fallbackRoot) !== normalizePathKey(workspaceRoot)
  ) {
    const parentRubocop = parseRubocopYaml(fallbackRoot);
    if (parentRubocop.parsed) {
      const allCops = parentRubocop.parsed["AllCops"];
      if (allCops && typeof allCops === "object" && !Array.isArray(allCops)) {
        const target = (allCops as Record<string, unknown>)["TargetRubyVersion"];
        if (typeof target === "string" || typeof target === "number") {
          const v = parseRubyVersion(target);
          if (v !== null) return v;
        }
      }
    }
    const fromFallbackFiles = readFilesRubyVersionInDir(fallbackRoot);
    if (fromFallbackFiles !== null) return fromFallbackFiles;
  }

  // 5. Fallback
  return DEFAULT_TARGET_RUBY_VERSION;
}

function collectPatternStrings(rawList: unknown): {
  globs: string[];
  regexps: RegExp[];
} {
  const globs: string[] = [];
  const regexps: RegExp[] = [];
  if (!Array.isArray(rawList)) return { globs, regexps };

  for (const item of rawList) {
    if (typeof item === "string" && item.trim().length > 0) {
      globs.push(item.trim());
    } else if (isRubyRegexpWrapper(item) && item.compiled) {
      regexps.push(item.compiled);
    }
  }
  return { globs, regexps };
}

/**
 * Loads full workspace configuration including TargetRubyVersion, AllCops.Exclude
 * globs, local `inherit_from`, per-cop Exclude/Include, department-level overrides,
 * disabled cops, and severity overrides from `.rubocop.yml`.
 */
export function loadWorkspaceConfig(
  workspaceRoot: string,
  settingsOverride?: string | number | null,
  options?: LoadWorkspaceConfigOptions
): WorkspaceConfig {
  const {
    parsed: rubocop,
    fallbackRubyVersion,
    configDir,
  } = parseRubocopYaml(
    workspaceRoot,
    options?.onWarning,
    options?.configPath,
    options?.strictConfig === true
  );
  const targetRubyVersion = resolveTargetRubyVersion(
    workspaceRoot,
    settingsOverride,
    rubocop,
    fallbackRubyVersion,
    options?.fallbackRoot
  );
  const targetRailsVersion = resolveTargetRailsVersion(
    workspaceRoot,
    options?.targetRailsVersion,
    rubocop,
    options?.fallbackRoot
  );

  const excludePatterns: string[] = [];
  const excludeRegexps: RegExp[] = [];
  const disabledRules = new Set<string>();
  const enabledRules = new Set<string>();
  const severityOverrides = new Map<string, DiagnosticSeverity>();
  const copExcludePatterns = new Map<string, string[]>();
  const copIncludePatterns = new Map<string, string[]>();
  const copOptions = new Map<string, Record<string, unknown>>();

  if (rubocop) {
    const allCops = rubocop["AllCops"];
    if (allCops && typeof allCops === "object" && !Array.isArray(allCops)) {
      const { globs, regexps } = collectPatternStrings(
        (allCops as Record<string, unknown>)["Exclude"]
      );
      excludePatterns.push(...globs);
      excludeRegexps.push(...regexps);
    }

    for (const [key, value] of Object.entries(rubocop)) {
      if (NON_COP_TOP_LEVEL_KEYS.has(key)) continue;
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;

      const copConfig = value as Record<string, unknown>;
      copOptions.set(key, copConfig);

      if (copConfig["Enabled"] === false) {
        disabledRules.add(key);
        enabledRules.delete(key);
      } else if (copConfig["Enabled"] === true) {
        enabledRules.add(key);
        disabledRules.delete(key);
      }

      const severity = mapRubocopSeverity(copConfig["Severity"]);
      if (severity !== null) {
        severityOverrides.set(key, severity);
      }

      const copExcludes = collectPatternStrings(copConfig["Exclude"]).globs;
      if (copExcludes.length > 0) {
        copExcludePatterns.set(key, copExcludes);
      }

      const copIncludes = collectPatternStrings(copConfig["Include"]).globs;
      if (copIncludes.length > 0) {
        copIncludePatterns.set(key, copIncludes);
      }
    }
  }

  return {
    targetRubyVersion,
    targetRailsVersion,
    excludePatterns,
    excludeRegexps,
    disabledRules,
    enabledRules,
    severityOverrides,
    copExcludePatterns,
    copIncludePatterns,
    copOptions,
    configDir,
  };
}

function matchesGlobPattern(relativePath: string, pattern: string): boolean {
  if (minimatch(relativePath, pattern, { dot: true })) {
    return true;
  }
  // Support RuboCop patterns without leading `**/` when matching bare filenames or subpaths
  if (!pattern.includes("/") && minimatch(path.posix.basename(relativePath), pattern, { dot: true })) {
    return true;
  }
  return false;
}

/**
 * Checks whether a file path matches default excludes (`vendor/**`, `node_modules/**`,
 * `tmp/**`, `.git/**`) or any `AllCops.Exclude` glob/regexp in WorkspaceConfig.
 */
export function isFileExcluded(
  filePath: string,
  workspaceRoot: string,
  config: WorkspaceConfig
): boolean {
  const baseRoot = config.configDir ?? workspaceRoot;
  const relativePath = computeRelativePath(baseRoot, filePath);

  if (!relativePath.startsWith("..")) {
    for (const defaultPattern of DEFAULT_EXCLUDE_PATTERNS) {
      if (minimatch(relativePath, defaultPattern, { dot: true })) {
        return true;
      }
    }
  } else {
    // Also exclude files opened directly from external gem/vendor/node_modules/tmp/log/bin/.git paths
    const normalizedAbs = filePath.replace(/\\/g, "/");
    if (/\/(?:vendor|node_modules|tmp|log|bin|\.git)\//.test(normalizedAbs)) {
      return true;
    }
  }

  if (
    config.excludePatterns.some((pattern) =>
      matchesGlobPattern(relativePath, pattern)
    )
  ) {
    return true;
  }

  if (
    config.excludeRegexps &&
    config.excludeRegexps.some((re) => re.test(relativePath))
  ) {
    return true;
  }

  return false;
}

export interface RulePathDefaults {
  defaultInclude?: readonly string[];
  defaultExclude?: readonly string[];
}

/**
 * Checks whether a specific rule is excluded for `relativePath` via per-cop or
 * department-level `Exclude` / `Include` globs in `.prismcop.yml` / `.rubocop.yml`,
 * falling back to rule-level `defaultInclude` / `defaultExclude` globs.
 */
export function isRuleExcludedForFile(
  ruleCode: string,
  relativePath: string,
  config: WorkspaceConfig,
  ruleDefaults?: RulePathDefaults
): boolean {
  if (!relativePath || relativePath.startsWith("..")) return false;

  const department = ruleCode.includes("/")
    ? ruleCode.slice(0, ruleCode.indexOf("/"))
    : ruleCode;

  const deptExcludes = config.copExcludePatterns?.get(department);
  if (
    deptExcludes &&
    deptExcludes.some((p) => matchesGlobPattern(relativePath, p))
  ) {
    return true;
  }

  const copExcludes = config.copExcludePatterns?.get(ruleCode);
  if (
    copExcludes &&
    copExcludes.some((p) => matchesGlobPattern(relativePath, p))
  ) {
    return true;
  }

  const copIncludes = config.copIncludePatterns?.get(ruleCode);
  if (copIncludes && copIncludes.length > 0) {
    if (!copIncludes.some((p) => matchesGlobPattern(relativePath, p))) {
      return true;
    }
    return false;
  }

  const defaultExcludes = ruleDefaults?.defaultExclude;
  if (
    defaultExcludes &&
    defaultExcludes.some((p) => matchesGlobPattern(relativePath, p))
  ) {
    return true;
  }

  const defaultIncludes = ruleDefaults?.defaultInclude;
  if (
    defaultIncludes &&
    defaultIncludes.length > 0 &&
    !defaultIncludes.some((p) => matchesGlobPattern(relativePath, p))
  ) {
    return true;
  }

  return false;
}
