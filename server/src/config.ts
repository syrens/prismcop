import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import { minimatch } from "minimatch";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { RailsVersion, RubyVersion, WorkspaceConfig } from "./types.js";

export const DEFAULT_TARGET_RUBY_VERSION = 3.3;
export const DEFAULT_TARGET_RUBY_VERSION_PARTS: Readonly<RubyVersion> = {
  major: 3,
  minor: 3,
};

export const DEFAULT_EXCLUDE_PATTERNS: readonly string[] = [
  "vendor/**",
  "node_modules/**",
  "tmp/**",
  "log/**",
  "db/schema.rb",
  "bin/**",
  ".git/**",
];

const NON_RUBY_TEMPLATE_EXT_RE = /\.(?:erb|rhtml|rxml|haml|slim|liquid)$/i;

/**
 * Returns true for non-Ruby markup/template files (`.erb`, `.html.erb`,
 * `.text.erb`, `.turbo_stream.erb`, `.rhtml`, `.rxml`, `.haml`, `.slim`,
 * `.liquid`), while keeping pure-Ruby `.jbuilder` and `.builder` templates
 * active.
 */
export function isNonRubyTemplateFile(filePath: string): boolean {
  return NON_RUBY_TEMPLATE_EXT_RE.test(filePath.trim());
}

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
  "TargetRubyVersion",
  "TargetRailsVersion",
  "require",
  "plugins",
  "inherit_from",
  "inherit_gem",
  "inherit_mode",
]);

const CASE_INSENSITIVE_FS =
  process.platform === "darwin" || process.platform === "win32";

const warnedConfigPaths = new Set<string>();

interface CachedRubyFileEntry {
  mtimeMs: number;
  size: number;
  version: RubyVersion | null;
}

const rubyVersionFileCache = new Map<string, CachedRubyFileEntry>();

export function clearRubyVersionCacheForTests(): void {
  rubyVersionFileCache.clear();
}

interface CachedRailsFileEntry {
  mtimeMs: number;
  size: number;
  version: RailsVersion | null;
}

const railsVersionFileCache = new Map<string, CachedRailsFileEntry>();

export function clearRailsVersionCacheForTests(): void {
  railsVersionFileCache.clear();
}

export function parseRailsVersion(
  raw: string | number | RailsVersion | null | undefined
): RailsVersion | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "object") {
    if (
      Number.isInteger(raw.major) &&
      raw.major >= 0 &&
      Number.isInteger(raw.minor) &&
      raw.minor >= 0
    ) {
      return { major: raw.major, minor: raw.minor };
    }
    return null;
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return null;
    const str = String(raw);
    const parts = str.split(".");
    const major = Number.parseInt(parts[0] ?? "", 10);
    const minor = parts.length > 1 ? Number.parseInt(parts[1] ?? "0", 10) : 0;
    if (Number.isNaN(major) || Number.isNaN(minor) || major < 0 || minor < 0) {
      return null;
    }
    return { major, minor };
  }
  const cleaned = raw.replace(/^\uFEFF/, "").trim();
  if (!cleaned) return null;
  const m = cleaned.match(/^(\d+)(?:\.(\d+))?(?:\.[0-9a-zA-Z.-]*)?$/);
  if (!m) return null;
  const major = Number.parseInt(m[1]!, 10);
  const minor = m[2] !== undefined ? Number.parseInt(m[2], 10) : 0;
  if (Number.isNaN(major) || Number.isNaN(minor) || major < 0 || minor < 0) {
    return null;
  }
  return { major, minor };
}

export function compareRailsVersions(a: RailsVersion, b: RailsVersion): number {
  if (a.major !== b.major) return a.major - b.major;
  return a.minor - b.minor;
}

export function railsVersionToNumber(v: RailsVersion): number {
  return Number(`${v.major}.${v.minor}`);
}

export function isRailsVersionAtLeast(
  version: RailsVersion | number | null | undefined,
  min: RailsVersion
): boolean {
  const parsed = parseRailsVersion(version);
  if (!parsed) return true;
  return compareRailsVersions(parsed, min) >= 0;
}

