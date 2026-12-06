import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CodeAction,
  type CodeActionKind,
  type Diagnostic,
  type Range,
} from "vscode-languageserver/node";
import {
  canonicalizePath,
  CONFIG_MARKER_FILES,
  DEFAULT_TARGET_RUBY_VERSION,
  isFileExcluded,
  loadWorkspaceConfig,
  normalizePathKey,
  parseRubyVersion,
} from "./config.js";
import { LintEngine } from "./engine.js";
import { FixerStore } from "./fixer.js";
import type { SourceMapper } from "./parser.js";
import { ALL_RULES } from "./rules/index.js";
import type { LintOffense, LintRule, WorkspaceConfig } from "./types.js";

export interface PrismCopSettings {
  enable: boolean;
  targetRubyVersion: string | number | null;
  fixAllIncludeUnsafe: boolean;
  configPath: string | null;
}

export interface WorkspaceManagerOptions {
  onWarning?: (message: string) => void;
  onRuleError?: (ruleCode: string, error: unknown) => void;
}

export interface LiveDocumentSnapshot {
  version: number;
  text: string;
}

export interface ComputedValidation {
  skipped: boolean;
  diagnostics: Diagnostic[];
  mapper?: SourceMapper;
  offenses?: LintOffense[];
}

const MAX_CONFIG_CACHE_ENTRIES = 128;

const WATCHED_CONFIG_BASENAMES = new Set([
  ".prismcop.yml",
  ".rubocop.yml",
  ".rubocop_todo.yml",
  ".ruby-version",
  ".tool-versions",
  "Gemfile",
  "Gemfile.lock",
]);

/**
 * Returns true if `uri` uses a non-`file:` virtual scheme (such as `untitled:`),
 * while treating Windows drive paths (`C:\...`) as file paths.
 */
export function isVirtualUri(uri: string): boolean {
  if (uri.startsWith("file://")) return false;
  if (/^[a-zA-Z]:[\\/]/.test(uri)) return false;
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri);
}

export function uriToFilePath(uri: string): string {
  if (uri.startsWith("file://")) {
    try {
      return fileURLToPath(uri);
    } catch {
      return decodeURIComponent(uri.slice("file://".length));
    }
  }
  return uri;
}

export function isWatchedConfigFile(uriOrPath: string): boolean {
  if (isVirtualUri(uriOrPath)) return false;
  const filePath = uriToFilePath(uriOrPath);
  return WATCHED_CONFIG_BASENAMES.has(path.basename(filePath));
}

function hasConfigMarker(dir: string): boolean {
  for (const marker of CONFIG_MARKER_FILES) {
    if (existsSync(path.join(dir, marker))) {
      return true;
    }
  }
  return false;
}

function toDiagnostics(
  mapper: SourceMapper,
  offenses: readonly LintOffense[]
): Diagnostic[] {
  return offenses.map((offense) => ({
    range: mapper.byteRangeToLspRange(offense.startOffset, offense.length),
    severity: offense.severity,
    code: offense.code,
    source: "PrismCop",
    message: offense.message,
  }));
}

/**
 * Coordinates multi-root WorkspaceConfig caching, upward config discovery,
 * symlink/case normalization, document linting, and versioned FixerStore CodeActions.
 */
export class WorkspaceManager {
  private readonly engine: LintEngine;
  private readonly fixerStore = new FixerStore();
  private readonly configCache = new Map<string, WorkspaceConfig>();
  private readonly folderSettings = new Map<string, PrismCopSettings>();
  private readonly onWarning?: (message: string) => void;
  private workspaceRoots: string[] = [];
  private settings: PrismCopSettings = {
    enable: true,
    targetRubyVersion: null,
    fixAllIncludeUnsafe: false,
    configPath: null,
  };

  constructor(
    rules: readonly LintRule[] = ALL_RULES,
    options?: WorkspaceManagerOptions
  ) {
    this.onWarning = options?.onWarning;
    this.engine = new LintEngine(rules, {
      onRuleError: options?.onRuleError,
    });
  }

