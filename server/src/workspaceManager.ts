import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pkg from "../../package.json";
import {
  type CodeAction,
  CodeActionKind,
  type Diagnostic,
  type DocumentSymbol,
  FileChangeType,
  type Hover,
  type Location,
  type LocationLink,
  type Position,
  type Range,
  TextEdit,
  type WorkspaceEdit,
  type WorkspaceSymbol,
} from "vscode-languageserver/node";
import {
  canonicalizePath,
  computeRelativePath,
  CONFIG_MARKER_FILES,
  DEFAULT_TARGET_RUBY_VERSION,
  findProjectRoot,
  isFileExcluded,
  isNonRubyTemplateFile,
  isPathInside,
  isRailsContext,
  loadWorkspaceConfig,
  normalizePathKey,
  normalizePosixPath,
  parseRailsVersion,
  parseRubyVersionParts,
  railsVersionToNumber,
  rubyVersionToNumber,
} from "./config.js";
import { isRuleActive, LintEngine } from "./engine.js";
import {
  applyFixes,
  FixerStore,
  selectNonOverlappingFixes,
} from "./fixer.js";
import { INDEX_CACHE_SCHEMA_VERSION } from "./navigation/diskCache.js";
import {
  extractClassSchemaFlagsFromSource,
  extractLeadingDocComment,
  extractSourcePreview,
  parseDelegateMetadataFromText,
} from "./navigation/extractor.js";
import {
  buildDefinitionLinks,
  buildHover,
  type HoverSchemaCard,
  searchWorkspaceSymbols,
} from "./navigation/providers.js";
import { findSymbolReferences } from "./navigation/references.js";
import { prepareRenameSymbol, renameSymbol } from "./navigation/rename.js";
import {
  resolveDelegateTarget,
  resolveModelSchemaCard,
  resolveSymbolAtPosition,
} from "./navigation/resolver.js";
import { isRailsRouteFile } from "./navigation/routesParser.js";
import {
  type ProjectSymbolIndex,
  type SymbolIndexSchedulerOptions,
  WorkspaceSymbolIndexManager,
} from "./navigation/symbolIndex.js";
import {
  DEFAULT_NAVIGATION_INDEX_TESTS,
  DEFAULT_NAVIGATION_MAX_FILES,
  type IndexedSymbol,
} from "./navigation/types.js";
import {
  parseRuby,
  parseRubySync,
  type ParsedRubyDocument,
  type SourceMapper,
} from "./parser.js";
import { getFlipIfUnlessAction } from "./refactor/flipIfUnless.js";
import { getToggleBlockStyleAction } from "./refactor/toggleBlockStyle.js";
import { getToggleGuardClauseAction } from "./refactor/toggleGuardClause.js";
import {
  generateTodoBaseline,
  type GenerateTodoResult,
} from "./todoGenerator.js";
import { ALL_RULES, getRuleDocUrl } from "./rules/index.js";
import { buildDocumentSymbols } from "./symbols.js";
import type { LintOffense, LintRule, WorkspaceConfig } from "./types.js";

export interface PrismCopSettings {
  enable: boolean;
  autocorrect: boolean;
  safeAutocorrect: boolean;
  lintMode: boolean;
  targetRubyVersion: string | number | null;
  targetRailsVersion?: string | number | null;
  fixAllIncludeUnsafe: boolean;
  configPath: string | null;
  navigationEnabled: boolean;
  navigationHoverEnabled: boolean;
  navigationMaxFiles: number;
  navigationIndexTests: boolean;
}

export interface EffectiveConfigReport {
  prismcopVersion: string;
  workspaceRoot: string;
  configFile: string | null;
  loadedConfigFiles: string[];
  targetRubyVersion: string;
  targetRubyVersionSource: string;
  targetRailsVersion: string;
  targetRailsVersionSource: string;
  railsContext: boolean;
  activeCopCount: number;
  totalCopCount: number;
  lintMode: boolean;
  indexStats: {
    schemaVersion: number;
    indexedFiles: number;
    symbols: number;
    schemaTables: number;
    routes: number;
    loaded: boolean;
  };
  formatted: string;
}

const MAX_FORMAT_PASSES = 10;

export interface WorkspaceManagerOptions {
  onWarning?: (message: string) => void;
  onRuleError?: (ruleCode: string, error: unknown) => void;
  symbolIndexOptions?: SymbolIndexSchedulerOptions;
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
  parsed?: ParsedRubyDocument;
}

const MAX_CONFIG_CACHE_ENTRIES = 128;

const WATCHED_CONFIG_BASENAMES = new Set([
  ".prismcop.yml",
  ".prismcop_todo.yml",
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
      const converted = fileURLToPath(uri);
      // On POSIX hosts, fileURLToPath("file:///C:/...") yields "/C:/..."
      if (process.platform !== "win32" && /^\/[a-zA-Z]:\//.test(converted)) {
        return converted.slice(1);
      }
      return converted;
    } catch {
      const decoded = decodeURIComponent(uri.slice("file://".length));
      if (/^\/[a-zA-Z]:\//.test(decoded)) {
        return decoded.slice(1);
      }
      return decoded;
    }
  }
  return uri;
}

export function isWatchedConfigFile(uriOrPath: string): boolean {
  if (isVirtualUri(uriOrPath)) return false;
  const filePath = uriToFilePath(uriOrPath);
  const base = path.posix.basename(filePath.replace(/\\/g, "/"));
  if (WATCHED_CONFIG_BASENAMES.has(base)) return true;
  return /^\.(?:prismcop|rubocop)[^/\\]*\.ya?ml$/i.test(base);
}

function toDiagnostics(
  mapper: SourceMapper,
  offenses: readonly LintOffense[]
): Diagnostic[] {
  return offenses.map((offense) => {
    const docUrl = getRuleDocUrl(offense.code);
    return {
      range: mapper.byteRangeToLspRange(offense.startOffset, offense.length),
      severity: offense.severity,
      code: offense.code,
      ...(docUrl ? { codeDescription: { href: docUrl } } : {}),
      source: "PrismCop",
      message: offense.message,
    };
  });
}

/**
 * Coordinates multi-root WorkspaceConfig caching, upward config discovery,
 * symlink/case normalization, document linting, and versioned FixerStore CodeActions.
 */
export class WorkspaceManager {
  private readonly engine: LintEngine;
  private readonly fixerStore = new FixerStore();
  private readonly symbolIndex: WorkspaceSymbolIndexManager;
  private readonly parsedDocs = new Map<
    string,
    { version: number; parsed: ParsedRubyDocument }
  >();
  private readonly configCache = new Map<string, WorkspaceConfig>();
  private readonly folderSettings = new Map<string, PrismCopSettings>();
  private readonly onWarning?: (message: string) => void;
  private workspaceRoots: string[] = [];
  private settings: PrismCopSettings = {
    enable: true,
    autocorrect: true,
    safeAutocorrect: true,
    lintMode: false,
    targetRubyVersion: null,
    targetRailsVersion: null,
    fixAllIncludeUnsafe: false,
    configPath: null,
    navigationEnabled: true,
    navigationHoverEnabled: true,
    navigationMaxFiles: DEFAULT_NAVIGATION_MAX_FILES,
    navigationIndexTests: DEFAULT_NAVIGATION_INDEX_TESTS,
  };