export function isRailsContext(ctx: {
  relativePath: string;
  targetRailsVersion?: number | null;
  targetRailsVersionParts?: RailsVersion | null;
}): boolean {
  if (
    ctx.targetRailsVersionParts !== null &&
    ctx.targetRailsVersionParts !== undefined
  ) {
    return true;
  }
  if (ctx.targetRailsVersion !== null && ctx.targetRailsVersion !== undefined) {
    return true;
  }
  const rel = normalizePosixPath(ctx.relativePath).replace(/^\.\//, "");
  return rel.startsWith("app/");
}

export interface LoadWorkspaceConfigOptions {
  fallbackRoot?: string;
  configPath?: string | null;
  targetRailsVersion?: string | number | null;
  strictConfig?: boolean;
  onWarning?: (message: string) => void;
  onError?: (message: string) => void;
  ignoreInheritBasenames?: readonly string[];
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
  if (process.platform !== "win32" && isWindowsDrivePath(inputPath)) {
    const normalized = normalizePosixPath(inputPath).replace(/\/+$/, "");
    return normalized.length === 2 ? `${normalized}/` : normalized;
  }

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
 * `realpathSync.native` and case-folding on macOS/Windows and Windows drive paths.
 */
export function normalizePathKey(
  inputPath: string,
  caseInsensitive: boolean = CASE_INSENSITIVE_FS
): string {
  const isWinDrive = isWindowsDrivePath(inputPath);
  const canonical = canonicalizePath(inputPath);
  return caseInsensitive || isWinDrive ? canonical.toLowerCase() : canonical;
}

/**
 * Returns true if `childPath` equals `parentPath` or resides inside `parentPath`
 * on a path-separator boundary (case-insensitive on macOS/Windows and Windows drive paths).
 */
export function isPathInside(childPath: string, parentPath: string): boolean {
  const childKey = normalizePosixPath(normalizePathKey(childPath));
  const parentKey = normalizePosixPath(normalizePathKey(parentPath));
  if (childKey === parentKey) return true;
  const trimmedParent = parentKey.replace(/\/+$/, "");
  const trimmedChild = childKey.replace(/\/+$/, "");
  if (trimmedChild === trimmedParent) return true;
  const prefix = trimmedParent.length === 0 ? "/" : `${trimmedParent}/`;
  return trimmedChild.startsWith(prefix);
}

/**
 * Converts Windows backslash separators to POSIX forward slashes for uniform
 * glob matching across Windows, macOS, and Linux.
 */
export function normalizePosixPath(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * Returns true if `p` starts with a Windows drive prefix such as `C:\` or `C:/`.
 */
export function isWindowsDrivePath(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p);
}

/**
 * Computes a forward-slash path of `targetPath` relative to `rootDir`, safely
 * handling Windows drive paths, symlinks, and case differences on macOS/Windows.
 */
export function computeRelativePath(
  rootDir: string,
  targetPath: string,
  caseInsensitive: boolean = CASE_INSENSITIVE_FS
): string {
  if (isWindowsDrivePath(targetPath) || isWindowsDrivePath(rootDir)) {
    const normTarget = normalizePosixPath(targetPath);
    if (!rootDir) {
      return path.posix.basename(normTarget);
    }
    const normRoot = normalizePosixPath(rootDir).replace(/\/+$/, "");
    const rootLower = normRoot.toLowerCase();
    const targetLower = normTarget.toLowerCase();
    if (targetLower === rootLower) {
      return "";
    }
    if (targetLower.startsWith(`${rootLower}/`)) {
      return normTarget.slice(normRoot.length + 1);
    }
    const sameDrive =
      isWindowsDrivePath(normRoot) &&
      isWindowsDrivePath(normTarget) &&
      normRoot[0]!.toLowerCase() === normTarget[0]!.toLowerCase();
    if (sameDrive) {
      return path.posix.relative(
        normRoot.slice(2) || "/",
        normTarget.slice(2) || "/"
      );
    }
    return normTarget;
  }

  if (!path.isAbsolute(targetPath)) {
    return normalizePosixPath(targetPath).replace(/^\.\//, "");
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
      return normalizePosixPath(canonTarget.slice(prefix.length));
    }
  }

  return normalizePosixPath(path.relative(canonRoot, canonTarget));
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function mapJRubyVersionParts(major: number, minor: number): RubyVersion | null {
  if (major === 9) {
    if (minor === 0) return { major: 2, minor: 2 };
    if (minor === 1) return { major: 2, minor: 3 };
    if (minor === 2) return { major: 2, minor: 5 };
    if (minor === 3) return { major: 2, minor: 6 };
    if (minor >= 4) return { major: 3, minor: 1 };
  }
  if (major === 10) {
    return { major: 3, minor: 4 };
  }
  return null;
}

function encodeMajorMinorVersion(major: number, minor: number): number | null {
  if (!Number.isFinite(major) || !Number.isFinite(minor) || major < 0 || minor < 0) {
    return null;
  }
  if (major === 0 && minor === 0) return null;
  if (minor < 10) {
    return parseFloat(`${major}.${minor}`);
  }
  // Keep double-digit minors strictly monotonic without colliding with single-digit
  // minors (e.g., 3.10 -> 3.91 > 3.9 > 3.4 and < 4.0)
  return major + 0.9 + minor / 1000;
}

export function compareRubyVersions(a: RubyVersion, b: RubyVersion): number {
  if (a.major !== b.major) return a.major - b.major;
  return a.minor - b.minor;
}

export function rubyVersionToNumber(v: RubyVersion): number {
  return encodeMajorMinorVersion(v.major, v.minor) ?? DEFAULT_TARGET_RUBY_VERSION;
}

export function parseRubyVersionParts(
  raw: string | number | RubyVersion | null | undefined
): RubyVersion | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "object") {
    if (
      Number.isInteger(raw.major) &&
      raw.major >= 0 &&
      Number.isInteger(raw.minor) &&
      raw.minor >= 0 &&
      !(raw.major === 0 && raw.minor === 0)
    ) {
      return { major: raw.major, minor: raw.minor };
    }
    return null;
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const str = raw.toString();
    const match = str.match(/^(\d+)(?:\.(\d+))?/);
    if (!match) return null;
    const major = parseInt(match[1]!, 10);
    const minor = parseInt(match[2] ?? "0", 10);
    if (major === 0 && minor === 0) return null;
    return { major, minor };
  }

  const trimmed = stripBom(raw).trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  if (lower === "system" || lower === "default") {
    return null;
  }

  // Reject asdf/mise `ref:` / `path:` entries and open-ended version ranges (`>=`, `<`, etc.)
  if (/^(?:ref|path):/i.test(trimmed) || /^(?:>=|<=|>|<)/.test(trimmed)) {
    return null;
  }

  const jrubyMatch = lower.match(/^jruby[- ](\d+)\.(\d+)/);
  if (jrubyMatch) {
    return mapJRubyVersionParts(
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

  const stripped = trimmed.replace(/^ruby[- ]/i, "");
  const match = stripped.match(/^(?:=\s*|~>\s*)?v?(\d+)\.(\d+)(?:$|[.\-_p\s])/i);
  if (!match) return null;
  const major = parseInt(match[1]!, 10);
  const minor = parseInt(match[2]!, 10);
  if (major === 0 && minor === 0) return null;
  return { major, minor };
}

export function isRubyVersionAtLeast(
  version: RubyVersion | number | string | null | undefined,
  min: RubyVersion
): boolean {
  const parsed = parseRubyVersionParts(version);
  if (!parsed) return true;
  return compareRubyVersions(parsed, min) >= 0;
}

/**
 * Extracts a numeric MAJOR.MINOR MRI-compatible Ruby version from a string or number.
 * Examples:
 *  - 2.6 -> 2.6
 *  - "2.1.5" -> 2.1
 *  - "ruby-2.6.10" -> 2.6
 *  - "ruby 3.2.2p53" -> 3.2
 *  - "3.10.0" -> 3.91 (monotonic > 3.9 and < 4.0)
 *  - "4.0.10" -> 4.0
 *  - "~> 3.1.0" -> 3.1
 *  - "jruby-9.4.5.0" -> 3.1 (mapped to MRI target; truffleruby-* / system -> null)
 */
export function parseRubyVersion(
  raw: string | number | RubyVersion | null | undefined
): number | null {
  const parts = parseRubyVersionParts(raw);
  if (!parts) return null;
  return encodeMajorMinorVersion(parts.major, parts.minor);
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

export function buildRubyTolerantYamlSchema(content: string): yaml.Schema {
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

function extractFallbackTargetRubyFromBrokenYaml(
  content: string
): RubyVersion | null {
  const match = content.match(
    /^\s*TargetRubyVersion\s*:\s*["']?((?:ruby[- ])?\d+\.\d+(?:\.\d+)?)["']?\s*(?:#.*)?$/im
  );
  if (!match?.[1]) return null;
  return parseRubyVersionParts(match[1]);
}

function extractFallbackTargetRailsFromBrokenYaml(
  content: string
): RailsVersion | null {
  const match = content.match(
    /^\s*TargetRailsVersion\s*:\s*["']?(\d+\.\d+(?:\.\d+)?)["']?\s*(?:#.*)?$/m
  );
  if (!match?.[1]) return null;
  return parseRailsVersion(match[1]);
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
  strictConfig = false,
  onError?: (msg: string) => void
): {
  parsed: Record<string, unknown> | null;
  fallbackRubyVersion: RubyVersion | null;
  fallbackRailsVersion: RailsVersion | null;
} {
  const content = safeReadFile(yamlPath);
  if (!content) {
    return {
      parsed: null,
      fallbackRubyVersion: null,
      fallbackRailsVersion: null,
    };
  }

  const errorSink = onError ?? onWarning;

  try {
    const schema = buildRubyTolerantYamlSchema(content);
    const loaded = yaml.load(content, { schema });
    if (loaded === null || loaded === undefined) {
      return {
        parsed: null,
        fallbackRubyVersion: null,
        fallbackRailsVersion: null,
      };
    }
    if (typeof loaded === "object" && !Array.isArray(loaded)) {
      return {
        parsed: loaded as Record<string, unknown>,
        fallbackRubyVersion: null,
        fallbackRailsVersion: null,
      };
    }
    if (strictConfig) {
      emitWarningOnce(
        yamlPath,
        `PrismCop: Failed to parse ${yamlPath} (expected a YAML mapping at root).`,
        errorSink,
        true
      );
    }
    return {
      parsed: null,
      fallbackRubyVersion: null,
      fallbackRailsVersion: null,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    emitWarningOnce(
      yamlPath,
      `PrismCop: Failed to parse ${yamlPath} (${detail}). Falling back to remaining version/config sources.`,
      errorSink,
      strictConfig
    );
    return {
      parsed: null,
      fallbackRubyVersion: extractFallbackTargetRubyFromBrokenYaml(content),
      fallbackRailsVersion: extractFallbackTargetRailsFromBrokenYaml(content),
    };
  }
}

function extractInheritModeKeys(
  rawConfig: Record<string, unknown>,
  mode: "merge" | "override"
): Set<string> {
  const keys = new Set<string>();
  const inheritMode = rawConfig["inherit_mode"];
  if (
    inheritMode &&
    typeof inheritMode === "object" &&
    !Array.isArray(inheritMode)
  ) {
    const list = (inheritMode as Record<string, unknown>)[mode];
    if (Array.isArray(list)) {
      for (const k of list) {
        if (typeof k === "string") keys.add(k);
      }
    }
  }
  return keys;
}

function mergePatternArrays(
  baseList: readonly unknown[],
  overlayList: readonly unknown[]
): unknown[] {
  const merged: unknown[] = [];
  const seenStrings = new Set<string>();
  const seenRegexps = new Set<string>();

  for (const item of [...baseList, ...overlayList]) {
    if (typeof item === "string") {
      const normalized = normalizePosixPath(item.trim());
      if (!normalized || seenStrings.has(normalized)) continue;
      seenStrings.add(normalized);
      merged.push(normalized);
    } else if (isRubyRegexpWrapper(item)) {
      if (seenRegexps.has(item.__rubyRegexp)) continue;
      seenRegexps.add(item.__rubyRegexp);
      merged.push(item);
    } else {
      merged.push(item);
    }
  }

  return merged;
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
  const overlayMergeKeys = extractInheritModeKeys(overlay, "merge");
  const overlayOverrideKeys = extractInheritModeKeys(overlay, "override");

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

      const sectionMergeKeys = extractInheritModeKeys(overlaySection, "merge");
      const sectionOverrideKeys = extractInheritModeKeys(
        overlaySection,
        "override"
      );

      for (const arrKey of ["Exclude", "Include"]) {
        if (
          !Array.isArray(baseSection[arrKey]) ||
          !Array.isArray(overlaySection[arrKey])
        ) {
          continue;
        }
        const overlayArr = overlaySection[arrKey] as unknown[];
        const explicitlyOverridden =
          overlayOverrideKeys.has(arrKey) ||
          sectionOverrideKeys.has(arrKey) ||
          overlayArr.length === 0;
        const shouldMerge =
          !explicitlyOverridden &&
          (arrKey === "Exclude" ||
            overlayMergeKeys.has(arrKey) ||
            sectionMergeKeys.has(arrKey));

        if (shouldMerge) {
          combined[arrKey] = mergePatternArrays(
            baseSection[arrKey] as unknown[],
            overlayArr
          );
        }
      }

      merged[key] = combined;
    } else {
      merged[key] = overlayVal;
    }
  }

  return merged;
}

const MAX_INHERIT_DEPTH = 5;

function loadRubocopYamlRecursive(
  yamlPath: string,
  rootConfigDir: string,
  allowedRoot: string,
  visited: ReadonlySet<string>,
  loadedFiles: Set<string>,
  onWarning?: (msg: string) => void,
  strictConfig = false,
  onError?: (msg: string) => void,
  ignoreInheritBasenames?: ReadonlySet<string>,
  depth = 0
): {
  parsed: Record<string, unknown> | null;
  fallbackRubyVersion: RubyVersion | null;
  fallbackRailsVersion: RailsVersion | null;
} {
  if (depth > MAX_INHERIT_DEPTH) {
    emitWarningOnce(
      `depth:${yamlPath}`,
      `PrismCop: inherit_from depth limit (${MAX_INHERIT_DEPTH}) exceeded at ${yamlPath}. Ignoring deeper inherited configs.`,
      onWarning,
      strictConfig
    );
    return {
      parsed: null,
      fallbackRubyVersion: null,
      fallbackRailsVersion: null,
    };
  }
  const visitKey = normalizePathKey(yamlPath);
  if (visited.has(visitKey)) {
    return {
      parsed: null,
      fallbackRubyVersion: null,
      fallbackRailsVersion: null,
    };
  }
  const activeVisited = new Set(visited);
  activeVisited.add(visitKey);
  loadedFiles.add(visitKey);

  const { parsed, fallbackRubyVersion, fallbackRailsVersion } =
    loadSingleRubocopYamlFile(yamlPath, onWarning, strictConfig, onError);
  if (!parsed) {
    return { parsed: null, fallbackRubyVersion, fallbackRailsVersion };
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
    if (ignoreInheritBasenames?.has(path.basename(inheritedPath))) {
      continue;
    }
    const canonicalInherited = canonicalizePath(inheritedPath);
    if (!isPathInside(canonicalInherited, allowedRoot)) {
      emitWarningOnce(
        `escape:${inheritedPath}`,
        `PrismCop: Ignoring inherit_from path outside project root: ${trimmed} (referenced from ${yamlPath}).`,
        onWarning,
        strictConfig
      );
      continue;
    }
    loadedFiles.add(normalizePathKey(canonicalInherited));
    if (!existsSync(canonicalInherited)) {
      emitWarningOnce(
        inheritedPath,
        `PrismCop: Inherited config file not found: ${trimmed} (referenced from ${yamlPath}). Continuing without it.`,
        onWarning,
        strictConfig
      );
      continue;
    }
    const childLoaded = loadRubocopYamlRecursive(
      canonicalInherited,
      rootConfigDir,
      allowedRoot,
      activeVisited,
      loadedFiles,
      onWarning,
      strictConfig,
      onError,
      ignoreInheritBasenames,
      depth + 1
    );
    if (childLoaded.parsed) {
      accumulated = mergeRubocopObjects(accumulated, childLoaded.parsed);
    }
  }

  return {
    parsed: mergeRubocopObjects(accumulated, normalizedSelf),
    fallbackRubyVersion: null,
    fallbackRailsVersion: null,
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
 * Walks upward from `filePath` (accepting either a file path or directory path)
 * to find the nearest project/config root containing any PrismCop/Ruby version
 * marker (`.prismcop.yml`, `.rubocop.yml`, `.ruby-version`, `.tool-versions`,
 * `Gemfile.lock`, `Gemfile`), stopping at `stopAtDir`, `.git` root, or
 * filesystem root.
 */
export function findProjectRoot(
  filePath: string,
  stopAtDir?: string
): string {
  const canonicalInput = canonicalizePath(filePath);
  let startDir: string;
  try {
    startDir =
      existsSync(canonicalInput) && statSync(canonicalInput).isDirectory()
        ? canonicalInput
        : path.dirname(canonicalInput);
  } catch {
    startDir = path.dirname(canonicalInput);
  }

  let current = startDir;
  const stopKey = stopAtDir ? normalizePathKey(stopAtDir) : null;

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

  return stopAtDir ? canonicalizePath(stopAtDir) : startDir;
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
  strictConfig = false,
  onError?: (msg: string) => void,
  ignoreInheritBasenames?: readonly string[],
  fallbackRoot?: string
): {
  parsed: Record<string, unknown> | null;
  fallbackRubyVersion: RubyVersion | null;
  fallbackRailsVersion: RailsVersion | null;
  configFile: string | null;
  configDir: string;
  loadedConfigPaths: Set<string>;
} {
  const canonicalWorkspaceRoot = canonicalizePath(workspaceRoot);
  let rootYaml: string;
  let configDir: string;
  if (explicitConfigPath && explicitConfigPath.trim().length > 0) {
    rootYaml = resolveConfigFileInDir(workspaceRoot, explicitConfigPath);
    const yamlDir = canonicalizePath(path.dirname(rootYaml));
    configDir = isPathInside(yamlDir, canonicalWorkspaceRoot)
      ? canonicalWorkspaceRoot
      : yamlDir;
  } else {
    const discovered = findConfigFile(workspaceRoot, fallbackRoot);
    if (discovered) {
      rootYaml = discovered;
      configDir = canonicalizePath(path.dirname(discovered));
    } else {
      rootYaml = resolveConfigFileInDir(workspaceRoot);
      configDir = canonicalWorkspaceRoot;
    }
  }

  const ignoreSet =
    ignoreInheritBasenames && ignoreInheritBasenames.length > 0
      ? new Set(ignoreInheritBasenames)
      : undefined;
  let allowedRoot = configDir;
  if (fallbackRoot) {
    const canonicalFallback = canonicalizePath(fallbackRoot);
    if (isPathInside(configDir, canonicalFallback)) {
      allowedRoot = canonicalFallback;
    }
  }
  const loadedConfigPaths = new Set<string>();
  const loaded = loadRubocopYamlRecursive(
    rootYaml,
    configDir,
    allowedRoot,
    new Set<string>(),
    loadedConfigPaths,
    onWarning,
    strictConfig,
    onError,
    ignoreSet,
    0
  );
  return {
    parsed: loaded.parsed,
    fallbackRubyVersion: loaded.fallbackRubyVersion,
    fallbackRailsVersion: loaded.fallbackRailsVersion,
    configFile: existsSync(rootYaml) ? canonicalizePath(rootYaml) : null,
    configDir,
    loadedConfigPaths,
  };
}

function parseRubyVersionFileText(content: string): RubyVersion | null {
  const firstLine = content
    .split(/\r?\n/)
    .map((l) => l.replace(/#.*$/, "").trim())
    .find((line) => line.length > 0);
  return parseRubyVersionParts(firstLine);
}

function parseToolVersionsRubyVersionText(content: string): RubyVersion | null {
  for (const line of content.split(/\r?\n/)) {
    const cleaned = line.replace(/#.*$/, "").trim();
    if (!cleaned) continue;
    const match = cleaned.match(/^ruby\s+(\S+)/);
    if (match?.[1]) {
      const parsed = parseRubyVersionParts(match[1]);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

function parseGemfileLockRubyVersionText(content: string): RubyVersion | null {
  let inRubySection = false;
  for (const rawLine of content.split(/\r?\n/)) {
    if (
      rawLine.length > 0 &&
      !rawLine.startsWith(" ") &&
      !rawLine.startsWith("\t")
    ) {
      inRubySection = rawLine.trim() === "RUBY VERSION";
      continue;
    }
    if (!inRubySection) continue;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    return parseRubyVersionParts(trimmed);
  }
  return null;
}

const GEMFILE_RUBY_DIRECTIVE_RE =
  /^ruby(?:\s+|\s*\(\s*)["']([^"']+)["']/;

function parseGemfileRubyVersionText(content: string): RubyVersion | null {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(GEMFILE_RUBY_DIRECTIVE_RE);
    if (!match?.[1]) continue;
    const constraint = match[1].trim();
    // Accept only pinned or pessimistic constraints (`3.2.2`, `= 3.2.2`, `~> 3.2.0`),
    // ignoring open-ended ranges like `>= 3.0` or `< 4.0`.
    const verMatch = constraint.match(GEMFILE_PINNED_VERSION_RE);
    if (!verMatch) continue;
    const major = Number.parseInt(verMatch[1]!, 10);
    const minor = Number.parseInt(verMatch[2]!, 10);
    if (major === 0 && minor === 0) continue;
    return { major, minor };
  }
  return null;
}

function readCachedRubyVersionFile(
  filePath: string,
  parser: (content: string) => RubyVersion | null
): RubyVersion | null {
  const cacheKey = normalizePathKey(filePath);
  let stats;
  try {
    stats = statSync(filePath);
  } catch {
    rubyVersionFileCache.delete(cacheKey);
    return null;
  }
  if (!stats.isFile()) {
    rubyVersionFileCache.delete(cacheKey);
    return null;
  }

  const cached = rubyVersionFileCache.get(cacheKey);
  if (
    cached &&
    cached.mtimeMs === stats.mtimeMs &&
    cached.size === stats.size
  ) {
    return cached.version;
  }

  const content = safeReadFile(filePath);
  const version = content ? parser(content) : null;
  rubyVersionFileCache.set(cacheKey, {
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    version,
  });
  return version;
}

function readRubyVersionFile(workspaceRoot: string): RubyVersion | null {
  return readCachedRubyVersionFile(
    path.join(workspaceRoot, ".ruby-version"),
    parseRubyVersionFileText
  );
}

function readToolVersionsRubyVersion(workspaceRoot: string): RubyVersion | null {
  return readCachedRubyVersionFile(
    path.join(workspaceRoot, ".tool-versions"),
    parseToolVersionsRubyVersionText
  );
}

function readGemfileLockRubyVersion(workspaceRoot: string): RubyVersion | null {
  return readCachedRubyVersionFile(
    path.join(workspaceRoot, "Gemfile.lock"),
    parseGemfileLockRubyVersionText
  );
}

function readGemfileRubyVersion(workspaceRoot: string): RubyVersion | null {
  return readCachedRubyVersionFile(
    path.join(workspaceRoot, "Gemfile"),
    parseGemfileRubyVersionText
  );
}

function readFilesRubyVersionWithSourceInDir(dir: string): {
  version: RubyVersion | null;
  source: string;
} {
  const fromRubyVersion = readRubyVersionFile(dir);
  if (fromRubyVersion !== null) {
    return { version: fromRubyVersion, source: ".ruby-version" };
  }

  const fromToolVersions = readToolVersionsRubyVersion(dir);
  if (fromToolVersions !== null) {
    return { version: fromToolVersions, source: ".tool-versions" };
  }

  const fromGemfileLock = readGemfileLockRubyVersion(dir);
  if (fromGemfileLock !== null) {
    return { version: fromGemfileLock, source: "Gemfile.lock (RUBY VERSION)" };
  }

  const fromGemfile = readGemfileRubyVersion(dir);
  if (fromGemfile !== null) {
    return { version: fromGemfile, source: "Gemfile" };
  }

  return { version: null, source: "unknown (default)" };
}

function extractYamlTargetRubyVersion(
  rubocop: Record<string, unknown> | null | undefined
): RubyVersion | null {
  if (!rubocop) return null;
  const allCops = rubocop["AllCops"];
  if (allCops && typeof allCops === "object" && !Array.isArray(allCops)) {
    const target = (allCops as Record<string, unknown>)["TargetRubyVersion"];
    if (typeof target === "string" || typeof target === "number") {
      const parsed = parseRubyVersionParts(target);
      if (parsed !== null) return parsed;
    }
  }
  const topTarget = rubocop["TargetRubyVersion"];
  if (typeof topTarget === "string" || typeof topTarget === "number") {
    const parsed = parseRubyVersionParts(topTarget);
    if (parsed !== null) return parsed;
  }
  return null;
}

const GEMFILE_LOCK_RAILS_SPEC_RE =
  /^    (rails|activerecord|railties) \((\d+)\.(\d+)(?:\.[^)]*)?\)$/;

const GEMFILE_RAILS_GEM_RE =
  /^gem(?:\s+|\s*\(\s*)["'](rails|activerecord|railties)["']\s*,\s*["']([^"']+)["']/;

const GEMFILE_PINNED_VERSION_RE =
  /^(?:=\s*|~>\s*)?(\d+)\.(\d+)(?:\.[0-9a-zA-Z.-]*)?$/;

function parseGemfileLockRailsVersionText(content: string): RailsVersion | null {
  const found = new Map<"rails" | "activerecord" | "railties", RailsVersion>();
  let inGemSection = false;
  let inSpecs = false;

  for (const rawLine of content.split(/\r?\n/)) {
    if (rawLine.length > 0 && !rawLine.startsWith(" ") && !rawLine.startsWith("\t")) {
      inGemSection = rawLine.trim() === "GEM";
      inSpecs = false;
      continue;
    }
    if (!inGemSection) continue;
    if (rawLine === "  specs:") {
      inSpecs = true;
      continue;
    }
    if (/^  \S/.test(rawLine)) {
      inSpecs = false;
      continue;
    }
    if (!inSpecs) continue;

    const match = rawLine.match(GEMFILE_LOCK_RAILS_SPEC_RE);
    if (!match) continue;
    const gemName = match[1] as "rails" | "activerecord" | "railties";
    if (!found.has(gemName)) {
      found.set(gemName, {
        major: Number.parseInt(match[2]!, 10),
        minor: Number.parseInt(match[3]!, 10),
      });
    }
  }

  return found.get("rails") ?? found.get("activerecord") ?? found.get("railties") ?? null;
}

function parseGemfileRailsVersionText(content: string): RailsVersion | null {
  const found = new Map<"rails" | "activerecord" | "railties", RailsVersion>();

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(GEMFILE_RAILS_GEM_RE);
    if (!match) continue;
    const gemName = match[1] as "rails" | "activerecord" | "railties";
    const constraint = match[2]!.trim();
    const verMatch = constraint.match(GEMFILE_PINNED_VERSION_RE);
    if (!verMatch) continue;
    if (!found.has(gemName)) {
      found.set(gemName, {
        major: Number.parseInt(verMatch[1]!, 10),
        minor: Number.parseInt(verMatch[2]!, 10),
      });
    }
  }

  return found.get("rails") ?? found.get("activerecord") ?? found.get("railties") ?? null;
}

function readCachedRailsVersionFile(
  filePath: string,
  parser: (content: string) => RailsVersion | null
): RailsVersion | null {
  const cacheKey = normalizePathKey(filePath);
  let stats;
  try {
    stats = statSync(filePath);
  } catch {
    railsVersionFileCache.delete(cacheKey);
    return null;
  }
  if (!stats.isFile()) {
    railsVersionFileCache.delete(cacheKey);
    return null;
  }

  const cached = railsVersionFileCache.get(cacheKey);
  if (
    cached &&
    cached.mtimeMs === stats.mtimeMs &&
    cached.size === stats.size
  ) {
    return cached.version;
  }

  const content = safeReadFile(filePath);
  const version = content ? parser(content) : null;
  railsVersionFileCache.set(cacheKey, {
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    version,
  });
  return version;
}

function readGemfileLockRailsVersion(workspaceRoot: string): RailsVersion | null {
  return readCachedRailsVersionFile(
    path.join(workspaceRoot, "Gemfile.lock"),
    parseGemfileLockRailsVersionText
  );
}

function readGemfileRailsVersion(workspaceRoot: string): RailsVersion | null {
  return readCachedRailsVersionFile(
    path.join(workspaceRoot, "Gemfile"),
    parseGemfileRailsVersionText
  );
}

function readFilesRailsVersionWithSourceInDir(dir: string): {
  version: RailsVersion | null;
  source: string;
} {
  const fromLock = readGemfileLockRailsVersion(dir);
  if (fromLock !== null) {
    return { version: fromLock, source: "Gemfile.lock" };
  }
  const fromGemfile = readGemfileRailsVersion(dir);
  if (fromGemfile !== null) {
    return { version: fromGemfile, source: "Gemfile" };
  }
  return { version: null, source: "unknown (default)" };
}

function extractYamlTargetRailsVersion(
  rubocop: Record<string, unknown> | null | undefined
): RailsVersion | null {
  if (!rubocop) return null;
  const allCops = rubocop["AllCops"];
  if (allCops && typeof allCops === "object" && !Array.isArray(allCops)) {
    const target = (allCops as Record<string, unknown>)["TargetRailsVersion"];
    if (typeof target === "string" || typeof target === "number") {
      const parsed = parseRailsVersion(target);
      if (parsed !== null) return parsed;
    }
  }
  const topTarget = rubocop["TargetRailsVersion"];
  if (typeof topTarget === "string" || typeof topTarget === "number") {
    const parsed = parseRailsVersion(topTarget);
    if (parsed !== null) return parsed;
  }
  return null;
}

function formatConfigSourceLabel(
  workspaceRoot: string,
  configFile: string | null | undefined,
  keyName: "TargetRubyVersion" | "TargetRailsVersion"
): string {
  if (!configFile) return `.prismcop.yml (${keyName})`;
  const rel = computeRelativePath(workspaceRoot, configFile);
  const label = rel && !rel.startsWith("..") ? rel : path.basename(configFile);
  return `${label} (${keyName})`;
}

function resolveTargetRailsVersionWithSource(
  workspaceRoot: string,
  settingsOverride?: string | number | RailsVersion | null,
  parsedRubocop?: Record<string, unknown> | null,
  fallbackRoot?: string,
  fallbackRailsFromYaml?: RailsVersion | null,
  configFile?: string | null
): { version: RailsVersion | null; source: string } {
  const fromSetting = parseRailsVersion(settingsOverride);
  if (fromSetting !== null) {
    return { version: fromSetting, source: "CLI / Setting override" };
  }

  let yamlFallback = fallbackRailsFromYaml ?? null;
  let activeConfigFile = configFile;
  let rubocop = parsedRubocop;
  if (rubocop === undefined) {
    const loaded = parseRubocopYaml(workspaceRoot);
    rubocop = loaded.parsed;
    yamlFallback = loaded.fallbackRailsVersion;
    activeConfigFile = loaded.configFile;
  }

  const fromRubocop = extractYamlTargetRailsVersion(rubocop);
  if (fromRubocop !== null) {
    return {
      version: fromRubocop,
      source: formatConfigSourceLabel(
        workspaceRoot,
        activeConfigFile,
        "TargetRailsVersion"
      ),
    };
  }
  if (!rubocop && yamlFallback !== null) {
    return { version: yamlFallback, source: "broken-YAML fallback" };
  }

  const fromRootFiles = readFilesRailsVersionWithSourceInDir(workspaceRoot);
  if (fromRootFiles.version !== null) return fromRootFiles;

  if (
    fallbackRoot &&
    normalizePathKey(fallbackRoot) !== normalizePathKey(workspaceRoot)
  ) {
    const parentLoaded = parseRubocopYaml(fallbackRoot);
    const fromParentRubocop = extractYamlTargetRailsVersion(parentLoaded.parsed);
    if (fromParentRubocop !== null) {
      return {
        version: fromParentRubocop,
        source: formatConfigSourceLabel(
          workspaceRoot,
          parentLoaded.configFile,
          "TargetRailsVersion"
        ),
      };
    }
    const fromFallbackFiles = readFilesRailsVersionWithSourceInDir(fallbackRoot);
    if (fromFallbackFiles.version !== null) return fromFallbackFiles;
  }

  return { version: null, source: "unknown (default)" };
}

/**
 * Resolves TargetRailsVersion as `{ major, minor }` in priority order:
 * 1. Explicit setting / CLI override (`targetRailsVersion`)
 * 2. `.prismcop.yml` / `.rubocop.yml` -> `AllCops.TargetRailsVersion`
 * 3. `Gemfile.lock` `GEM -> specs:` (`rails` -> `activerecord` -> `railties`)
 * 4. `Gemfile` pinned constraints (`rails` -> `activerecord` -> `railties`)
 * 5. Optional parent fallback root
 * Returns `null` when no Rails version can be detected.
 */
export function resolveTargetRailsVersionParts(
  workspaceRoot: string,
  settingsOverride?: string | number | RailsVersion | null,
  parsedRubocop?: Record<string, unknown> | null,
  fallbackRoot?: string,
  fallbackRailsFromYaml?: RailsVersion | null
): RailsVersion | null {
  return resolveTargetRailsVersionWithSource(
    workspaceRoot,
    settingsOverride,
    parsedRubocop,
    fallbackRoot,
    fallbackRailsFromYaml
  ).version;
}

/**
 * Resolves TargetRailsVersion (`3.2` through `8.x`) as a numeric shorthand.
 */
export function resolveTargetRailsVersion(
  workspaceRoot: string,
  settingsOverride?: string | number | null,
  parsedRubocop?: Record<string, unknown> | null,
  fallbackRoot?: string
): number | null {
  const parts = resolveTargetRailsVersionParts(
    workspaceRoot,
    settingsOverride,
    parsedRubocop,
    fallbackRoot
  );
  return parts ? railsVersionToNumber(parts) : null;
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

function resolveTargetRubyVersionWithSource(
  workspaceRoot: string,
  settingsOverride?: string | number | RubyVersion | null,
  parsedRubocop?: Record<string, unknown> | null,
  fallbackRubyFromYaml?: number | RubyVersion | null,
  fallbackRoot?: string,
  configFile?: string | null
): { version: RubyVersion | null; source: string } {
  // 1. Explicit VS Code setting / CLI override
  const fromSetting = parseRubyVersionParts(settingsOverride);
  if (fromSetting !== null) {
    return { version: fromSetting, source: "CLI / Setting override" };
  }

  // 2. .prismcop.yml / .rubocop.yml -> AllCops.TargetRubyVersion / TargetRubyVersion
  let yamlFallback = parseRubyVersionParts(fallbackRubyFromYaml);
  let activeConfigFile = configFile;
  let rubocop = parsedRubocop;
  if (rubocop === undefined) {
    const loaded = parseRubocopYaml(workspaceRoot);
    rubocop = loaded.parsed;
    yamlFallback = parseRubyVersionParts(loaded.fallbackRubyVersion);
    activeConfigFile = loaded.configFile;
  }

  const fromRubocop = extractYamlTargetRubyVersion(rubocop);
  if (fromRubocop !== null) {
    return {
      version: fromRubocop,
      source: formatConfigSourceLabel(
        workspaceRoot,
        activeConfigFile,
        "TargetRubyVersion"
      ),
    };
  }
  if (!rubocop && yamlFallback !== null) {
    return { version: yamlFallback, source: "broken-YAML fallback" };
  }

  // 3 & 4. .ruby-version, .tool-versions, Gemfile.lock, Gemfile in workspaceRoot
  const fromRootFiles = readFilesRubyVersionWithSourceInDir(workspaceRoot);
  if (fromRootFiles.version !== null) return fromRootFiles;

  // Optional parent workspace root fallback (e.g. monorepo sub-package `.rubocop.yml`)
  if (
    fallbackRoot &&
    normalizePathKey(fallbackRoot) !== normalizePathKey(workspaceRoot)
  ) {
    const parentRubocop = parseRubocopYaml(fallbackRoot);
    const fromParentRubocop = extractYamlTargetRubyVersion(parentRubocop.parsed);
    if (fromParentRubocop !== null) {
      return {
        version: fromParentRubocop,
        source: formatConfigSourceLabel(
          workspaceRoot,
          parentRubocop.configFile,
          "TargetRubyVersion"
        ),
      };
    }
    const fromFallbackFiles = readFilesRubyVersionWithSourceInDir(fallbackRoot);
    if (fromFallbackFiles.version !== null) return fromFallbackFiles;
  }

  return { version: null, source: "unknown (default)" };
}

/**
 * Resolves TargetRubyVersion as `{ major, minor }` in strict priority order:
 * 1. Explicit VS Code setting / CLI override (`prismcop.targetRubyVersion`)
 * 2. `.prismcop.yml` / `.rubocop.yml` -> `AllCops.TargetRubyVersion` or top-level `TargetRubyVersion`
 * 3. `.ruby-version` / `.tool-versions`
 * 4. `Gemfile.lock` (`RUBY VERSION`) -> `Gemfile` pinned `ruby` directive
 * 5. Optional parent fallback root
 * Returns `null` when no Ruby version can be detected.
 */
export function resolveTargetRubyVersionParts(
  workspaceRoot: string,
  settingsOverride?: string | number | RubyVersion | null,
  parsedRubocop?: Record<string, unknown> | null,
  fallbackRubyFromYaml?: number | RubyVersion | null,
  fallbackRoot?: string
): RubyVersion | null {
  return resolveTargetRubyVersionWithSource(
    workspaceRoot,
    settingsOverride,
    parsedRubocop,
    fallbackRubyFromYaml,
    fallbackRoot
  ).version;
}

/**
 * Resolves TargetRubyVersion for a workspace root in strict priority order:
 * 1. Explicit VS Code setting (`prismcop.targetRubyVersion`)
 * 2. `.prismcop.yml` / `.rubocop.yml` -> `AllCops.TargetRubyVersion` / `TargetRubyVersion`
 * 3. `.ruby-version` / `.tool-versions`
 * 4. `Gemfile.lock` (`RUBY VERSION`) -> `Gemfile` (`ruby "x.y.z"`)
 * 5. Fallback: 3.3
 */
export function resolveTargetRubyVersion(
  workspaceRoot: string,
  settingsOverride?: string | number | null,
  parsedRubocop?: Record<string, unknown> | null,
  fallbackRubyFromYaml?: number | RubyVersion | null,
  fallbackRoot?: string
): number {
  const parts = resolveTargetRubyVersionParts(
    workspaceRoot,
    settingsOverride,
    parsedRubocop,
    fallbackRubyFromYaml,
    fallbackRoot
  );
  return parts ? rubyVersionToNumber(parts) : DEFAULT_TARGET_RUBY_VERSION;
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
      globs.push(normalizePosixPath(item.trim()));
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
    fallbackRailsVersion,
    configFile,
    configDir,
    loadedConfigPaths,
  } = parseRubocopYaml(
    workspaceRoot,
    options?.onWarning,
    options?.configPath,
    options?.strictConfig === true,
    options?.onError,
    options?.ignoreInheritBasenames,
    options?.fallbackRoot
  );
  const rubyResolved = resolveTargetRubyVersionWithSource(
    workspaceRoot,
    settingsOverride,
    rubocop,
    fallbackRubyVersion,
    options?.fallbackRoot,
    configFile
  );
  const targetRubyVersionParts = rubyResolved.version;
  const targetRubyVersionSource = rubyResolved.source;
  const targetRubyVersion = targetRubyVersionParts
    ? rubyVersionToNumber(targetRubyVersionParts)
    : DEFAULT_TARGET_RUBY_VERSION;
  const railsResolved = resolveTargetRailsVersionWithSource(
    workspaceRoot,
    options?.targetRailsVersion,
    rubocop,
    options?.fallbackRoot,
    fallbackRailsVersion,
    configFile
  );
  const targetRailsVersionParts = railsResolved.version;
  const targetRailsVersionSource = railsResolved.source;
  const targetRailsVersion = targetRailsVersionParts
    ? railsVersionToNumber(targetRailsVersionParts)
    : null;

  const loadedConfigFiles: string[] = [];
  const baseForDisplay = configFile ? path.dirname(configFile) : workspaceRoot;
  if (configFile) {
    loadedConfigFiles.push(
      computeRelativePath(workspaceRoot, configFile) || path.basename(configFile)
    );
  }
  const configFileKey = configFile ? normalizePathKey(configFile) : null;
  for (const loadedPath of loadedConfigPaths) {
    if (configFileKey && loadedPath === configFileKey) continue;
    if (!existsSync(loadedPath)) continue;
    const display =
      computeRelativePath(baseForDisplay, loadedPath) || path.basename(loadedPath);
    if (!loadedConfigFiles.includes(display)) {
      loadedConfigFiles.push(display);
    }
  }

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
    targetRubyVersionParts,
    targetRubyVersionSource,
    targetRailsVersion,
    targetRailsVersionParts,
    targetRailsVersionSource,
    excludePatterns,
    excludeRegexps,
    disabledRules,
    enabledRules,
    severityOverrides,
    copExcludePatterns,
    copIncludePatterns,
    copOptions,
    configDir,
    configFile,
    loadedConfigFiles,
    loadedConfigPaths,
  };
}

function matchesGlobPattern(relativePath: string, pattern: string): boolean {
  const normPath = normalizePosixPath(relativePath).replace(/^\.\//, "");
  const normPattern = normalizePosixPath(pattern);
  if (minimatch(normPath, normPattern, { dot: true })) {
    return true;
  }
  // Support RuboCop patterns without leading `**/` when matching bare filenames or subpaths
  if (
    !normPattern.includes("/") &&
    minimatch(path.posix.basename(normPath), normPattern, { dot: true })
  ) {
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
  const normalizedPath = normalizePosixPath(relativePath).replace(/^\.\//, "");
  if (!normalizedPath || normalizedPath.startsWith("..")) return false;

  const department = ruleCode.includes("/")
    ? ruleCode.slice(0, ruleCode.indexOf("/"))
    : ruleCode;

  const deptExcludes = config.copExcludePatterns?.get(department);
  if (
    deptExcludes &&
    deptExcludes.some((p) => matchesGlobPattern(normalizedPath, p))
  ) {
    return true;
  }

  const copExcludes = config.copExcludePatterns?.get(ruleCode);
  if (
    copExcludes &&
    copExcludes.some((p) => matchesGlobPattern(normalizedPath, p))
  ) {
    return true;
  }

  const copIncludes = config.copIncludePatterns?.get(ruleCode);
  if (copIncludes && copIncludes.length > 0) {
    if (!copIncludes.some((p) => matchesGlobPattern(normalizedPath, p))) {
      return true;
    }
    return false;
  }

  const defaultExcludes = ruleDefaults?.defaultExclude;
  if (
    defaultExcludes &&
    defaultExcludes.some((p) => matchesGlobPattern(normalizedPath, p))
  ) {
    return true;
  }

  const defaultIncludes = ruleDefaults?.defaultInclude;
  if (
    defaultIncludes &&
    defaultIncludes.length > 0 &&
    !defaultIncludes.some((p) => matchesGlobPattern(normalizedPath, p))
  ) {
    return true;
  }

  return false;
}