  setWorkspaceFolders(urisOrPaths: readonly string[]): void {
    const roots = urisOrPaths
      .filter((u) => !isVirtualUri(u))
      .map((u) => canonicalizePath(uriToFilePath(u)))
      // Sort longest path first so nested workspace roots match most specifically
      .sort((a, b) => b.length - a.length);
    this.workspaceRoots = roots;
    this.configCache.clear();
  }

  getWorkspaceFolders(): readonly string[] {
    return this.workspaceRoots;
  }

  updateSettings(partial: Partial<PrismCopSettings>): void {
    this.settings = {
      enable: partial.enable ?? this.settings.enable,
      targetRubyVersion:
        partial.targetRubyVersion !== undefined
          ? partial.targetRubyVersion
          : this.settings.targetRubyVersion,
      fixAllIncludeUnsafe:
        partial.fixAllIncludeUnsafe ?? this.settings.fixAllIncludeUnsafe,
      configPath:
        partial.configPath !== undefined
          ? partial.configPath
          : this.settings.configPath,
    };
    this.configCache.clear();
  }

  setFolderSettings(
    folderUriOrPath: string,
    partial: Partial<PrismCopSettings>
  ): void {
    if (isVirtualUri(folderUriOrPath)) return;
    const key = normalizePathKey(uriToFilePath(folderUriOrPath));
    const base = this.folderSettings.get(key) ?? this.settings;
    this.folderSettings.set(key, {
      enable: partial.enable ?? base.enable,
      targetRubyVersion:
        partial.targetRubyVersion !== undefined
          ? partial.targetRubyVersion
          : base.targetRubyVersion,
      fixAllIncludeUnsafe:
        partial.fixAllIncludeUnsafe ?? base.fixAllIncludeUnsafe,
      configPath:
        partial.configPath !== undefined ? partial.configPath : base.configPath,
    });
    this.configCache.clear();
  }

  clearFolderSettings(): void {
    this.folderSettings.clear();
    this.configCache.clear();
  }

  getSettings(uriOrPath?: string): PrismCopSettings {
    if (uriOrPath && !isVirtualUri(uriOrPath)) {
      const filePath = uriToFilePath(uriOrPath);
      const enclosing = this.resolveEnclosingWorkspaceRoot(filePath);
      if (enclosing) {
        const scoped = this.folderSettings.get(normalizePathKey(enclosing));
        if (scoped) {
          return { ...scoped };
        }
      }
    }
    return { ...this.settings };
  }

  resolveEnclosingWorkspaceRoot(filePath: string): string | undefined {
    const fileKey = normalizePathKey(filePath);
    for (const root of this.workspaceRoots) {
      const rootKey = normalizePathKey(root);
      const prefix = rootKey.endsWith(path.sep)
        ? rootKey
        : rootKey + path.sep;
      if (fileKey === rootKey || fileKey.startsWith(prefix)) {
        return root;
      }
    }
    return undefined;
  }