  constructor(
    rules: readonly LintRule[] = ALL_RULES,
    options?: WorkspaceManagerOptions
  ) {
    this.onWarning = options?.onWarning;
    this.symbolIndex = new WorkspaceSymbolIndexManager(
      options?.symbolIndexOptions
    );
    this.engine = new LintEngine(rules, {
      onRuleError: options?.onRuleError,
    });
  }

  setStoragePath(storagePath?: string): void {
    this.symbolIndex.setStoragePath(storagePath);
  }

  notifyUserActivity(): void {
    this.symbolIndex.notifyUserActivity();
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
      autocorrect: partial.autocorrect ?? this.settings.autocorrect,
      safeAutocorrect: partial.safeAutocorrect ?? this.settings.safeAutocorrect,
      lintMode: partial.lintMode ?? this.settings.lintMode,
      targetRubyVersion:
        partial.targetRubyVersion !== undefined
          ? partial.targetRubyVersion
          : this.settings.targetRubyVersion,
      targetRailsVersion:
        partial.targetRailsVersion !== undefined
          ? partial.targetRailsVersion
          : this.settings.targetRailsVersion,
      fixAllIncludeUnsafe:
        partial.fixAllIncludeUnsafe ?? this.settings.fixAllIncludeUnsafe,
      configPath:
        partial.configPath !== undefined
          ? partial.configPath
          : this.settings.configPath,
      navigationEnabled:
        partial.navigationEnabled ?? this.settings.navigationEnabled,
      navigationHoverEnabled:
        partial.navigationHoverEnabled ?? this.settings.navigationHoverEnabled,
      navigationMaxFiles:
        partial.navigationMaxFiles ?? this.settings.navigationMaxFiles,
      navigationIndexTests:
        partial.navigationIndexTests ?? this.settings.navigationIndexTests,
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
      autocorrect: partial.autocorrect ?? base.autocorrect,
      safeAutocorrect: partial.safeAutocorrect ?? base.safeAutocorrect,
      lintMode: partial.lintMode ?? base.lintMode,
      targetRubyVersion:
        partial.targetRubyVersion !== undefined
          ? partial.targetRubyVersion
          : base.targetRubyVersion,
      targetRailsVersion:
        partial.targetRailsVersion !== undefined
          ? partial.targetRailsVersion
          : base.targetRailsVersion,
      fixAllIncludeUnsafe:
        partial.fixAllIncludeUnsafe ?? base.fixAllIncludeUnsafe,
      configPath:
        partial.configPath !== undefined ? partial.configPath : base.configPath,
      navigationEnabled: partial.navigationEnabled ?? base.navigationEnabled,
      navigationHoverEnabled:
        partial.navigationHoverEnabled ?? base.navigationHoverEnabled,
      navigationMaxFiles: partial.navigationMaxFiles ?? base.navigationMaxFiles,
      navigationIndexTests:
        partial.navigationIndexTests ?? base.navigationIndexTests,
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
    for (const root of this.workspaceRoots) {
      if (isPathInside(filePath, root)) {
        return root;
      }
    }
    return undefined;
  }

  /**
   * Walks upward from `filePath`'s directory via `findProjectRoot` to find the
   * nearest directory containing `.prismcop.yml`, `.rubocop.yml`, `.ruby-version`,
   * `.tool-versions`, `Gemfile.lock`, or `Gemfile` (stopping at the enclosing
   * workspace folder if present, `.git` root, or the filesystem root).
   */
  resolveWorkspaceRoot(filePath: string): string {
    const canonicalFile = canonicalizePath(filePath);
    const enclosing = this.resolveEnclosingWorkspaceRoot(canonicalFile);
    return findProjectRoot(canonicalFile, enclosing);
  }