  /**
   * Walks upward from `filePath`'s directory to find the nearest directory
   * containing `.rubocop.yml`, `.ruby-version`, `.tool-versions`, `Gemfile.lock`,
   * or `Gemfile` (stopping at the enclosing workspace folder if present, or at
   * the filesystem root for standalone files).
   */
  resolveWorkspaceRoot(filePath: string): string {
    const canonicalFile = canonicalizePath(filePath);
    const enclosing = this.resolveEnclosingWorkspaceRoot(canonicalFile);
    const stopKey = enclosing ? normalizePathKey(enclosing) : null;

    let current = path.dirname(canonicalFile);
    while (true) {
      if (hasConfigMarker(current)) {
        return current;
      }
      if (stopKey !== null && normalizePathKey(current) === stopKey) {
        return enclosing!;
      }
      if (existsSync(path.join(current, ".git"))) {
        return enclosing ?? current;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }

    return enclosing ?? path.dirname(canonicalFile);
  }

  getConfig(
    workspaceRoot: string,
    enclosingWorkspaceRoot?: string,
    settingsOverride?: string | number | null,
    configPath?: string | null
  ): WorkspaceConfig {
    const rootKey = normalizePathKey(workspaceRoot);
    const effectiveOverride =
      settingsOverride !== undefined
        ? settingsOverride
        : this.settings.targetRubyVersion;
    const effectiveConfigPath =
      configPath !== undefined ? configPath : this.settings.configPath;
    const cacheKey = `${rootKey}::${String(effectiveOverride ?? "")}::${String(effectiveConfigPath ?? "")}`;

    const cached = this.configCache.get(cacheKey);
    if (cached) return cached;

    const loaded = loadWorkspaceConfig(workspaceRoot, effectiveOverride, {
      fallbackRoot: enclosingWorkspaceRoot,
      configPath: effectiveConfigPath,
      onWarning: this.onWarning,
    });

    if (this.configCache.size >= MAX_CONFIG_CACHE_ENTRIES) {
      const oldestKey = this.configCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.configCache.delete(oldestKey);
      }
    }
    this.configCache.set(cacheKey, loaded);
    return loaded;
  }

  private buildVirtualDocumentConfig(
    settingsOverride: string | number | null
  ): WorkspaceConfig {
    return {
      targetRubyVersion:
        parseRubyVersion(settingsOverride) ?? DEFAULT_TARGET_RUBY_VERSION,
      excludePatterns: [],
      disabledRules: new Set<string>(),
      severityOverrides: new Map(),
    };
  }

  /**
   * Invalidates cached WorkspaceConfig for a specific changed file/folder,
   * or clears the entire cache when no target is provided.
   */
  invalidateConfigForUri(uriOrPath?: string): void {
    if (!uriOrPath || isVirtualUri(uriOrPath)) {
      this.configCache.clear();
      return;
    }
    const filePath = canonicalizePath(uriToFilePath(uriOrPath));
    const changedDirKey = normalizePathKey(path.dirname(filePath));
    const resolvedRootKey = normalizePathKey(this.resolveWorkspaceRoot(filePath));

    for (const key of [...this.configCache.keys()]) {
      const cachedDirKey = key.split("::")[0]!;
      const prefix = changedDirKey.endsWith(path.sep)
        ? changedDirKey
        : changedDirKey + path.sep;
      if (
        cachedDirKey === changedDirKey ||
        cachedDirKey === resolvedRootKey ||
        cachedDirKey.startsWith(prefix)
      ) {
        this.configCache.delete(key);
      }
    }
  }

  hasCachedConfig(workspaceRoot: string): boolean {
    const targetKey = normalizePathKey(workspaceRoot);
    for (const key of this.configCache.keys()) {
      if (key.split("::")[0] === targetKey) {
        return true;
      }
    }
    return false;
  }

  hasDocumentVersion(uri: string, version: number): boolean {
    return this.fixerStore.hasVersion(uri, version);
  }

  hasStoredFixes(uri: string): boolean {
    return this.fixerStore.has(uri);
  }

  private prepareDocumentContext(uri: string): {
    effectiveSettings: PrismCopSettings;
    filePath: string;
    workspaceRoot: string | undefined;
    config: WorkspaceConfig;
    excluded: boolean;
  } {
    if (isVirtualUri(uri)) {
      const effectiveSettings = this.getSettings();
      return {
        effectiveSettings,
        filePath: uri.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:/, "") || "Untitled.rb",
        workspaceRoot: undefined,
        config: this.buildVirtualDocumentConfig(
          effectiveSettings.targetRubyVersion
        ),
        excluded: false,
      };
    }

    const rawPath = uriToFilePath(uri);
    const canonicalFile = canonicalizePath(rawPath);
    const enclosing = this.resolveEnclosingWorkspaceRoot(canonicalFile);
    const effectiveSettings = this.getSettings(uri);
    const workspaceRoot = this.resolveWorkspaceRoot(canonicalFile);
    const config = this.getConfig(
      workspaceRoot,
      enclosing,
      effectiveSettings.targetRubyVersion,
      effectiveSettings.configPath
    );
    const excluded = isFileExcluded(canonicalFile, workspaceRoot, config);

    return {
      effectiveSettings,
      filePath: canonicalFile,
      workspaceRoot,
      config,
      excluded,
    };
  }

  /**
   * Computes lint results without mutating `FixerStore` yet, allowing the LSP
   * server to verify that the document is still open and at the same version
   * after async WASM initialization before committing results.
   */
  async lintDocument(uri: string, text: string): Promise<ComputedValidation> {
    const { effectiveSettings, filePath, workspaceRoot, config, excluded } =
      this.prepareDocumentContext(uri);

    if (!effectiveSettings.enable || excluded) {
      return { skipped: true, diagnostics: [] };
    }

    const { offenses, parsed } = await this.engine.lint(
      text,
      filePath,
      config,
      workspaceRoot
    );
    return {
      skipped: false,
      diagnostics: toDiagnostics(parsed.mapper, offenses),
      mapper: parsed.mapper,
      offenses,
    };
  }

  commitValidation(
    uri: string,
    version: number,
    computed: ComputedValidation
  ): Diagnostic[] {
    if (computed.skipped || !computed.mapper || !computed.offenses) {
      this.fixerStore.delete(uri);
      return [];
    }
    this.fixerStore.set(uri, version, computed.mapper, computed.offenses);
    return computed.diagnostics;
  }

  async validateDocument(
    uri: string,
    text: string,
    version = 1
  ): Promise<Diagnostic[]> {
    try {
      const computed = await this.lintDocument(uri, text);
      return this.commitValidation(uri, version, computed);
    } catch (err) {
      this.fixerStore.delete(uri);
      throw err;
    }
  }

  /**
   * Synchronously validates and updates `FixerStore` for `version` when Prism
   * WASM is already initialized. Returns `null` only if WASM has not loaded yet.
   */
  validateDocumentSync(
    uri: string,
    text: string,
    version = 1
  ): Diagnostic[] | null {
    try {
      const { effectiveSettings, filePath, workspaceRoot, config, excluded } =
        this.prepareDocumentContext(uri);

      if (!effectiveSettings.enable || excluded) {
        this.fixerStore.delete(uri);
        return [];
      }

      const syncResult = this.engine.lintSync(
        text,
        filePath,
        config,
        workspaceRoot
      );
      if (!syncResult) {
        return null;
      }

      this.fixerStore.set(
        uri,
        version,
        syncResult.parsed.mapper,
        syncResult.offenses
      );
      return toDiagnostics(syncResult.parsed.mapper, syncResult.offenses);
    } catch (err) {
      this.fixerStore.delete(uri);
      throw err;
    }
  }

  clearDocument(uri: string): void {
    this.fixerStore.delete(uri);
  }

  getCodeActions(
    uri: string,
    range: Range,
    only?: readonly CodeActionKind[],
    liveDoc?: LiveDocumentSnapshot
  ): CodeAction[] {
    const effectiveSettings = this.getSettings(uri);
    if (!effectiveSettings.enable) {
      this.fixerStore.delete(uri);
      return [];
    }

    if (liveDoc && !this.fixerStore.hasVersion(uri, liveDoc.version)) {
      try {
        const synced = this.validateDocumentSync(
          uri,
          liveDoc.text,
          liveDoc.version
        );
        if (synced === null) {
          // WASM not initialized yet; never return stale edits from an older version
          return [];
        }
      } catch {
        this.fixerStore.delete(uri);
        return [];
      }
    }

    const actions = this.fixerStore.buildCodeActions(uri, range, {
      includeUnsafeFixAll: effectiveSettings.fixAllIncludeUnsafe,
    });
    if (!only || only.length === 0) {
      return actions;
    }
    return actions.filter((action) => {
      if (!action.kind) return false;
      return only.some(
        (requested) =>
          action.kind === requested || action.kind!.startsWith(`${requested}.`)
      );
    });
  }
}