  getConfig(
    workspaceRoot: string,
    enclosingWorkspaceRoot?: string,
    settingsOverride?: string | number | null,
    configPath?: string | null,
    lintMode?: boolean,
    targetRailsVersion?: string | number | null
  ): WorkspaceConfig {
    const rootKey = normalizePathKey(workspaceRoot);
    const effectiveOverride =
      settingsOverride !== undefined
        ? settingsOverride
        : this.settings.targetRubyVersion;
    const effectiveRailsOverride =
      targetRailsVersion !== undefined
        ? targetRailsVersion
        : this.settings.targetRailsVersion;
    const effectiveConfigPath =
      configPath !== undefined ? configPath : this.settings.configPath;
    const effectiveLintMode =
      lintMode !== undefined ? lintMode : this.settings.lintMode;
    const cacheKey = `${rootKey}::${String(effectiveOverride ?? "")}::${String(effectiveRailsOverride ?? "")}::${String(effectiveConfigPath ?? "")}::${effectiveLintMode ? "lint" : "all"}`;

    const cached = this.configCache.get(cacheKey);
    if (cached) return cached;

    const loaded = loadWorkspaceConfig(workspaceRoot, effectiveOverride, {
      fallbackRoot: enclosingWorkspaceRoot,
      configPath: effectiveConfigPath,
      targetRailsVersion: effectiveRailsOverride,
      onWarning: this.onWarning,
    });
    if (effectiveLintMode) {
      loaded.lintMode = true;
    }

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
    settingsOverride: string | number | null,
    lintMode = false,
    railsOverride?: string | number | null
  ): WorkspaceConfig {
    const rubyParts = parseRubyVersionParts(settingsOverride);
    const railsParts = parseRailsVersion(railsOverride);
    return {
      targetRubyVersion: rubyParts
        ? rubyVersionToNumber(rubyParts)
        : DEFAULT_TARGET_RUBY_VERSION,
      targetRubyVersionParts: rubyParts,
      targetRailsVersion: railsParts ? railsVersionToNumber(railsParts) : null,
      targetRailsVersionParts: railsParts,
      excludePatterns: [],
      disabledRules: new Set<string>(),
      severityOverrides: new Map(),
      ...(lintMode ? { lintMode: true } : {}),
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
    const changedFileKey = normalizePathKey(filePath);
    const changedDir = path.dirname(filePath);
    const changedDirKey = normalizePathKey(changedDir);
    const resolvedRootKey = normalizePathKey(this.resolveWorkspaceRoot(filePath));

    for (const [key, cachedConfig] of [...this.configCache.entries()]) {
      const cachedDirKey = key.split("::")[0]!;
      if (
        cachedDirKey === changedDirKey ||
        cachedDirKey === resolvedRootKey ||
        isPathInside(cachedDirKey, changedDir) ||
        cachedConfig.loadedConfigPaths?.has(changedFileKey)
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
      const virtualPath =
        uri.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:/, "") || "Untitled.rb";
      return {
        effectiveSettings,
        filePath: virtualPath,
        workspaceRoot: undefined,
        config: this.buildVirtualDocumentConfig(
          effectiveSettings.targetRubyVersion,
          effectiveSettings.lintMode,
          effectiveSettings.targetRailsVersion
        ),
        excluded: isNonRubyTemplateFile(virtualPath),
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
      effectiveSettings.configPath,
      effectiveSettings.lintMode,
      effectiveSettings.targetRailsVersion
    );
    const excluded =
      isNonRubyTemplateFile(canonicalFile) ||
      isFileExcluded(canonicalFile, workspaceRoot, config);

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
      parsed,
    };
  }

  commitValidation(
    uri: string,
    version: number,
    computed: ComputedValidation
  ): Diagnostic[] {
    if (computed.parsed) {
      this.parsedDocs.set(uri, { version, parsed: computed.parsed });
    }
    if (computed.skipped || !computed.mapper || !computed.offenses) {
      this.fixerStore.delete(uri);
      this.parsedDocs.delete(uri);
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
        this.parsedDocs.delete(uri);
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

      this.parsedDocs.set(uri, { version, parsed: syncResult.parsed });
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
    this.parsedDocs.delete(uri);
    if (!isVirtualUri(uri)) {
      const filePath = canonicalizePath(uriToFilePath(uri));
      this.symbolIndex.markFileClosed(filePath);
      if (filePath.toLowerCase().endsWith(".rb")) {
        const enclosing = this.resolveEnclosingWorkspaceRoot(filePath);
        const projectRoot = this.resolveWorkspaceRoot(filePath);
        // C1: Never spin up a 1-file index or clobber snapshots for an unloaded/evicted project
        if (!this.symbolIndex.hasProjectInMemory(projectRoot)) {
          return;
        }
        if (!existsSync(filePath)) {
          this.symbolIndex.removeFile(projectRoot, filePath);
        } else {
          const effectiveSettings = this.getSettings(uri);
          if (effectiveSettings.navigationEnabled) {
            const config = this.getConfig(
              projectRoot,
              enclosing,
              effectiveSettings.targetRubyVersion,
              effectiveSettings.configPath,
              effectiveSettings.lintMode,
              effectiveSettings.targetRailsVersion
            );
            void this.symbolIndex.indexFileFromDisk(
              projectRoot,
              filePath,
              config,
              {
                skipIfOpen: true,
                skipIfUnchanged: false,
                indexTests: effectiveSettings.navigationIndexTests,
              }
            );
          }
        }
      }
    }
  }

  /**
   * Prunes any already-indexed files that now match `AllCops.Exclude` or
   * `prismcop.navigation.indexTests = false` after a config change.
   */
  pruneExcludedIndexedFiles(): void {
    for (const idx of this.symbolIndex.getAllProjectIndexes()) {
      const eff = this.getSettings(idx.projectRoot);
      const config = this.getConfig(
        idx.projectRoot,
        this.resolveEnclosingWorkspaceRoot(idx.projectRoot),
        eff.targetRubyVersion,
        eff.configPath,
        eff.lintMode,
        eff.targetRailsVersion
      );
      this.symbolIndex.pruneExcludedFiles(
        idx.projectRoot,
        config,
        eff.navigationIndexTests
      );
    }
  }

  getSymbolIndexManager(): WorkspaceSymbolIndexManager {
    return this.symbolIndex;
  }

  private async getOrParseDocument(
    uri: string,
    liveDoc: LiveDocumentSnapshot,
    filePath: string,
    targetRubyVersion: number
  ): Promise<ParsedRubyDocument> {
    const cached = this.parsedDocs.get(uri);
    if (cached && cached.version === liveDoc.version) {
      return cached.parsed;
    }
    const parsed = await parseRuby(liveDoc.text, {
      targetRubyVersion,
      filepath: filePath,
    });
    this.parsedDocs.set(uri, { version: liveDoc.version, parsed });
    return parsed;
  }

  /**
   * Lazily triggers non-blocking background indexing/reconciliation for
   * marker-backed workspace folders and any known single-window subprojects.
   */
  triggerBackgroundIndexForWorkspaceFolders(): void {
    const candidateRoots = new Map<string, string>();
    for (const root of this.workspaceRoots) {
      const hasMarker = CONFIG_MARKER_FILES.some((m) =>
        existsSync(path.join(root, m))
      );
      if (!hasMarker) continue;
      candidateRoots.set(normalizePathKey(root), root);
    }
    for (const knownRoot of this.symbolIndex.getKnownProjectRoots()) {
      candidateRoots.set(normalizePathKey(knownRoot), knownRoot);
    }

    for (const root of candidateRoots.values()) {
      const effectiveSettings = this.getSettings(root);
      if (!effectiveSettings.navigationEnabled) continue;
      const config = this.getConfig(
        root,
        this.resolveEnclosingWorkspaceRoot(root) ?? root,
        effectiveSettings.targetRubyVersion,
        effectiveSettings.configPath,
        effectiveSettings.lintMode,
        effectiveSettings.targetRailsVersion
      );
      void this.symbolIndex.ensureProjectIndexed(root, config, {
        maxFiles: effectiveSettings.navigationMaxFiles,
        indexTests: effectiveSettings.navigationIndexTests,
        foreground: false,
      });
    }
  }

  /**
   * Ensures the enclosing `projectRoot` for `uri` is indexed and refreshes
   * live RAM symbols for the open document (never persisting unsaved edits to disk).
   */
  async indexOpenDocument(
    uri: string,
    liveDoc: LiveDocumentSnapshot
  ): Promise<void> {
    if (isVirtualUri(uri)) return;
    const { effectiveSettings, filePath, workspaceRoot, config, excluded } =
      this.prepareDocumentContext(uri);
    if (!effectiveSettings.navigationEnabled || !workspaceRoot) {
      return;
    }
    const rel = normalizePosixPath(
      computeRelativePath(workspaceRoot, filePath)
    );
    if (isRailsRouteFile(rel)) {
      this.symbolIndex.markFileOpen(filePath);
      await this.symbolIndex.updateOpenRoutesBuffer(
        workspaceRoot,
        filePath,
        liveDoc.text,
        config
      );
      void this.symbolIndex.ensureProjectIndexed(workspaceRoot, config, {
        maxFiles: effectiveSettings.navigationMaxFiles,
        indexTests: effectiveSettings.navigationIndexTests,
        foreground: false,
      });
      return;
    }
    if (excluded) {
      return;
    }
    this.symbolIndex.markFileOpen(filePath);
    const parsed = await this.getOrParseDocument(
      uri,
      liveDoc,
      filePath,
      config.targetRubyVersion
    );
    // M3: Abort if document closed while awaiting WASM parse
    if (!this.symbolIndex.isFileOpen(filePath)) {
      return;
    }
    this.symbolIndex.indexParsedDocument(workspaceRoot, filePath, parsed);
    void this.symbolIndex.ensureProjectIndexed(workspaceRoot, config, {
      maxFiles: effectiveSettings.navigationMaxFiles,
      indexTests: effectiveSettings.navigationIndexTests,
      foreground: false,
    });
  }

  /**
   * Persists symbols for a saved Ruby document (`onDidSave`) into both RAM and
   * the project's disk-backed cache snapshot.
   */
  async indexSavedDocument(
    uri: string,
    liveDoc: LiveDocumentSnapshot
  ): Promise<void> {
    if (isVirtualUri(uri)) return;
    const { effectiveSettings, filePath, workspaceRoot, config, excluded } =
      this.prepareDocumentContext(uri);
    if (!effectiveSettings.navigationEnabled || !workspaceRoot) {
      return;
    }
    const rel = normalizePosixPath(
      computeRelativePath(workspaceRoot, filePath)
    );
    const isSpecialDiskFile =
      rel === "db/schema.rb" || isRailsRouteFile(rel);
    if (excluded && !isSpecialDiskFile) {
      return;
    }
    this.symbolIndex.markFileOpen(filePath);
    const parsed = await this.getOrParseDocument(
      uri,
      liveDoc,
      filePath,
      config.targetRubyVersion
    );
    await this.symbolIndex.indexSavedDocument(
      workspaceRoot,
      filePath,
      parsed,
      config,
      effectiveSettings.navigationIndexTests
    );
  }

  /**
   * Buffers external `.rb` file create/change/delete events over a 300ms quiet
   * window and drains them through the time-budgeted CPU slice scheduler.
   */
  queueWatchedRubyFileChange(
    uri: string,
    changeType: FileChangeType,
    isOpenDocument = false
  ): void {
    if (isVirtualUri(uri)) return;
    const rawPath = uriToFilePath(uri);
    if (!rawPath.toLowerCase().endsWith(".rb")) return;

    const filePath = canonicalizePath(rawPath);
    const effectiveSettings = this.getSettings(uri);
    if (!effectiveSettings.navigationEnabled) return;

    const enclosing = this.resolveEnclosingWorkspaceRoot(filePath);
    const projectRoot = this.resolveWorkspaceRoot(filePath);
    const rel = normalizePosixPath(computeRelativePath(projectRoot, filePath));
    const isSpecialDiskFile =
      rel === "db/schema.rb" || isRailsRouteFile(rel);

    if (
      !isSpecialDiskFile &&
      changeType !== FileChangeType.Deleted &&
      (isOpenDocument || this.symbolIndex.isFileOpen(filePath))
    ) {
      return;
    }
    if (
      !isSpecialDiskFile &&
      changeType === FileChangeType.Deleted &&
      isOpenDocument
    ) {
      return;
    }

    const config = this.getConfig(
      projectRoot,
      enclosing,
      effectiveSettings.targetRubyVersion,
      effectiveSettings.configPath,
      effectiveSettings.lintMode,
      effectiveSettings.targetRailsVersion
    );
    this.symbolIndex.enqueueWatchedFileChange(
      projectRoot,
      filePath,
      changeType,
      config,
      effectiveSettings.navigationIndexTests
    );
  }

  /**
   * Immediately handles a single external `.rb` file create/change/delete event.
   */
  async handleWatchedRubyFileChange(
    uri: string,
    changeType: FileChangeType,
    isOpenDocument = false
  ): Promise<void> {
    if (isVirtualUri(uri)) return;
    const rawPath = uriToFilePath(uri);
    if (!rawPath.toLowerCase().endsWith(".rb")) return;

    const filePath = canonicalizePath(rawPath);
    const effectiveSettings = this.getSettings(uri);
    if (!effectiveSettings.navigationEnabled) return;

    const enclosing = this.resolveEnclosingWorkspaceRoot(filePath);
    const projectRoot = this.resolveWorkspaceRoot(filePath);
    const rel = normalizePosixPath(computeRelativePath(projectRoot, filePath));
    const isSpecialDiskFile =
      rel === "db/schema.rb" || isRailsRouteFile(rel);

    if (changeType === FileChangeType.Deleted) {
      if (isSpecialDiskFile || !isOpenDocument) {
        this.symbolIndex.removeFile(projectRoot, filePath);
      }
      return;
    }

    // Keep open editor buffers authoritative over external disk watcher events,
    // except `db/schema.rb` and `config/routes*.rb` which update metadata from disk.
    if (
      !isSpecialDiskFile &&
      (isOpenDocument || this.symbolIndex.isFileOpen(filePath))
    ) {
      return;
    }

    const config = this.getConfig(
      projectRoot,
      enclosing,
      effectiveSettings.targetRubyVersion,
      effectiveSettings.configPath,
      effectiveSettings.lintMode,
      effectiveSettings.targetRailsVersion
    );
    await this.symbolIndex.indexFileFromDisk(projectRoot, filePath, config, {
      skipIfOpen: !isSpecialDiskFile,
      skipIfUnchanged: false,
      indexTests: effectiveSettings.navigationIndexTests,
    });
  }

  private async readHoverTargetSource(
    target: IndexedSymbol,
    activeFilePath: string,
    activeLiveText: string,
    getOpenDocumentText?: (uri: string, filePath: string) => string | undefined
  ): Promise<string | undefined> {
    const targetKey = normalizePathKey(target.filePath);

    // 1. Active hovered file
    if (targetKey === normalizePathKey(activeFilePath)) {
      return activeLiveText;
    }

    // 2. Any other open LSP TextDocument buffer (URI + normalized path fallback for Windows %3A)
    const openBufText = getOpenDocumentText?.(target.uri, target.filePath);
    if (typeof openBufText === "string") {
      return openBufText;
    }

    // 3. Cached open parsed document buffer (e.g., direct WorkspaceManager tests)
    for (const [docUri, entry] of this.parsedDocs.entries()) {
      if (
        !isVirtualUri(docUri) &&
        normalizePathKey(uriToFilePath(docUri)) === targetKey
      ) {
        return entry.parsed.source;
      }
    }

    // 4. Lazy single-file disk read on hover
    try {
      return await readFile(target.filePath, "utf8");
    } catch {
      return undefined;
    }
  }

  private async tryResolveWarmDelegates(
    matches: readonly IndexedSymbol[],
    workspaceRoot: string,
    projectIndex: ProjectSymbolIndex,
    activeFilePath: string,
    activeLiveText: string,
    getOpenDocumentText?: (uri: string, filePath: string) => string | undefined
  ): Promise<IndexedSymbol[]> {
    const out: IndexedSymbol[] = [];
    for (const sym of matches) {
      if (
        !sym.delegateTo &&
        !sym.delegateFrom &&
        sym.signature.startsWith("delegate ")
      ) {
        const src = await this.readHoverTargetSource(
          sym,
          activeFilePath,
          activeLiveText,
          getOpenDocumentText
        );
        if (typeof src === "string") {
          const parsedMeta = parseDelegateMetadataFromText(
            src,
            sym.range.start.line,
            sym.name,
            sym.signature
          );
          if (parsedMeta) {
            const delegated = resolveDelegateTarget(
              sym,
              workspaceRoot,
              projectIndex,
              parsedMeta
            );
            if (delegated && delegated.length > 0) {
              out.push(...delegated);
              continue;
            }
          }
        }
      }
      out.push(sym);
    }
    return out;
  }

  private async loadHoverContext(
    target: IndexedSymbol,
    activeFilePath: string,
    activeLiveText: string,
    getOpenDocumentText?: (uri: string, filePath: string) => string | undefined,
    extra?: {
      workspaceRoot?: string;
      projectIndex?: ProjectSymbolIndex;
    }
  ): Promise<{ doc?: string; snippet?: string; schemaCard?: HoverSchemaCard }> {
    const sourceText = await this.readHoverTargetSource(
      target,
      activeFilePath,
      activeLiveText,
      getOpenDocumentText
    );
    let doc: string | undefined;
    let snippet: string | undefined;
    if (typeof sourceText === "string") {
      doc = extractLeadingDocComment(sourceText, target.range.start.line);
      if (
        !doc &&
        (target.kind === "method" ||
          target.kind === "singleton_method" ||
          target.kind === "scope" ||
          target.kind === "attr")
      ) {
        snippet = extractSourcePreview(sourceText, target.range);
      }
    }

    let schemaCard: HoverSchemaCard | undefined;
    if (
      target.kind === "class" &&
      extra?.workspaceRoot &&
      extra.projectIndex &&
      extra.projectIndex.schemaTablesByName.size > 0
    ) {
      const metas =
        extra.projectIndex.classesByQualifiedName.get(target.qualifiedName) ??
        [];
      const needsLazyAbstract = metas.some((m) => m.abstractClass === undefined);
      const needsLazyTable = !metas.some((m) => Boolean(m.tableName));
      let lazyFlags: { tableName?: string; abstractClass?: boolean } | undefined;
      if (
        typeof sourceText === "string" &&
        (needsLazyAbstract || needsLazyTable)
      ) {
        lazyFlags = extractClassSchemaFlagsFromSource(
          sourceText,
          target.range.start.line,
          target.range.end.line
        );
        // Memoize resolved abstractClass strictly in RAM (never marks disk dirty)
        const targetFileKey = normalizePathKey(target.filePath);
        for (const meta of metas) {
          if (
            meta.abstractClass === undefined &&
            normalizePathKey(meta.filePath) === targetFileKey
          ) {
            meta.abstractClass = lazyFlags.abstractClass === true;
          }
        }
      }
      const resolvedCard = resolveModelSchemaCard(
        target,
        extra.workspaceRoot,
        extra.projectIndex,
        lazyFlags
      );
      if (resolvedCard) {
        schemaCard = {
          tableName: resolvedCard.table.tableName,
          schemaUri: resolvedCard.schemaUri,
          schemaRelativePath: resolvedCard.schemaRelativePath,
          line: resolvedCard.table.line,
          columns: resolvedCard.table.columns,
        };
      }
    }

    return {
      ...(doc ? { doc } : {}),
      ...(snippet ? { snippet } : {}),
      ...(schemaCard ? { schemaCard } : {}),
    };
  }

  /**
   * Resolves LSP `textDocument/definition` (`LocationLink[]`) scoped strictly to
   * the document's `projectRoot`.
   */
  async getDefinition(
    uri: string,
    position: Position,
    liveDoc?: LiveDocumentSnapshot,
    getOpenDocumentText?: (uri: string, filePath: string) => string | undefined
  ): Promise<LocationLink[] | null> {
    if (isVirtualUri(uri) || !liveDoc) return null;
    this.symbolIndex.notifyUserActivity();
    const { effectiveSettings, filePath, workspaceRoot, config, excluded } =
      this.prepareDocumentContext(uri);
    if (
      !effectiveSettings.navigationEnabled ||
      !workspaceRoot ||
      isNonRubyTemplateFile(filePath)
    ) {
      return null;
    }

    await this.symbolIndex.ensureProjectIndexed(workspaceRoot, config, {
      maxFiles: effectiveSettings.navigationMaxFiles,
      indexTests: effectiveSettings.navigationIndexTests,
      foreground: true,
    });

    const parsed = await this.getOrParseDocument(
      uri,
      liveDoc,
      filePath,
      config.targetRubyVersion
    );
    if (!excluded) {
      this.symbolIndex.indexParsedDocument(workspaceRoot, filePath, parsed);
    }

    const projectIndex = this.symbolIndex.getProjectIndex(workspaceRoot);
    const resolved = resolveSymbolAtPosition(
      parsed,
      filePath,
      workspaceRoot,
      position,
      projectIndex
    );
    if (!resolved) return null;
    const finalMatches = await this.tryResolveWarmDelegates(
      resolved.matches,
      workspaceRoot,
      projectIndex,
      filePath,
      liveDoc.text,
      getOpenDocumentText
    );
    return buildDefinitionLinks(resolved.originRange, finalMatches);
  }

  /**
   * Resolves LSP `textDocument/hover` Markdown popover with lazily loaded doc
   * comments, model schema preview card, delegation breadcrumbs, and clickable
   * `file://` definition link(s), scoped strictly to the document's `projectRoot`.
   */
  async getHover(
    uri: string,
    position: Position,
    liveDoc?: LiveDocumentSnapshot,
    getOpenDocumentText?: (uri: string, filePath: string) => string | undefined
  ): Promise<Hover | null> {
    if (isVirtualUri(uri) || !liveDoc) return null;
    this.symbolIndex.notifyUserActivity();
    const { effectiveSettings, filePath, workspaceRoot, config, excluded } =
      this.prepareDocumentContext(uri);
    if (
      !effectiveSettings.navigationEnabled ||
      !effectiveSettings.navigationHoverEnabled ||
      !workspaceRoot ||
      isNonRubyTemplateFile(filePath)
    ) {
      return null;
    }

    await this.symbolIndex.ensureProjectIndexed(workspaceRoot, config, {
      maxFiles: effectiveSettings.navigationMaxFiles,
      indexTests: effectiveSettings.navigationIndexTests,
      foreground: true,
    });

    const parsed = await this.getOrParseDocument(
      uri,
      liveDoc,
      filePath,
      config.targetRubyVersion
    );
    if (!excluded) {
      this.symbolIndex.indexParsedDocument(workspaceRoot, filePath, parsed);
    }

    const projectIndex = this.symbolIndex.getProjectIndex(workspaceRoot);
    const resolved = resolveSymbolAtPosition(
      parsed,
      filePath,
      workspaceRoot,
      position,
      projectIndex
    );
    if (!resolved || resolved.matches.length === 0) return null;

    const finalMatches = await this.tryResolveWarmDelegates(
      resolved.matches,
      workspaceRoot,
      projectIndex,
      filePath,
      liveDoc.text,
      getOpenDocumentText
    );

    const top = finalMatches[0]!;
    if (top.schemaColumnMeta || top.isViewTarget || top.routeMeta) {
      return buildHover(resolved.originRange, finalMatches, undefined, {
        currentFilePath: filePath,
      });
    }

    if (finalMatches.length > 1) {
      return buildHover(resolved.originRange, finalMatches, undefined, {
        currentFilePath: filePath,
      });
    }

    const { doc: topDoc, snippet, schemaCard } = await this.loadHoverContext(
      top,
      filePath,
      liveDoc.text,
      getOpenDocumentText,
      { workspaceRoot, projectIndex }
    );
    return buildHover(resolved.originRange, finalMatches, topDoc, {
      snippet,
      currentFilePath: filePath,
      schemaCard,
    });
  }

  /**
   * Resolves LSP `textDocument/references` (`Location[]`) strictly scoped to
   * the document's `projectRoot`.
   */
  async getReferences(
    uri: string,
    position: Position,
    includeDeclaration: boolean,
    liveDoc?: LiveDocumentSnapshot,
    getOpenDocumentText?: (uri: string, filePath: string) => string | undefined
  ): Promise<Location[]> {
    if (isVirtualUri(uri) || !liveDoc) return [];
    this.symbolIndex.notifyUserActivity();
    const { effectiveSettings, filePath, workspaceRoot, config, excluded } =
      this.prepareDocumentContext(uri);
    if (
      !effectiveSettings.navigationEnabled ||
      !workspaceRoot ||
      isNonRubyTemplateFile(filePath)
    ) {
      return [];
    }

    await this.symbolIndex.ensureProjectIndexed(workspaceRoot, config, {
      maxFiles: effectiveSettings.navigationMaxFiles,
      indexTests: effectiveSettings.navigationIndexTests,
      foreground: true,
    });

    const parsed = await this.getOrParseDocument(
      uri,
      liveDoc,
      filePath,
      config.targetRubyVersion
    );
    if (!excluded) {
      this.symbolIndex.indexParsedDocument(workspaceRoot, filePath, parsed);
    }

    const projectIndex = this.symbolIndex.getProjectIndex(workspaceRoot);
    return findSymbolReferences(
      parsed,
      filePath,
      workspaceRoot,
      position,
      projectIndex,
      {
        includeDeclaration,
        getOpenDocumentText,
        targetRubyVersion: config.targetRubyVersion,
      }
    );
  }

  /**
   * Validates whether the identifier at `position` can be safely renamed
   * (`textDocument/prepareRename`).
   */
  async prepareRename(
    uri: string,
    position: Position,
    liveDoc?: LiveDocumentSnapshot
  ): Promise<{ range: Range; placeholder: string } | null> {
    if (isVirtualUri(uri) || !liveDoc) return null;
    this.symbolIndex.notifyUserActivity();
    const { effectiveSettings, filePath, workspaceRoot, config, excluded } =
      this.prepareDocumentContext(uri);
    if (
      !effectiveSettings.navigationEnabled ||
      !workspaceRoot ||
      isNonRubyTemplateFile(filePath)
    ) {
      return null;
    }

    await this.symbolIndex.ensureProjectIndexed(workspaceRoot, config, {
      maxFiles: effectiveSettings.navigationMaxFiles,
      indexTests: effectiveSettings.navigationIndexTests,
      foreground: true,
    });

    const parsed = await this.getOrParseDocument(
      uri,
      liveDoc,
      filePath,
      config.targetRubyVersion
    );
    if (!excluded) {
      this.symbolIndex.indexParsedDocument(workspaceRoot, filePath, parsed);
    }

    const projectIndex = this.symbolIndex.getProjectIndex(workspaceRoot);
    const prepared = prepareRenameSymbol(
      parsed,
      filePath,
      workspaceRoot,
      position,
      projectIndex
    );
    if (!prepared) return null;
    return { range: prepared.range, placeholder: prepared.placeholder };
  }

  /**
   * Executes a safe LSP `textDocument/rename` returning a `WorkspaceEdit`
   * scoped strictly inside `projectRoot`.
   */
  async rename(
    uri: string,
    position: Position,
    newName: string,
    liveDoc?: LiveDocumentSnapshot,
    getOpenDocumentText?: (uri: string, filePath: string) => string | undefined
  ): Promise<WorkspaceEdit | null> {
    if (isVirtualUri(uri) || !liveDoc) return null;
    this.symbolIndex.notifyUserActivity();
    const { effectiveSettings, filePath, workspaceRoot, config, excluded } =
      this.prepareDocumentContext(uri);
    if (
      !effectiveSettings.navigationEnabled ||
      !workspaceRoot ||
      isNonRubyTemplateFile(filePath)
    ) {
      return null;
    }

    await this.symbolIndex.ensureProjectIndexed(workspaceRoot, config, {
      maxFiles: effectiveSettings.navigationMaxFiles,
      indexTests: effectiveSettings.navigationIndexTests,
      foreground: true,
    });

    const parsed = await this.getOrParseDocument(
      uri,
      liveDoc,
      filePath,
      config.targetRubyVersion
    );
    if (!excluded) {
      this.symbolIndex.indexParsedDocument(workspaceRoot, filePath, parsed);
    }

    const projectIndex = this.symbolIndex.getProjectIndex(workspaceRoot);
    return renameSymbol(
      parsed,
      filePath,
      workspaceRoot,
      position,
      newName,
      projectIndex,
      {
        getOpenDocumentText,
        targetRubyVersion: config.targetRubyVersion,
      }
    );
  }

  /**
   * Resolves LSP `workspace/symbol` across active and known (including
   * previously evicted) project symbol indexes, pinning queried projects
   * against mid-query LRU eviction and respecting per-folder `navigationEnabled`.
   */
  async getWorkspaceSymbols(query: string): Promise<WorkspaceSymbol[]> {
    this.symbolIndex.notifyUserActivity();

    // Collect all marker-backed workspace folders + known session project roots
    const targetRoots = new Map<string, string>();
    for (const root of this.workspaceRoots) {
      const hasMarker = CONFIG_MARKER_FILES.some((m) =>
        existsSync(path.join(root, m))
      );
      if (!hasMarker) continue;
      const eff = this.getSettings(root);
      if (!eff.navigationEnabled) continue;
      targetRoots.set(normalizePathKey(root), root);
    }
    for (const knownRoot of this.symbolIndex.getKnownProjectRoots()) {
      const eff = this.getSettings(knownRoot);
      if (!eff.navigationEnabled) continue;
      targetRoots.set(normalizePathKey(knownRoot), knownRoot);
    }

    const pinnedRoots: string[] = [];
    for (const root of targetRoots.values()) {
      this.symbolIndex.pinProject(root);
      pinnedRoots.push(root);
    }

    try {
      const pending: Promise<void>[] = [];
      for (const root of pinnedRoots) {
        const eff = this.getSettings(root);
        const config = this.getConfig(
          root,
          this.resolveEnclosingWorkspaceRoot(root) ?? root,
          eff.targetRubyVersion,
          eff.configPath,
          eff.lintMode,
          eff.targetRailsVersion
        );
        pending.push(
          this.symbolIndex.ensureProjectIndexed(root, config, {
            maxFiles: eff.navigationMaxFiles,
            indexTests: eff.navigationIndexTests,
            foreground: true,
          })
        );
      }
      if (pending.length > 0) {
        await Promise.all(pending);
      }

      const enabledIndexes = this.symbolIndex
        .getAllProjectIndexes()
        .filter((idx) => this.getSettings(idx.projectRoot).navigationEnabled);
      if (enabledIndexes.length === 0) {
        return [];
      }
      return searchWorkspaceSymbols(query, enabledIndexes);
    } finally {
      for (const root of pinnedRoots) {
        this.symbolIndex.unpinProject(root);
      }
      void this.symbolIndex.evictIdleProjects().catch(() => {});
    }
  }

  /**
   * Deletes persisted disk caches and rebuilds all active project symbol indexes
   * (and re-indexes open docs in RAM).
   */
  async rebuildSymbolIndex(
    openDocs: readonly { uri: string; version: number; text: string }[] = []
  ): Promise<{ projectsIndexed: number; filesIndexed: number }> {
    const extraRoots: string[] = [];
    for (const root of this.workspaceRoots) {
      if (CONFIG_MARKER_FILES.some((m) => existsSync(path.join(root, m)))) {
        extraRoots.push(root);
      }
    }
    for (const doc of openDocs) {
      if (isVirtualUri(doc.uri)) continue;
      const filePath = canonicalizePath(uriToFilePath(doc.uri));
      extraRoots.push(this.resolveWorkspaceRoot(filePath));
    }

    await this.symbolIndex.rebuildAll(
      extraRoots,
      (root) => {
        const eff = this.getSettings(root);
        return this.getConfig(
          root,
          this.resolveEnclosingWorkspaceRoot(root),
          eff.targetRubyVersion,
          eff.configPath,
          eff.lintMode,
          eff.targetRailsVersion
        );
      },
      (root) => {
        const eff = this.getSettings(root);
        return {
          maxFiles: eff.navigationMaxFiles,
          indexTests: eff.navigationIndexTests,
          foreground: true,
        };
      }
    );

    for (const doc of openDocs) {
      await this.indexOpenDocument(doc.uri, {
        version: doc.version,
        text: doc.text,
      });
    }

    const indexes = this.symbolIndex.getAllProjectIndexes();
    const filesIndexed = indexes.reduce((sum, idx) => sum + idx.fileCount, 0);
    return { projectsIndexed: indexes.length, filesIndexed };
  }

  dispose(): void {
    this.symbolIndex.dispose();
    this.fixerStore.clear();
    this.parsedDocs.clear();
  }

  /**
   * Returns hierarchical LSP `DocumentSymbol[]` for a Ruby document, reusing
   * the cached Prism AST when `liveDoc.version` matches.
   */
  async getDocumentSymbols(
    uri: string,
    liveDoc?: LiveDocumentSnapshot
  ): Promise<DocumentSymbol[]> {
    const { filePath, config } = this.prepareDocumentContext(uri);
    if (isNonRubyTemplateFile(filePath)) {
      this.parsedDocs.delete(uri);
      return [];
    }
    const cached = this.parsedDocs.get(uri);
    if (cached && (!liveDoc || cached.version === liveDoc.version)) {
      return buildDocumentSymbols(cached.parsed);
    }
    if (!liveDoc) {
      return [];
    }

    const parsed = await parseRuby(liveDoc.text, {
      targetRubyVersion: config.targetRubyVersion,
      filepath: filePath,
    });
    this.parsedDocs.set(uri, { version: liveDoc.version, parsed });
    return buildDocumentSymbols(parsed);
  }

  getCodeActions(
    uri: string,
    range: Range,
    only?: readonly CodeActionKind[],
    liveDoc?: LiveDocumentSnapshot
  ): CodeAction[] {
    const effectiveSettings = this.getSettings(uri);
    if (!effectiveSettings.enable || isNonRubyTemplateFile(uriToFilePath(uri))) {
      this.fixerStore.delete(uri);
      this.parsedDocs.delete(uri);
      return [];
    }

    const wantsQuickFix =
      !only ||
      only.length === 0 ||
      only.some(
        (requested) =>
          requested === CodeActionKind.QuickFix ||
          requested.startsWith(`${CodeActionKind.QuickFix}.`) ||
          requested === CodeActionKind.Source ||
          requested === CodeActionKind.SourceFixAll ||
          requested.startsWith(`${CodeActionKind.SourceFixAll}.`)
      );

    const wantsRefactor =
      !only ||
      only.length === 0 ||
      only.some(
        (requested) =>
          requested === CodeActionKind.Refactor ||
          requested === CodeActionKind.RefactorRewrite ||
          CodeActionKind.RefactorRewrite.startsWith(`${requested}.`)
      );

    const actions: CodeAction[] = [];

    if (wantsQuickFix) {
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

      actions.push(
        ...this.fixerStore.buildCodeActions(uri, range, {
          includeUnsafeFixAll:
            !effectiveSettings.safeAutocorrect ||
            effectiveSettings.fixAllIncludeUnsafe,
        })
      );
    }

    if (wantsRefactor) {
      let cachedParsed = this.parsedDocs.get(uri);
      if (
        liveDoc &&
        (!cachedParsed || cachedParsed.version !== liveDoc.version)
      ) {
        // M2: Never fall back to a stale AST from an older version when liveDoc changed
        cachedParsed = undefined;
        try {
          const { filePath, config } = this.prepareDocumentContext(uri);
          const syncParsed = parseRubySync(liveDoc.text, {
            targetRubyVersion: config.targetRubyVersion,
            filepath: filePath,
          });
          if (syncParsed) {
            cachedParsed = { version: liveDoc.version, parsed: syncParsed };
            this.parsedDocs.set(uri, cachedParsed);
          }
        } catch {
          // Ignore parse errors for refactor action
        }
      }
      if (cachedParsed) {
        const sourceText = liveDoc?.text ?? cachedParsed.parsed.source;
        const refactorAction = getToggleBlockStyleAction(
          cachedParsed.parsed,
          sourceText,
          range,
          uri
        );
        if (refactorAction) {
          actions.push(refactorAction);
        }
        const guardAction = getToggleGuardClauseAction(
          cachedParsed.parsed,
          sourceText,
          range,
          uri
        );
        if (guardAction) {
          actions.push(guardAction);
        }
        const flipAction = getFlipIfUnlessAction(
          cachedParsed.parsed,
          range,
          uri
        );
        if (flipAction) {
          actions.push(flipAction);
        }
      }
    }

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

  /**
   * Runs PrismCop's multi-pass auto-corrector on `text` and returns LSP
   * `TextEdit[]` suitable for `textDocument/formatting` and `willSaveWaitUntil`.
   * Respects `prismcop.safeAutocorrect` (true = safe only, false = all fixes).
   */
  async formatDocument(uri: string, text: string): Promise<TextEdit[]> {
    const { effectiveSettings, filePath, workspaceRoot, config, excluded } =
      this.prepareDocumentContext(uri);

    if (!effectiveSettings.enable || excluded) {
      return [];
    }

    const includeUnsafe =
      !effectiveSettings.safeAutocorrect ||
      effectiveSettings.fixAllIncludeUnsafe;

    let current = text;
    let initialMapper: SourceMapper | undefined;

    for (let pass = 0; pass < MAX_FORMAT_PASSES; pass++) {
      const res = await this.engine.lint(
        current,
        filePath,
        config,
        workspaceRoot
      );
      if (!initialMapper) {
        initialMapper = res.parsed.mapper;
      }

      const eligibleFixes = res.offenses
        .map((o) => o.fix)
        .filter(
          (f): f is NonNullable<typeof f> =>
            f !== undefined && (f.safe || includeUnsafe)
        );
      if (eligibleFixes.length === 0) break;

      const selected = selectNonOverlappingFixes(eligibleFixes);
      if (selected.length === 0) break;

      const updated = applyFixes(current, selected);
      if (updated === current) break;
      current = updated;
    }

    if (current === text || !initialMapper) {
      return [];
    }

    const fullRange = initialMapper.byteRangeToLspRange(
      0,
      initialMapper.buffer.length
    );
    return [TextEdit.replace(fullRange, current)];
  }

  /**
   * Computes a human-readable effective configuration report for the target
   * workspace folder (or active document's project root).
   */
  getEffectiveConfigReport(activeUri?: string): EffectiveConfigReport {
    let projectRoot: string | undefined;
    let fallbackRoot: string | undefined;

    if (activeUri && !isVirtualUri(activeUri)) {
      const filePath = uriToFilePath(activeUri);
      fallbackRoot = this.resolveEnclosingWorkspaceRoot(filePath);
      projectRoot = findProjectRoot(filePath, fallbackRoot);
    } else if (this.workspaceRoots.length > 0) {
      projectRoot = this.workspaceRoots[0]!;
      fallbackRoot = projectRoot;
    }

    if (!projectRoot) {
      throw new Error(
        "No active workspace folder or Ruby file found to inspect effective config."
      );
    }

    const effectiveSettings = this.getSettings(activeUri ?? projectRoot);
    const config = this.getConfig(
      projectRoot,
      fallbackRoot,
      effectiveSettings.targetRubyVersion,
      effectiveSettings.configPath,
      effectiveSettings.lintMode,
      effectiveSettings.targetRailsVersion
    );

    const rubyParts = config.targetRubyVersionParts ?? null;
    const targetRubyVersion = rubyParts
      ? `${rubyParts.major}.${rubyParts.minor}`
      : "3.3";
    const targetRubyVersionSource =
      config.targetRubyVersionSource ?? "unknown (default)";

    const railsParts = config.targetRailsVersionParts ?? null;
    const targetRailsVersion = railsParts
      ? `${railsParts.major}.${railsParts.minor}`
      : "none";
    const targetRailsVersionSource =
      config.targetRailsVersionSource ?? "unknown (default)";

    const relForRails =
      activeUri && !isVirtualUri(activeUri)
        ? computeRelativePath(projectRoot, uriToFilePath(activeUri))
        : "";
    const railsContext = isRailsContext({
      relativePath: relForRails,
      targetRailsVersion: config.targetRailsVersion,
      targetRailsVersionParts: config.targetRailsVersionParts,
    });

    const lintMode = Boolean(config.lintMode);
    const activeRuleCount = ALL_RULES.filter((r) => isRuleActive(r, config)).length;
    const totalCopCount = ALL_RULES.length + 1;
    const activeCopCount = activeRuleCount + 1;

    const rawStats = this.symbolIndex.getProjectStats(projectRoot);
    const indexStats = {
      ...rawStats,
      schemaVersion: INDEX_CACHE_SCHEMA_VERSION,
    };

    const configFileDisplay = config.configFile
      ? computeRelativePath(projectRoot, config.configFile) ||
        path.basename(config.configFile)
      : effectiveSettings.configPath
        ? `${effectiveSettings.configPath} (not found)`
        : "none";

    const loadedFiles = config.loadedConfigFiles ?? [];
    const chainDisplay =
      loadedFiles.length > 0 ? loadedFiles.join(" -> ") : "none";

    const lines = [
      `=== PrismCop Effective Config (v${pkg.version}) ===`,
      `Workspace Root:     ${projectRoot}`,
      `Active Config:      ${configFileDisplay}`,
      `Config Chain:       ${chainDisplay}`,
      `TargetRubyVersion:  ${targetRubyVersion} (${targetRubyVersionSource})`,
      `TargetRailsVersion: ${targetRailsVersion} (${targetRailsVersionSource})`,
      `Rails Context:      ${railsContext ? "true" : "false"}`,
      `Active Cops:        ${activeCopCount}/${totalCopCount} (Lint Mode: ${lintMode ? "ON" : "OFF"})`,
      `Symbol Index:       schemaVersion=${indexStats.schemaVersion}, loaded=${indexStats.loaded}, files=${indexStats.indexedFiles}, symbols=${indexStats.symbols}, schemaTables=${indexStats.schemaTables}, routes=${indexStats.routes}`,
    ];

    return {
      prismcopVersion: pkg.version,
      workspaceRoot: projectRoot,
      configFile: config.configFile ?? null,
      loadedConfigFiles: loadedFiles,
      targetRubyVersion,
      targetRubyVersionSource,
      targetRailsVersion,
      targetRailsVersionSource,
      railsContext,
      activeCopCount,
      totalCopCount,
      lintMode,
      indexStats,
      formatted: lines.join("\n"),
    };
  }

  /**
   * Generates `.prismcop_todo.yml` for the active project root (derived from
   * `activeUri` or the first workspace folder), wires `.prismcop.yml`, and
   * invalidates cached project configs so open files revalidate immediately.
   */
  async generateTodoBaseline(activeUri?: string): Promise<GenerateTodoResult> {
    let projectRoot: string | undefined;
    let fallbackRoot: string | undefined;

    if (activeUri && !isVirtualUri(activeUri)) {
      const filePath = uriToFilePath(activeUri);
      fallbackRoot = this.resolveEnclosingWorkspaceRoot(filePath);
      projectRoot = findProjectRoot(filePath, fallbackRoot);
    } else if (this.workspaceRoots.length > 0) {
      projectRoot = this.workspaceRoots[0]!;
      fallbackRoot = projectRoot;
    }

    if (!projectRoot) {
      throw new Error(
        "No active workspace folder or Ruby file found to generate .prismcop_todo.yml."
      );
    }

    const effectiveSettings = this.getSettings(activeUri ?? projectRoot);
    const result = await generateTodoBaseline(projectRoot, {
      targetRubyVersion: effectiveSettings.targetRubyVersion,
      targetRailsVersion: effectiveSettings.targetRailsVersion,
      configPath: effectiveSettings.configPath,
      fallbackRoot,
      lintMode: effectiveSettings.lintMode,
    });

    this.invalidateConfigForUri(result.todoPath);
    this.invalidateConfigForUri(result.prismcopPath);
    return result;
  }

  /**
   * Computes save-time auto-correction edits (`willSaveWaitUntil`) when
   * `prismcop.autocorrect` is enabled.
   */
  async getWillSaveEdits(uri: string, text: string): Promise<TextEdit[]> {
    const effectiveSettings = this.getSettings(uri);
    if (!effectiveSettings.enable || !effectiveSettings.autocorrect) {
      return [];
    }
    return this.formatDocument(uri, text);
  }
}
