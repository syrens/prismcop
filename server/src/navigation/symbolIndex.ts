import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { FileChangeType } from "vscode-languageserver/node";
import {
  canonicalizePath,
  computeRelativePath,
  isFileExcluded,
  normalizePathKey,
  normalizePosixPath,
} from "../config.js";
import { parseRuby, type ParsedRubyDocument } from "../parser.js";
import type { WorkspaceConfig } from "../types.js";
import {
  compactClassMetasForDisk,
  compactReferencesForDisk,
  compactSymbolsForDisk,
  deleteProjectSnapshot,
  type DiskCacheFileEntry,
  type HydratedDiskFileEntry,
  loadProjectSnapshot,
  saveProjectSnapshot,
  type SaveSnapshotOptions,
} from "./diskCache.js";
import { extractFileSymbols } from "./extractor.js";
import {
  isRailsRouteFile,
  parseProjectRoutes,
} from "./routesParser.js";
import { parseSchemaFile } from "./schemaParser.js";
import {
  DEFAULT_NAVIGATION_INDEX_TESTS,
  DEFAULT_NAVIGATION_MAX_FILES,
  filePathToUri,
  type IndexedClassMeta,
  type IndexedReference,
  type IndexedRoute,
  type IndexedRouteFileStat,
  type IndexedRoutesSnapshot,
  type IndexedSchemaSnapshot,
  type IndexedSchemaTable,
  type IndexedSymbol,
  MAX_INDEXABLE_FILE_BYTES,
} from "./types.js";

const DEFAULT_SLICE_BUDGET_MS = 8;
const DEFAULT_SLICE_SLEEP_MS = 16;
const DEFAULT_ACTIVITY_PAUSE_MS = 1000;
const DEFAULT_DISK_FLUSH_DEBOUNCE_MS = 4000;
const DEFAULT_WATCHER_COALESCE_MS = 300;
const DEFAULT_MAX_HOT_PROJECTS = 3;
const DEFAULT_IDLE_EVICT_MS = 15 * 60 * 1000;

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "tmp",
  "log",
  "vendor",
  "public",
  "storage",
  "dist",
  "coverage",
  ".bundle",
]);

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) {
    return new Promise((resolve) => setImmediate(resolve));
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function computeExcludeSignature(config?: WorkspaceConfig): string {
  if (!config) return "";
  const globs = config.excludePatterns.join("\0");
  const regexps = config.excludeRegexps
    ? config.excludeRegexps.map((r) => r.source).join("\0")
    : "";
  return `${globs}\x01${regexps}`;
}

function addToMultiMap<T>(map: Map<string, T[]>, key: string, value: T): void {
  const existing = map.get(key);
  if (existing) {
    existing.push(value);
  } else {
    map.set(key, [value]);
  }
}

function removeFromMultiMap<T>(
  map: Map<string, T[]>,
  key: string,
  predicate: (item: T) => boolean
): void {
  const existing = map.get(key);
  if (!existing) return;
  const filtered = existing.filter((item) => !predicate(item));
  if (filtered.length === 0) {
    map.delete(key);
  } else {
    map.set(key, filtered);
  }
}

/**
 * Returns true when `relativePath` is a test/spec file that should be skipped
 * during background indexing while `prismcop.navigation.indexTests` is `false`.
 * Shared helpers (`spec/support/**`, `test/support/**`, `*_helper.rb`) remain indexed.
 */
export function isSkippedTestFile(
  relativePath: string,
  indexTests: boolean
): boolean {
  if (indexTests) return false;
  const posix = normalizePosixPath(relativePath).replace(/^\.\//, "");
  if (
    posix === "spec/spec_helper.rb" ||
    posix === "spec/rails_helper.rb" ||
    posix === "test/test_helper.rb" ||
    posix.startsWith("spec/support/") ||
    posix.startsWith("test/support/")
  ) {
    return false;
  }
  const slash = posix.lastIndexOf("/");
  const base = (slash >= 0 ? posix.slice(slash + 1) : posix).toLowerCase();
  return base.endsWith("_spec.rb") || base.endsWith("_test.rb");
}

function filePriorityBucket(relativePath: string): number {
  const posix = normalizePosixPath(relativePath).replace(/^\.\//, "");
  if (posix.startsWith("app/") || posix.startsWith("lib/")) {
    return 0;
  }
  if (posix.startsWith("config/") || posix.startsWith("db/")) {
    return 1;
  }
  return 2;
}

export function sortFilesByPriority(
  files: readonly { filePath: string; relativePath: string }[]
): { filePath: string; relativePath: string }[] {
  return [...files].sort((a, b) => {
    const bucketDiff =
      filePriorityBucket(a.relativePath) - filePriorityBucket(b.relativePath);
    if (bucketDiff !== 0) return bucketDiff;
    return a.relativePath.localeCompare(b.relativePath);
  });
}

export interface DiskBackedFileRecord {
  filePath: string;
  relativePath: string;
  mtimeMs: number;
  size: number;
  symbols: IndexedSymbol[];
  classMetas: IndexedClassMeta[];
  references: IndexedReference[];
}

export interface IndexedReferenceEntry {
  filePath: string;
  relativePath: string;
  uri: string;
  ref: IndexedReference;
}

/**
 * In-memory symbol index strictly scoped to a single canonicalized `projectRoot`.
 * Maintains separate live RAM lookup maps (which may contain unsaved open buffers)
 * and disk-backed file records (which are persisted to `globalStorageUri` without
 * ever leaking unsaved dirty edits onto disk).
 */
export class ProjectSymbolIndex {
  readonly projectRoot: string;
  readonly projectKey: string;
  readonly byFile = new Map<string, IndexedSymbol[]>();
  readonly byName = new Map<string, IndexedSymbol[]>();
  readonly byQualifiedName = new Map<string, IndexedSymbol[]>();
  readonly classesByName = new Map<string, IndexedClassMeta[]>();
  readonly classesByQualifiedName = new Map<string, IndexedClassMeta[]>();
  readonly refsByName = new Map<string, IndexedReferenceEntry[]>();
  readonly schemaTablesByName = new Map<string, IndexedSchemaTable>();
  readonly routesByHelper = new Map<string, IndexedRoute[]>();
  private readonly refsByFile = new Map<string, IndexedReference[]>();
  private readonly classMetaByFile = new Map<string, IndexedClassMeta[]>();
  private readonly filePathByKey = new Map<string, string>();
  private readonly diskEntries = new Map<string, DiskBackedFileRecord>();
  private schemaMeta?: { mtimeMs: number; size: number };
  private routeFilesMeta: IndexedRouteFileStat[] = [];
  private allRoutesList: IndexedRoute[] = [];
  private diskDirty = false;

  constructor(projectRoot: string) {
    this.projectRoot = canonicalizePath(projectRoot);
    this.projectKey = normalizePathKey(this.projectRoot);
  }

  get fileCount(): number {
    return this.byFile.size;
  }

  get symbolCount(): number {
    let total = 0;
    for (const list of this.byFile.values()) {
      total += list.length;
    }
    return total;
  }

  get schemaTableCount(): number {
    return this.schemaTablesByName.size;
  }

  get routeCount(): number {
    return this.allRoutesList.length;
  }

  get isDiskDirty(): boolean {
    return this.diskDirty;
  }

  markDiskClean(): void {
    this.diskDirty = false;
  }

  markDiskDirty(): void {
    this.diskDirty = true;
  }

  hasFile(filePath: string): boolean {
    return this.byFile.has(normalizePathKey(filePath));
  }

  hasFileKey(fileKey: string): boolean {
    return this.byFile.has(fileKey);
  }

  getDiskFileMeta(
    filePath: string
  ): { mtimeMs: number; size: number } | undefined {
    const entry = this.diskEntries.get(normalizePathKey(filePath));
    if (!entry) return undefined;
    return { mtimeMs: entry.mtimeMs, size: entry.size };
  }

  getDiskFileEntries(): DiskBackedFileRecord[] {
    return [...this.diskEntries.values()];
  }

  getDiskFileKeys(): string[] {
    return [...this.diskEntries.keys()];
  }

  getSchemaMeta(): { mtimeMs: number; size: number } | undefined {
    return this.schemaMeta;
  }

  getSchemaTable(tableName: string): IndexedSchemaTable | undefined {
    return this.schemaTablesByName.get(tableName);
  }

  getAllSchemaTables(): IndexedSchemaTable[] {
    return [...this.schemaTablesByName.values()];
  }

  getSchemaSnapshot(): IndexedSchemaSnapshot | undefined {
    if (!this.schemaMeta) return undefined;
    return {
      mtimeMs: this.schemaMeta.mtimeMs,
      size: this.schemaMeta.size,
      tables: this.getAllSchemaTables(),
    };
  }

  setSchemaTables(
    tables: readonly IndexedSchemaTable[],
    mtimeMs: number,
    size: number,
    markDirty = true
  ): void {
    this.schemaTablesByName.clear();
    for (const table of tables) {
      this.schemaTablesByName.set(table.tableName, table);
    }
    this.schemaMeta = { mtimeMs, size };
    if (markDirty) {
      this.diskDirty = true;
    }
  }

  clearSchemaTables(markDirty = true): boolean {
    const had = this.schemaMeta !== undefined || this.schemaTablesByName.size > 0;
    this.schemaTablesByName.clear();
    this.schemaMeta = undefined;
    if (had && markDirty) {
      this.diskDirty = true;
    }
    return had;
  }

  getRouteFilesMeta(): readonly IndexedRouteFileStat[] {
    return this.routeFilesMeta;
  }

  getRoutesForHelper(helperBase: string): readonly IndexedRoute[] {
    return this.routesByHelper.get(helperBase) ?? [];
  }

  getRoutesSnapshot(): IndexedRoutesSnapshot | undefined {
    if (this.routeFilesMeta.length === 0) return undefined;
    return {
      routeFiles: [...this.routeFilesMeta],
      routes: [...this.allRoutesList],
    };
  }

  setRoutes(
    routes: readonly IndexedRoute[],
    routeFiles: readonly IndexedRouteFileStat[],
    markDirty = true
  ): void {
    this.routesByHelper.clear();
    this.allRoutesList = [...routes];
    this.routeFilesMeta = [...routeFiles];
    for (const route of routes) {
      addToMultiMap(this.routesByHelper, route.helperBase, route);
    }
    if (markDirty) {
      this.diskDirty = true;
    }
  }

  clearRoutes(markDirty = true): boolean {
    const had =
      this.routeFilesMeta.length > 0 || this.routesByHelper.size > 0;
    this.routesByHelper.clear();
    this.allRoutesList = [];
    this.routeFilesMeta = [];
    if (had && markDirty) {
      this.diskDirty = true;
    }
    return had;
  }

  /**
   * Updates ONLY the live RAM index for `filePath` (used for unsaved open buffers
   * so dirty edits never poison the persisted disk cache).
   */
  updateFile(
    filePath: string,
    symbols: IndexedSymbol[],
    classMetas: IndexedClassMeta[],
    references: IndexedReference[] = []
  ): void {
    const canonicalFile = canonicalizePath(filePath);
    const fileKey = normalizePathKey(canonicalFile);
    this.removeFileByKey(fileKey);

    this.filePathByKey.set(fileKey, canonicalFile);
    this.byFile.set(fileKey, symbols);
    for (const sym of symbols) {
      addToMultiMap(this.byName, sym.name, sym);
      addToMultiMap(this.byQualifiedName, sym.qualifiedName, sym);
    }

    if (classMetas.length > 0) {
      this.classMetaByFile.set(fileKey, classMetas);
      for (const meta of classMetas) {
        addToMultiMap(this.classesByName, meta.name, meta);
        addToMultiMap(this.classesByQualifiedName, meta.qualifiedName, meta);
      }
    }

    if (references.length > 0) {
      const relativePath =
        normalizePosixPath(computeRelativePath(this.projectRoot, canonicalFile)) ||
        canonicalFile;
      const uri = filePathToUri(canonicalFile);
      this.refsByFile.set(fileKey, references);
      for (const ref of references) {
        addToMultiMap(this.refsByName, ref.name, {
          filePath: canonicalFile,
          relativePath,
          uri,
          ref,
        });
      }
    }
  }

  /**
   * Records a disk-backed file entry for persistence and optionally updates
   * live RAM maps (set `updateRam = false` if the file has an open dirty buffer).
   */
  updateDiskFile(
    filePath: string,
    relativePath: string,
    mtimeMs: number,
    size: number,
    symbols: IndexedSymbol[],
    classMetas: IndexedClassMeta[],
    updateRam = true,
    markDirty = true,
    references: IndexedReference[] = []
  ): void {
    const canonicalFile = canonicalizePath(filePath);
    const fileKey = normalizePathKey(canonicalFile);
    const normalizedRel = normalizePosixPath(relativePath);

    if (!normalizedRel.startsWith("..") && normalizedRel.length > 0) {
      this.diskEntries.set(fileKey, {
        filePath: canonicalFile,
        relativePath: normalizedRel,
        mtimeMs,
        size,
        symbols,
        classMetas,
        references,
      });
      if (markDirty) {
        this.diskDirty = true;
      }
    }

    if (updateRam) {
      this.updateFile(canonicalFile, symbols, classMetas, references);
    }
  }

  /**
   * Hydrates disk-backed entries loaded from a persisted JSON snapshot without
   * marking the snapshot dirty. Skips RAM overwrite for any currently open file.
   */
  hydrateFromDisk(
    entries: readonly HydratedDiskFileEntry[],
    openFileKeys: ReadonlySet<string>,
    schemaTables?: IndexedSchemaSnapshot,
    routesSnapshot?: IndexedRoutesSnapshot
  ): void {
    for (const entry of entries) {
      const fileKey = normalizePathKey(entry.filePath);
      const isOpen = openFileKeys.has(fileKey);
      this.updateDiskFile(
        entry.filePath,
        entry.relativePath,
        entry.mtimeMs,
        entry.size,
        entry.symbols,
        entry.classMetas,
        !isOpen,
        false,
        entry.references
      );
    }
    if (schemaTables) {
      this.setSchemaTables(
        schemaTables.tables,
        schemaTables.mtimeMs,
        schemaTables.size,
        false
      );
    }
    if (routesSnapshot) {
      this.setRoutes(routesSnapshot.routes, routesSnapshot.routeFiles, false);
    }
  }

  /**
   * Serializes ONLY disk-backed entries into compact JSON-ready records
   * (zero repeated filePath/relativePath/uri/doc strings, zero unsaved edits).
   */
  serializeDiskEntries(): Record<string, DiskCacheFileEntry> {
    const files: Record<string, DiskCacheFileEntry> = {};
    for (const entry of this.diskEntries.values()) {
      files[entry.relativePath] = {
        mtimeMs: entry.mtimeMs,
        size: entry.size,
        symbols: compactSymbolsForDisk(entry.symbols),
        classes: compactClassMetasForDisk(entry.classMetas),
        refs: compactReferencesForDisk(entry.references),
      };
    }
    return files;
  }

  getIndexedFilePaths(): string[] {
    return [...this.filePathByKey.values()];
  }

  removeFile(filePath: string): void {
    const fileKey = normalizePathKey(filePath);
    this.removeFileByKey(fileKey);
    if (this.diskEntries.delete(fileKey)) {
      this.diskDirty = true;
    }
  }

  removeDiskFile(filePath: string, removeRam = true): boolean {
    const fileKey = normalizePathKey(filePath);
    const hadDisk = this.diskEntries.delete(fileKey);
    if (hadDisk) {
      this.diskDirty = true;
    }
    if (removeRam) {
      this.removeFileByKey(fileKey);
    }
    return hadDisk;
  }

  private removeFileByKey(fileKey: string): void {
    const oldSymbols = this.byFile.get(fileKey);
    if (oldSymbols) {
      const affectedNames = new Set<string>();
      const affectedQualified = new Set<string>();
      for (const sym of oldSymbols) {
        affectedNames.add(sym.name);
        affectedQualified.add(sym.qualifiedName);
      }
      for (const name of affectedNames) {
        removeFromMultiMap(
          this.byName,
          name,
          (s) => normalizePathKey(s.filePath) === fileKey
        );
      }
      for (const qn of affectedQualified) {
        removeFromMultiMap(
          this.byQualifiedName,
          qn,
          (s) => normalizePathKey(s.filePath) === fileKey
        );
      }
      this.byFile.delete(fileKey);
    }
    this.filePathByKey.delete(fileKey);

    const oldMetas = this.classMetaByFile.get(fileKey);
    if (oldMetas) {
      const affectedNames = new Set<string>();
      const affectedQualified = new Set<string>();
      for (const meta of oldMetas) {
        affectedNames.add(meta.name);
        affectedQualified.add(meta.qualifiedName);
      }
      for (const name of affectedNames) {
        removeFromMultiMap(
          this.classesByName,
          name,
          (m) => normalizePathKey(m.filePath) === fileKey
        );
      }
      for (const qn of affectedQualified) {
        removeFromMultiMap(
          this.classesByQualifiedName,
          qn,
          (m) => normalizePathKey(m.filePath) === fileKey
        );
      }
      this.classMetaByFile.delete(fileKey);
    }

    const oldRefs = this.refsByFile.get(fileKey);
    if (oldRefs) {
      const affectedRefNames = new Set<string>();
      for (const ref of oldRefs) {
        affectedRefNames.add(ref.name);
      }
      for (const name of affectedRefNames) {
        removeFromMultiMap(
          this.refsByName,
          name,
          (entry) => normalizePathKey(entry.filePath) === fileKey
        );
      }
      this.refsByFile.delete(fileKey);
    }
  }

  allSymbols(): IndexedSymbol[] {
    const out: IndexedSymbol[] = [];
    for (const list of this.byFile.values()) {
      for (const sym of list) {
        out.push(sym);
      }
    }
    return out;
  }

  clear(): void {
    this.byFile.clear();
    this.byName.clear();
    this.byQualifiedName.clear();
    this.classesByName.clear();
    this.classesByQualifiedName.clear();
    this.refsByName.clear();
    this.refsByFile.clear();
    this.schemaTablesByName.clear();
    this.schemaMeta = undefined;
    this.routesByHelper.clear();
    this.allRoutesList = [];
    this.routeFilesMeta = [];
    this.classMetaByFile.clear();
    this.filePathByKey.clear();
    this.diskEntries.clear();
    this.diskDirty = false;
  }
}

export interface IndexFileFromDiskOptions {
  expectedGeneration?: number;
  skipIfOpen?: boolean;
  skipIfUnchanged?: boolean;
  indexTests?: boolean;
}

export interface EnsureProjectIndexedOptions {
  maxFiles?: number;
  indexTests?: boolean;
  foreground?: boolean;
}

export interface ReconcileStats {
  hydratedFromDisk: boolean;
  skippedUnchanged: number;
  parsedFiles: number;
  evictedFiles: number;
}

export interface SymbolIndexSchedulerOptions {
  storagePath?: string;
  sliceBudgetMs?: number;
  sliceSleepMs?: number;
  activityPauseMs?: number;
  diskFlushDebounceMs?: number;
  watcherCoalesceMs?: number;
  maxHotProjects?: number;
  idleEvictMs?: number;
  now?: () => number;
  saveSnapshotOptions?: SaveSnapshotOptions;
}

interface ScanTaskState {
  generation: number;
  hydrated: boolean;
  reconcileDone: boolean;
  readyPromise: Promise<void>;
  reconcilePromise: Promise<void>;
  indexTests: boolean;
  maxFiles: number;
  excludeSignature: string;
}

interface QueuedWatcherEvent {
  filePath: string;
  changeType: FileChangeType;
  config?: WorkspaceConfig;
  indexTests: boolean;
}

/**
 * Coordinates per-project `ProjectSymbolIndex` instances, persistent JSON disk
 * caching with `stat`-only warm-boot reconciliation, time-budgeted CPU slicing,
 * user-activity pausing, watcher burst coalescing, and LRU idle RAM eviction.
 */
export class WorkspaceSymbolIndexManager {
  private readonly projects = new Map<string, ProjectSymbolIndex>();
  private readonly knownProjectRoots = new Map<string, string>();
  private readonly scanTasks = new Map<string, ScanTaskState>();
  private readonly generations = new Map<string, number>();
  private readonly openFileKeys = new Set<string>();
  private readonly projectPinCounts = new Map<string, number>();
  private readonly activeIdleWaiters = new Map<string, Set<() => void>>();
  private readonly lastAccessedAt = new Map<string, number>();
  private readonly evictingKeys = new Set<string>();
  private readonly diskFlushTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly diskFlushInFlight = new Map<string, Promise<void>>();
  private readonly pendingWatcherEvents = new Map<
    string,
    Map<string, QueuedWatcherEvent>
  >();
  private readonly watcherTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly watcherDrainInFlight = new Map<string, Promise<void>>();
  private readonly lastReconcileStats = new Map<string, ReconcileStats>();

  private storagePath?: string;
  private readonly sliceBudgetMs: number;
  private readonly sliceSleepMs: number;
  private readonly activityPauseMs: number;
  private readonly diskFlushDebounceMs: number;
  private readonly watcherCoalesceMs: number;
  private readonly maxHotProjects: number;
  private readonly idleEvictMs: number;
  private readonly now: () => number;
  private readonly saveSnapshotOptions?: SaveSnapshotOptions;

  private lastUserActivityAt = -Infinity;
  private disposed = false;

  constructor(options: SymbolIndexSchedulerOptions = {}) {
    const isTestEnv = Boolean(process.env["VITEST"]);
    this.storagePath = options.storagePath;
    this.sliceBudgetMs = options.sliceBudgetMs ?? DEFAULT_SLICE_BUDGET_MS;
    this.sliceSleepMs =
      options.sliceSleepMs ?? (isTestEnv ? 0 : DEFAULT_SLICE_SLEEP_MS);
    this.activityPauseMs =
      options.activityPauseMs ?? (isTestEnv ? 0 : DEFAULT_ACTIVITY_PAUSE_MS);
    this.diskFlushDebounceMs =
      options.diskFlushDebounceMs ??
      (isTestEnv ? 50 : DEFAULT_DISK_FLUSH_DEBOUNCE_MS);
    this.watcherCoalesceMs =
      options.watcherCoalesceMs ?? (isTestEnv ? 30 : DEFAULT_WATCHER_COALESCE_MS);
    this.maxHotProjects = Math.max(
      1,
      options.maxHotProjects ?? DEFAULT_MAX_HOT_PROJECTS
    );
    this.idleEvictMs = options.idleEvictMs ?? DEFAULT_IDLE_EVICT_MS;
    this.now = options.now ?? (() => Date.now());
    this.saveSnapshotOptions = options.saveSnapshotOptions;
  }

  setStoragePath(storagePath?: string): void {
    this.storagePath =
      typeof storagePath === "string" && storagePath.trim().length > 0
        ? storagePath.trim()
        : undefined;
  }

  getStoragePath(): string | undefined {
    return this.storagePath;
  }

  /**
   * Signals active typing or interactive navigation so background scan/reconcile
   * slices pause for `activityPauseMs` (1000ms in production).
   */
  notifyUserActivity(): void {
    this.lastUserActivityAt = this.now();
  }

  getLastReconcileStats(projectRoot: string): ReconcileStats | undefined {
    return this.lastReconcileStats.get(normalizePathKey(projectRoot));
  }

  hasProjectInMemory(projectRoot: string): boolean {
    return this.projects.has(normalizePathKey(projectRoot));
  }

  getProjectStats(projectRoot: string): {
    schemaVersion: number;
    indexedFiles: number;
    symbols: number;
    schemaTables: number;
    routes: number;
    loaded: boolean;
  } {
    const idx = this.projects.get(normalizePathKey(projectRoot));
    if (!idx) {
      return {
        schemaVersion: 3,
        indexedFiles: 0,
        symbols: 0,
        schemaTables: 0,
        routes: 0,
        loaded: false,
      };
    }
    return {
      schemaVersion: 3,
      indexedFiles: idx.fileCount,
      symbols: idx.symbolCount,
      schemaTables: idx.schemaTableCount,
      routes: idx.routeCount,
      loaded: true,
    };
  }

  getKnownProjectRoots(): string[] {
    return [...this.knownProjectRoots.values()];
  }

  /**
   * Ref-counted foreground pin protecting `projectRoot` from LRU/idle eviction
   * and immediately waking any active background idle sleep for that project.
   */
  pinProject(projectRoot: string): void {
    this.pinProjectKey(normalizePathKey(projectRoot));
  }

  /**
   * Releases one foreground pin on `projectRoot`.
   */
  unpinProject(projectRoot: string): void {
    this.unpinProjectKey(normalizePathKey(projectRoot));
  }

  private pinProjectKey(key: string): void {
    this.projectPinCounts.set(key, (this.projectPinCounts.get(key) ?? 0) + 1);
    this.wakeIdleWaiters(key);
  }

  private unpinProjectKey(key: string): void {
    const current = this.projectPinCounts.get(key) ?? 0;
    if (current <= 1) {
      this.projectPinCounts.delete(key);
    } else {
      this.projectPinCounts.set(key, current - 1);
    }
  }

  private isProjectPinned(key: string): boolean {
    return (this.projectPinCounts.get(key) ?? 0) > 0;
  }

  getProjectIndex(projectRoot: string): ProjectSymbolIndex {
    const key = normalizePathKey(projectRoot);
    let idx = this.projects.get(key);
    if (!idx) {
      idx = new ProjectSymbolIndex(projectRoot);
      this.projects.set(key, idx);
    }
    this.knownProjectRoots.set(key, idx.projectRoot);
    this.touchProject(key);
    return idx;
  }

  getAllProjectIndexes(): ProjectSymbolIndex[] {
    return [...this.projects.values()];
  }

  markFileOpen(filePath: string): void {
    this.openFileKeys.add(normalizePathKey(filePath));
  }

  markFileClosed(filePath: string): void {
    this.openFileKeys.delete(normalizePathKey(filePath));
  }

  isFileOpen(filePath: string): boolean {
    return this.openFileKeys.has(normalizePathKey(filePath));
  }

  private touchProject(key: string): void {
    this.lastAccessedAt.set(key, this.now());
    if (
      this.storagePath &&
      this.projects.size - this.evictingKeys.size > this.maxHotProjects
    ) {
      void this.evictIdleProjectsByKey(key).catch(() => {});
    }
  }

  private projectHasOpenFiles(index: ProjectSymbolIndex): boolean {
    for (const fileKey of this.openFileKeys) {
      if (index.hasFileKey(fileKey)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Evicts idle or excess LRU `ProjectSymbolIndex` instances from RAM when disk
   * persistence is enabled (keeping at most `maxHotProjects` hot in memory).
   * Always flushes dirty snapshots to disk prior to dropping RAM entries.
   */
  async evictIdleProjects(protectedProjectRoot?: string): Promise<string[]> {
    const protectedKey = protectedProjectRoot
      ? normalizePathKey(protectedProjectRoot)
      : undefined;
    return this.evictIdleProjectsByKey(protectedKey);
  }

  private async evictIdleProjectsByKey(
    protectedKey?: string
  ): Promise<string[]> {
    if (!this.storagePath || this.disposed) return [];

    const nowMs = this.now();
    const candidates: Array<{ key: string; lastAccess: number }> = [];
    const toEvict = new Set<string>();

    for (const [key, index] of this.projects.entries()) {
      if (key === protectedKey) continue;
      if (this.evictingKeys.has(key)) continue;
      if (this.isProjectPinned(key)) continue;
      if (this.projectHasOpenFiles(index)) continue;
      const scanTask = this.scanTasks.get(key);
      if (scanTask && !scanTask.hydrated) continue;

      const lastAccess = this.lastAccessedAt.get(key) ?? 0;
      if (nowMs - lastAccess >= this.idleEvictMs) {
        toEvict.add(key);
      } else {
        candidates.push({ key, lastAccess });
      }
    }

    const remainingAfterTtl =
      this.projects.size - toEvict.size - this.evictingKeys.size;
    if (remainingAfterTtl > this.maxHotProjects) {
      candidates.sort((a, b) => a.lastAccess - b.lastAccess);
      let excess = remainingAfterTtl - this.maxHotProjects;
      for (const cand of candidates) {
        if (excess <= 0) break;
        toEvict.add(cand.key);
        excess--;
      }
    }

    const evictedRoots: string[] = [];
    for (const key of toEvict) {
      const index = this.projects.get(key);
      if (!index) continue;
      const accessAtStart = this.lastAccessedAt.get(key);
      this.evictingKeys.add(key);
      try {
        await this.flushDiskCacheByKey(key);
        // Re-verify project wasn't re-accessed or opened while flushing
        if (
          this.disposed ||
          key === protectedKey ||
          this.isProjectPinned(key) ||
          this.lastAccessedAt.get(key) !== accessAtStart
        ) {
          continue;
        }
        const currentIndex = this.projects.get(key);
        if (!currentIndex || this.projectHasOpenFiles(currentIndex)) {
          continue;
        }

        // Cancel background scan/reconcile & timers, then drop from RAM
        this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
        this.wakeIdleWaiters(key);
        this.cancelDiskFlushTimer(key);
        this.cancelWatcherTimer(key);
        this.pendingWatcherEvents.delete(key);
        this.scanTasks.delete(key);
        this.projects.delete(key);
        this.lastAccessedAt.delete(key);
        evictedRoots.push(currentIndex.projectRoot);
      } finally {
        this.evictingKeys.delete(key);
      }
    }

    return evictedRoots;
  }

  /**
   * Prunes indexed files that match updated `AllCops.Exclude` patterns or
   * `prismcop.navigation.indexTests = false`.
   */
  pruneExcludedFiles(
    projectRoot: string,
    config: WorkspaceConfig,
    indexTests: boolean = DEFAULT_NAVIGATION_INDEX_TESTS
  ): void {
    const key = normalizePathKey(projectRoot);
    const index = this.projects.get(key);
    if (!index) return;

    const checkedKeys = new Set<string>();
    const allPaths = [
      ...index.getIndexedFilePaths(),
      ...index.getDiskFileEntries().map((e) => e.filePath),
    ];

    let changedDisk = false;
    for (const filePath of allPaths) {
      const fileKey = normalizePathKey(filePath);
      if (checkedKeys.has(fileKey)) continue;
      checkedKeys.add(fileKey);

      const rel = computeRelativePath(index.projectRoot, filePath);
      const excludedByConfig = isFileExcluded(
        filePath,
        index.projectRoot,
        config
      );
      const skippedTest = isSkippedTestFile(rel, indexTests);

      if (excludedByConfig) {
        if (index.removeDiskFile(filePath, true)) {
          changedDisk = true;
        }
      } else if (skippedTest) {
        // Keep open spec/test tabs in RAM, but evict from disk cache & closed RAM
        const isOpen = this.openFileKeys.has(fileKey);
        if (index.removeDiskFile(filePath, !isOpen)) {
          changedDisk = true;
        }
      }
    }

    if (changedDisk) {
      this.scheduleDiskFlush(key);
    }
  }

  /**
   * Synchronously updates a project's live RAM index from an already-parsed
   * open Ruby AST. Never writes unsaved edits into the disk snapshot.
   */
  indexParsedDocument(
    projectRoot: string,
    filePath: string,
    parsed: ParsedRubyDocument
  ): void {
    if (this.disposed) return;
    const index = this.getProjectIndex(projectRoot);
    const canonicalFile = canonicalizePath(filePath);
    const rel = normalizePosixPath(
      computeRelativePath(index.projectRoot, canonicalFile)
    );
    // M2: Never pollute RAM `byFile`/`refsByName` with `db/schema.rb` or `config/routes*.rb`
    if (rel === "db/schema.rb" || isRailsRouteFile(rel)) {
      return;
    }
    const { symbols, classMetas, references } = extractFileSymbols(
      parsed,
      canonicalFile,
      index.projectRoot
    );
    index.updateFile(canonicalFile, symbols, classMetas, references);
  }

  /**
   * Refreshes RAM-only route helpers from an open/unsaved `config/routes*.rb`
   * editor buffer without marking the disk snapshot dirty or polluting `byFile`.
   */
  async updateOpenRoutesBuffer(
    projectRoot: string,
    filePath: string,
    sourceText: string,
    config?: WorkspaceConfig
  ): Promise<void> {
    if (this.disposed) return;
    const index = this.getProjectIndex(projectRoot);
    const canonicalFile = canonicalizePath(filePath);
    const fileKey = normalizePathKey(canonicalFile);
    if (!this.openFileKeys.has(fileKey)) return;

    const parsedSnapshot = await parseProjectRoutes(index.projectRoot, {
      targetRubyVersion: config?.targetRubyVersion ?? 3.3,
      readFileText: async (absPath: string) =>
        normalizePathKey(absPath) === fileKey ? sourceText : undefined,
    });
    if (this.disposed || !this.openFileKeys.has(fileKey)) return;
    if (!parsedSnapshot) return;

    // Preserve disk `routeFilesMeta` and keep `markDirty = false` so unsaved
    // edits stay strictly in RAM and never poison the disk cache.
    index.setRoutes(parsedSnapshot.routes, index.getRouteFilesMeta(), false);
  }

  /**
   * Updates both live RAM and disk-backed snapshot state when a file is saved
   * (`onDidSave`), recording its on-disk `(mtimeMs, size)`.
   */
  async indexSavedDocument(
    projectRoot: string,
    filePath: string,
    parsed: ParsedRubyDocument,
    config?: WorkspaceConfig,
    indexTests: boolean = DEFAULT_NAVIGATION_INDEX_TESTS
  ): Promise<void> {
    if (this.disposed) return;
    const index = this.getProjectIndex(projectRoot);
    const canonicalFile = canonicalizePath(filePath);
    const rel = normalizePosixPath(
      computeRelativePath(index.projectRoot, canonicalFile)
    );
    if (rel === "db/schema.rb") {
      await this.reconcileSchemaFile(index, index.projectKey, undefined, config);
      return;
    }
    if (isRailsRouteFile(rel)) {
      await this.reconcileRoutesFiles(
        index,
        index.projectKey,
        undefined,
        config,
        false
      );
      return;
    }

    const { symbols, classMetas, references } = extractFileSymbols(
      parsed,
      canonicalFile,
      index.projectRoot
    );
    index.updateFile(canonicalFile, symbols, classMetas, references);

    if (
      (config && isFileExcluded(canonicalFile, index.projectRoot, config)) ||
      isSkippedTestFile(rel, indexTests)
    ) {
      return;
    }

    try {
      const stats = await stat(canonicalFile);
      if (this.disposed || !stats.isFile()) return;
      index.updateDiskFile(
        canonicalFile,
        rel,
        stats.mtimeMs,
        stats.size,
        symbols,
        classMetas,
        false,
        true,
        references
      );
      this.scheduleDiskFlush(index.projectKey);
    } catch {
      // Non-fatal if file cannot be stat'd immediately after save
    }
  }

  /**
   * Reads a single `.rb` file from disk and updates its project index entry.
   * Skips `readFile` + WASM parse when `(mtimeMs, size)` matches the cached entry
   * (`skipIfUnchanged`), and re-verifies generation cancellation and open-buffer
   * guards after every async boundary so stale disk reads never clobber live edits.
   */
  async indexFileFromDisk(
    projectRoot: string,
    filePath: string,
    config?: WorkspaceConfig,
    options: IndexFileFromDiskOptions = {}
  ): Promise<"parsed" | "unchanged" | "skipped" | "removed"> {
    const projectKey = normalizePathKey(projectRoot);
    const canonicalFile = canonicalizePath(filePath);
    const fileKey = normalizePathKey(canonicalFile);

    const isCancelledOrDisposed = (): boolean =>
      this.disposed ||
      (options.expectedGeneration !== undefined &&
        this.isCancelled(projectKey, options.expectedGeneration));

    const shouldAbort = (): boolean =>
      isCancelledOrDisposed() ||
      (options.skipIfOpen === true && this.openFileKeys.has(fileKey));

    if (isCancelledOrDisposed()) return "skipped";

    const index = this.getProjectIndex(projectRoot);
    const rel = normalizePosixPath(
      computeRelativePath(index.projectRoot, canonicalFile)
    );

    // `db/schema.rb` is generated on disk by migrations; reconcile even if open in a tab
    if (rel === "db/schema.rb") {
      return this.reconcileSchemaFile(
        index,
        projectKey,
        options.expectedGeneration,
        config
      );
    }

    // `config/routes.rb` and `config/routes/**/*.rb` update route helpers immediately
    if (isRailsRouteFile(rel)) {
      return this.reconcileRoutesFiles(
        index,
        projectKey,
        options.expectedGeneration,
        config,
        options.skipIfUnchanged ?? true
      );
    }

    if (shouldAbort()) return "skipped";

    if (config && isFileExcluded(canonicalFile, index.projectRoot, config)) {
      index.removeDiskFile(canonicalFile, !this.openFileKeys.has(fileKey));
      return "removed";
    }
    if (
      options.indexTests !== undefined &&
      isSkippedTestFile(rel, options.indexTests)
    ) {
      index.removeDiskFile(canonicalFile, !this.openFileKeys.has(fileKey));
      return "removed";
    }

    try {
      const stats = await stat(canonicalFile);
      if (shouldAbort()) return "skipped";
      if (!stats.isFile() || stats.size > MAX_INDEXABLE_FILE_BYTES) {
        return "skipped";
      }

      if (options.skipIfUnchanged) {
        const cached = index.getDiskFileMeta(canonicalFile);
        if (
          cached &&
          Math.abs(cached.mtimeMs - stats.mtimeMs) < 1 &&
          cached.size === stats.size
        ) {
          return "unchanged";
        }
      }

      const source = await readFile(canonicalFile, "utf8");
      if (shouldAbort()) return "skipped";
      const parsed = await parseRuby(source, {
        targetRubyVersion: config?.targetRubyVersion ?? 3.3,
        filepath: canonicalFile,
      });
      if (shouldAbort()) return "skipped";
      const { symbols, classMetas, references } = extractFileSymbols(
        parsed,
        canonicalFile,
        index.projectRoot
      );
      if (shouldAbort()) return "skipped";

      index.updateDiskFile(
        canonicalFile,
        rel,
        stats.mtimeMs,
        stats.size,
        symbols,
        classMetas,
        true,
        true,
        references
      );
      this.scheduleDiskFlush(projectKey);
      return "parsed";
    } catch (err: unknown) {
      // Remove stale entries if the file disappeared from disk (ENOENT)
      if (
        !shouldAbort() &&
        err &&
        typeof err === "object" &&
        "code" in err &&
        (err as { code?: string }).code === "ENOENT"
      ) {
        index.removeDiskFile(canonicalFile, true);
        this.scheduleDiskFlush(projectKey);
        return "removed";
      }
      return "skipped";
    }
  }

  private async reconcileRoutesFiles(
    index: ProjectSymbolIndex,
    projectKey: string,
    expectedGeneration: number | undefined,
    config?: WorkspaceConfig,
    skipIfUnchanged = true
  ): Promise<"parsed" | "unchanged" | "skipped" | "removed"> {
    const cancelled = (): boolean =>
      this.disposed ||
      (expectedGeneration !== undefined &&
        this.isCancelled(projectKey, expectedGeneration));

    if (cancelled()) return "skipped";

    const cachedFiles = index.getRouteFilesMeta();
    if (skipIfUnchanged && cachedFiles.length > 0) {
      let allMatch = true;
      for (const rf of cachedFiles) {
        const abs = path.resolve(
          index.projectRoot,
          ...normalizePosixPath(rf.relativePath).split("/")
        );
        const isMissingSentinel = rf.mtimeMs === -1 && rf.size === -1;
        try {
          const s = await stat(abs);
          if (cancelled()) return "skipped";
          if (isMissingSentinel) {
            if (s.isFile()) {
              allMatch = false;
              break;
            }
            continue;
          }
          if (
            !s.isFile() ||
            Math.abs(rf.mtimeMs - s.mtimeMs) >= 1 ||
            rf.size !== s.size
          ) {
            allMatch = false;
            break;
          }
        } catch {
          if (isMissingSentinel) {
            continue;
          }
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        return "unchanged";
      }
    }

    const parsedSnapshot = await parseProjectRoutes(index.projectRoot, {
      targetRubyVersion: config?.targetRubyVersion ?? 3.3,
    });
    if (cancelled()) return "skipped";

    if (!parsedSnapshot) {
      if (index.clearRoutes(true)) {
        this.scheduleDiskFlush(projectKey);
        return "removed";
      }
      return "skipped";
    }

    index.setRoutes(parsedSnapshot.routes, parsedSnapshot.routeFiles, true);
    this.scheduleDiskFlush(projectKey);
    return "parsed";
  }

  removeFile(projectRoot: string, filePath: string): void {
    const key = normalizePathKey(projectRoot);
    const index = this.projects.get(key);
    if (index) {
      const rel = normalizePosixPath(
        computeRelativePath(index.projectRoot, canonicalizePath(filePath))
      );
      if (rel === "db/schema.rb") {
        if (index.clearSchemaTables(true)) {
          this.scheduleDiskFlush(key);
        }
        return;
      }
      if (isRailsRouteFile(rel)) {
        if (rel === "config/routes.rb") {
          if (index.clearRoutes(true)) {
            this.scheduleDiskFlush(key);
          }
        } else {
          // Drawn route file deleted -> force re-parse from main `config/routes.rb`
          void this.reconcileRoutesFiles(index, key, undefined, undefined, false);
        }
        return;
      }
      index.removeFile(filePath);
      if (index.isDiskDirty) {
        this.scheduleDiskFlush(key);
      }
    }
  }

  private async reconcileSchemaFile(
    index: ProjectSymbolIndex,
    projectKey: string,
    expectedGeneration: number | undefined,
    config?: WorkspaceConfig
  ): Promise<"parsed" | "unchanged" | "skipped" | "removed"> {
    const cancelled = (): boolean =>
      this.disposed ||
      (expectedGeneration !== undefined &&
        this.isCancelled(projectKey, expectedGeneration));

    if (cancelled()) return "skipped";
    const schemaPath = path.join(index.projectRoot, "db", "schema.rb");

    try {
      const stats = await stat(schemaPath);
      if (cancelled()) return "skipped";
      if (!stats.isFile() || stats.size > MAX_INDEXABLE_FILE_BYTES * 4) {
        return "skipped";
      }

      const cached = index.getSchemaMeta();
      if (
        cached &&
        Math.abs(cached.mtimeMs - stats.mtimeMs) < 1 &&
        cached.size === stats.size
      ) {
        return "unchanged";
      }

      const source = await readFile(schemaPath, "utf8");
      if (cancelled()) return "skipped";
      const parsed = await parseRuby(source, {
        targetRubyVersion: config?.targetRubyVersion ?? 3.3,
        filepath: schemaPath,
      });
      if (cancelled()) return "skipped";
      const tables = parseSchemaFile(parsed);
      if (cancelled()) return "skipped";

      index.setSchemaTables(tables, stats.mtimeMs, stats.size, true);
      this.scheduleDiskFlush(projectKey);
      return "parsed";
    } catch (err: unknown) {
      if (
        !cancelled() &&
        err &&
        typeof err === "object" &&
        "code" in err &&
        (err as { code?: string }).code === "ENOENT"
      ) {
        if (index.clearSchemaTables(true)) {
          this.scheduleDiskFlush(projectKey);
          return "removed";
        }
      }
      return "skipped";
    }
  }

  /**
   * Buffers `DidChangeWatchedFiles` `.rb` create/change/delete events per project
   * over a `watcherCoalesceMs` (300ms) quiet window and drains them through the
   * same `8ms` time-budgeted CPU slice loop.
   */
  enqueueWatchedFileChange(
    projectRoot: string,
    filePath: string,
    changeType: FileChangeType,
    config?: WorkspaceConfig,
    indexTests: boolean = DEFAULT_NAVIGATION_INDEX_TESTS
  ): void {
    if (this.disposed) return;
    const projectKey = normalizePathKey(projectRoot);
    // Do not spin up a partial 1-file index for an unloaded or evicted project;
    // warm boot + stat-only reconciliation will pick up changes on next access.
    if (!this.projects.has(projectKey)) return;
    const canonicalFile = canonicalizePath(filePath);
    const fileKey = normalizePathKey(canonicalFile);

    let queue = this.pendingWatcherEvents.get(projectKey);
    if (!queue) {
      queue = new Map<string, QueuedWatcherEvent>();
      this.pendingWatcherEvents.set(projectKey, queue);
    }
    queue.set(fileKey, {
      filePath: canonicalFile,
      changeType,
      config,
      indexTests,
    });

    this.cancelWatcherTimer(projectKey);
    const timer = setTimeout(() => {
      this.watcherTimers.delete(projectKey);
      void this.drainWatchedEvents(projectRoot, projectKey);
    }, this.watcherCoalesceMs);
    timer.unref?.();
    this.watcherTimers.set(projectKey, timer);
  }

  /**
   * Immediately flushes any buffered watcher events for `projectRoot` (or all
   * projects if omitted) and awaits their completion.
   */
  async flushWatchedChanges(projectRoot?: string): Promise<void> {
    if (projectRoot) {
      const key = normalizePathKey(projectRoot);
      this.cancelWatcherTimer(key);
      await this.drainWatchedEvents(projectRoot, key);
      return;
    }

    const keys = new Set<string>([
      ...this.pendingWatcherEvents.keys(),
      ...this.watcherTimers.keys(),
      ...this.watcherDrainInFlight.keys(),
    ]);
    const promises: Promise<void>[] = [];
    for (const key of keys) {
      this.cancelWatcherTimer(key);
      const root = this.projects.get(key)?.projectRoot;
      if (root) {
        promises.push(this.drainWatchedEvents(root, key));
      } else {
        this.pendingWatcherEvents.delete(key);
      }
    }
    await Promise.all(promises);
  }

  private drainWatchedEvents(
    projectRoot: string,
    projectKey: string
  ): Promise<void> {
    const prev = this.watcherDrainInFlight.get(projectKey) ?? Promise.resolve();
    const next = prev.then(async () => {
      while (!this.disposed) {
        if (!this.projects.has(projectKey)) {
          this.pendingWatcherEvents.delete(projectKey);
          return;
        }
        const pending = this.pendingWatcherEvents.get(projectKey);
        if (!pending || pending.size === 0) {
          this.pendingWatcherEvents.delete(projectKey);
          return;
        }
        const batch = [...pending.values()];
        pending.clear();

        let sliceStart = this.now();
        for (const ev of batch) {
          if (this.disposed) return;
          await this.waitForUserIdle(projectKey, () => this.disposed);
          if (this.disposed) return;

          const fileKey = normalizePathKey(ev.filePath);
          const rel = normalizePosixPath(
            computeRelativePath(projectRoot, ev.filePath)
          );
          const isSpecialDiskFile =
            rel === "db/schema.rb" || isRailsRouteFile(rel);
          if (ev.changeType === FileChangeType.Deleted) {
            if (isSpecialDiskFile || !this.openFileKeys.has(fileKey)) {
              this.removeFile(projectRoot, ev.filePath);
            }
          } else if (isSpecialDiskFile || !this.openFileKeys.has(fileKey)) {
            await this.indexFileFromDisk(projectRoot, ev.filePath, ev.config, {
              skipIfOpen: !isSpecialDiskFile,
              skipIfUnchanged: false,
              indexTests: ev.indexTests,
            });
          }

          if (this.now() - sliceStart >= this.sliceBudgetMs) {
            await sleepMs(this.sliceSleepMs);
            sliceStart = this.now();
          }
        }
      }
    });

    this.watcherDrainInFlight.set(projectKey, next);
    void next.finally(() => {
      if (this.watcherDrainInFlight.get(projectKey) === next) {
        this.watcherDrainInFlight.delete(projectKey);
      }
    });
    return next;
  }

  /**
   * Ensures `projectRoot` is indexed.
   * - On **warm boot** (valid disk snapshot in `storagePath`): hydrates RAM
   *   immediately so Go-to-Definition/Hover/Workspace Symbols work in <150ms,
   *   then runs a quiet `stat`-only incremental reconciliation pass in the background.
   * - On **cold boot**: runs a priority-ordered, time-budgeted (`8ms` work / `16ms` sleep)
   *   initial scan and persists a compact disk snapshot afterward.
   */
  ensureProjectIndexed(
    projectRoot: string,
    config?: WorkspaceConfig,
    maxFilesOrOptions: number | EnsureProjectIndexedOptions = DEFAULT_NAVIGATION_MAX_FILES
  ): Promise<void> {
    if (this.disposed) return Promise.resolve();

    const opts: EnsureProjectIndexedOptions =
      typeof maxFilesOrOptions === "number"
        ? { maxFiles: maxFilesOrOptions }
        : maxFilesOrOptions;
    const maxFiles = Math.max(1, opts.maxFiles ?? DEFAULT_NAVIGATION_MAX_FILES);
    const indexTests = opts.indexTests ?? DEFAULT_NAVIGATION_INDEX_TESTS;
    const foreground = opts.foreground ?? false;
    const excludeSignature = computeExcludeSignature(config);

    const key = normalizePathKey(projectRoot);
    this.knownProjectRoots.set(key, canonicalizePath(projectRoot));
    this.touchProject(key);

    const existing = this.scanTasks.get(key);
    const needsReconcile =
      !existing ||
      (indexTests && !existing.indexTests) ||
      maxFiles > existing.maxFiles ||
      excludeSignature !== existing.excludeSignature;

    if (existing && !needsReconcile) {
      if (foreground && !existing.hydrated) {
        this.pinProjectKey(key);
        void existing.readyPromise.finally(() => {
          this.unpinProjectKey(key);
        });
      }
      return existing.readyPromise;
    }

    const generation = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, generation);
    this.wakeIdleWaiters(key);
    const index = this.getProjectIndex(projectRoot);

    let pinnedForColdBoot = false;
    if (foreground) {
      this.pinProjectKey(key);
      pinnedForColdBoot = true;
    }

    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    const state: ScanTaskState = {
      generation,
      hydrated: false,
      reconcileDone: false,
      readyPromise,
      reconcilePromise: Promise.resolve(),
      indexTests,
      maxFiles,
      excludeSignature,
    };

    const run = async (): Promise<void> => {
      const stats: ReconcileStats = {
        hydratedFromDisk: false,
        skippedUnchanged: 0,
        parsedFiles: 0,
        evictedFiles: 0,
      };
      let readyResolved = false;
      const markReady = () => {
        if (!readyResolved) {
          readyResolved = true;
          state.hydrated = true;
          if (pinnedForColdBoot) {
            pinnedForColdBoot = false;
            this.unpinProjectKey(key);
          }
          resolveReady();
        }
      };

      try {
        // 1. Attempt instant warm boot from persisted disk snapshot
        if (this.storagePath && index.getDiskFileEntries().length === 0) {
          const snapshot = await loadProjectSnapshot(
            this.storagePath,
            index.projectRoot
          );
          if (this.isCancelled(key, generation)) return;
          if (snapshot !== null) {
            const validEntries: HydratedDiskFileEntry[] = [];
            let prunedOnLoad = false;
            for (const entry of snapshot.files) {
              if (
                (config &&
                  isFileExcluded(entry.filePath, index.projectRoot, config)) ||
                isSkippedTestFile(entry.relativePath, indexTests)
              ) {
                prunedOnLoad = true;
                continue;
              }
              validEntries.push(entry);
            }
            index.hydrateFromDisk(
              validEntries,
              this.openFileKeys,
              snapshot.schemaTables,
              snapshot.routesSnapshot
            );
            if (prunedOnLoad) {
              index.markDiskDirty();
            }
            stats.hydratedFromDisk = true;
            // Warm boot: unblock interactive requests immediately!
            markReady();
          }
        } else if (index.getDiskFileEntries().length > 0) {
          // Already hydrated in RAM (e.g., indexTests flipped false -> true)
          stats.hydratedFromDisk = true;
          markReady();
        }

        // 1b. Reconcile `<projectRoot>/db/schema.rb` and `<projectRoot>/config/routes.rb`
        //     (explicitly indexed even if excluded from linting)
        await this.reconcileSchemaFile(index, key, generation, config);
        if (this.isCancelled(key, generation)) return;
        await this.reconcileRoutesFiles(index, key, generation, config);
        if (this.isCancelled(key, generation)) return;

        // 2. Collect workspace `.rb` files (priority ordered: app/ & lib/ first)
        const discovered = await this.collectProjectRubyFiles(
          index.projectRoot,
          config,
          maxFiles,
          indexTests,
          () => this.isCancelled(key, generation)
        );
        if (this.isCancelled(key, generation)) return;

        const seenFileKeys = new Set<string>();
        let sliceStart = this.now();

        for (const item of discovered) {
          if (this.isCancelled(key, generation)) return;

          // Respect typing/interactive pause for background slices
          await this.waitForUserIdle(key, () =>
            this.isCancelled(key, generation)
          );
          if (this.isCancelled(key, generation)) return;

          const fileKey = normalizePathKey(item.filePath);
          seenFileKeys.add(fileKey);

          // Never overwrite live unsaved open-editor buffer symbols
          if (this.openFileKeys.has(fileKey) && index.hasFileKey(fileKey)) {
            continue;
          }

          const outcome = await this.indexFileFromDisk(
            index.projectRoot,
            item.filePath,
            config,
            {
              expectedGeneration: generation,
              skipIfOpen: true,
              skipIfUnchanged: true,
              indexTests,
            }
          );
          if (outcome === "unchanged") {
            stats.skippedUnchanged++;
          } else if (outcome === "parsed") {
            stats.parsedFiles++;
          }

          if (this.now() - sliceStart >= this.sliceBudgetMs) {
            await sleepMs(this.sliceSleepMs);
            sliceStart = this.now();
          }
        }

        if (this.isCancelled(key, generation)) return;

        // 3. Evict any cached files that were deleted or newly excluded on disk
        for (const cachedEntry of index.getDiskFileEntries()) {
          const cachedKey = normalizePathKey(cachedEntry.filePath);
          if (!seenFileKeys.has(cachedKey)) {
            const isOpen = this.openFileKeys.has(cachedKey);
            if (index.removeDiskFile(cachedEntry.filePath, !isOpen)) {
              stats.evictedFiles++;
            }
          }
        }

        // Ensure hydrated flag is set prior to scheduling flush on cold boot
        markReady();
        if (index.isDiskDirty) {
          this.scheduleDiskFlush(key);
        }

        this.lastReconcileStats.set(key, stats);
      } finally {
        markReady();
        if (!this.isCancelled(key, generation)) {
          state.reconcileDone = true;
        }
      }
    };

    state.reconcilePromise = run();
    this.scanTasks.set(key, state);
    return state.readyPromise;
  }

  /**
   * Awaits completion of any background reconciliation pass for `projectRoot`.
   */
  async waitForReconciliation(projectRoot: string): Promise<void> {
    const task = this.scanTasks.get(normalizePathKey(projectRoot));
    if (task) {
      await task.reconcilePromise;
    }
  }

  /**
   * Flushes dirty disk cache snapshot(s) immediately (cancelling pending debounce timers).
   */
  async flushDiskCache(projectRoot?: string): Promise<void> {
    if (!this.storagePath) return;
    if (projectRoot) {
      await this.flushDiskCacheByKey(normalizePathKey(projectRoot));
      return;
    }
    const keys = [...this.projects.keys()];
    await Promise.all(keys.map((key) => this.flushDiskCacheByKey(key)));
  }

  private scheduleDiskFlush(projectKey: string): void {
    if (!this.storagePath || this.disposed) return;
    this.cancelDiskFlushTimer(projectKey);
    const timer = setTimeout(() => {
      this.diskFlushTimers.delete(projectKey);
      void this.flushDiskCacheByKey(projectKey);
    }, this.diskFlushDebounceMs);
    timer.unref?.();
    this.diskFlushTimers.set(projectKey, timer);
  }

  private cancelDiskFlushTimer(projectKey: string): void {
    const timer = this.diskFlushTimers.get(projectKey);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.diskFlushTimers.delete(projectKey);
    }
  }

  private cancelWatcherTimer(projectKey: string): void {
    const timer = this.watcherTimers.get(projectKey);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.watcherTimers.delete(projectKey);
    }
  }

  private async flushDiskCacheByKey(projectKey: string): Promise<void> {
    if (!this.storagePath) return;
    this.cancelDiskFlushTimer(projectKey);

    const prev = this.diskFlushInFlight.get(projectKey) ?? Promise.resolve();
    const next = prev.then(async () => {
      const storage = this.storagePath;
      if (!storage) return;
      const index = this.projects.get(projectKey);
      if (!index || !index.isDiskDirty) return;
      // C1: Never overwrite a persisted snapshot unless this project has completed
      // initial hydration/scan (blocks ad-hoc 1-file indexes from clobbering disk).
      const scanTask = this.scanTasks.get(projectKey);
      if (!scanTask || !scanTask.hydrated) return;

      // Capture snapshot payload and mark clean before async write so concurrent
      // mutations during write re-mark dirty. Restore dirty flag on write failure (H1).
      const files = index.serializeDiskEntries();
      const schemaTables = index.getSchemaSnapshot();
      const routesSnapshot = index.getRoutesSnapshot();
      index.markDiskClean();
      const written = await saveProjectSnapshot(
        storage,
        index.projectRoot,
        files,
        {
          ...this.saveSnapshotOptions,
          ...(schemaTables ? { schemaTables } : {}),
          ...(routesSnapshot ? { routesSnapshot } : {}),
        }
      );
      if (!written) {
        index.markDiskDirty();
      }
    });

    this.diskFlushInFlight.set(projectKey, next);
    try {
      await next;
    } finally {
      if (this.diskFlushInFlight.get(projectKey) === next) {
        this.diskFlushInFlight.delete(projectKey);
      }
    }
  }

  /**
   * Deletes the project's disk cache snapshot, bumps the generation token,
   * clears RAM state, and runs a fresh full scan.
   */
  async rebuildProject(
    projectRoot: string,
    config?: WorkspaceConfig,
    maxFilesOrOptions: number | EnsureProjectIndexedOptions = DEFAULT_NAVIGATION_MAX_FILES
  ): Promise<void> {
    const key = normalizePathKey(projectRoot);
    const canonicalRoot = canonicalizePath(projectRoot);
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    this.wakeIdleWaiters(key);
    this.cancelDiskFlushTimer(key);
    this.cancelWatcherTimer(key);
    this.pendingWatcherEvents.delete(key);
    this.scanTasks.delete(key);

    // Wait for any in-flight disk write to finish before deleting the snapshot
    await (this.diskFlushInFlight.get(key) ?? Promise.resolve()).catch(
      () => {}
    );

    if (this.storagePath) {
      await deleteProjectSnapshot(this.storagePath, canonicalRoot);
    }

    const index = this.getProjectIndex(canonicalRoot);
    index.clear();

    const opts: EnsureProjectIndexedOptions =
      typeof maxFilesOrOptions === "number"
        ? { maxFiles: maxFilesOrOptions, foreground: true }
        : { ...maxFilesOrOptions, foreground: true };

    await this.ensureProjectIndexed(canonicalRoot, config, opts);
    await this.waitForReconciliation(canonicalRoot);
  }

  /**
   * Clears disk caches and re-scans all known `projectRoot`s (plus additional roots).
   */
  async rebuildAll(
    additionalRoots: readonly string[],
    getConfigForRoot: (root: string) => WorkspaceConfig | undefined,
    getOptionsForRoot:
      | number
      | ((root: string) => EnsureProjectIndexedOptions) = DEFAULT_NAVIGATION_MAX_FILES
  ): Promise<void> {
    const rootByKey = new Map<string, string>();
    for (const [key, idx] of this.projects.entries()) {
      rootByKey.set(key, idx.projectRoot);
    }
    for (const root of additionalRoots) {
      const canonical = canonicalizePath(root);
      rootByKey.set(normalizePathKey(canonical), canonical);
    }

    const promises: Promise<void>[] = [];
    for (const root of rootByKey.values()) {
      const opts =
        typeof getOptionsForRoot === "function"
          ? getOptionsForRoot(root)
          : { maxFiles: getOptionsForRoot };
      promises.push(this.rebuildProject(root, getConfigForRoot(root), opts));
    }
    await Promise.all(promises);
  }

  dispose(): void {
    this.disposed = true;
    this.wakeIdleWaiters();
    for (const timer of this.diskFlushTimers.values()) {
      clearTimeout(timer);
    }
    this.diskFlushTimers.clear();
    for (const timer of this.watcherTimers.values()) {
      clearTimeout(timer);
    }
    this.watcherTimers.clear();
    this.pendingWatcherEvents.clear();
    for (const key of this.generations.keys()) {
      this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    }
    this.scanTasks.clear();
    this.projectPinCounts.clear();
    this.projects.clear();
    this.knownProjectRoots.clear();
    this.lastAccessedAt.clear();
    this.openFileKeys.clear();
  }

  private isCancelled(projectKey: string, generation: number): boolean {
    return this.disposed || this.generations.get(projectKey) !== generation;
  }

  private interruptibleSleep(projectKey: string, ms: number): Promise<void> {
    if (ms <= 0) {
      return new Promise((resolve) => setImmediate(resolve));
    }
    return new Promise((resolve) => {
      let settled = false;
      let bucket = this.activeIdleWaiters.get(projectKey);
      if (!bucket) {
        bucket = new Set();
        this.activeIdleWaiters.set(projectKey, bucket);
      }
      const wake = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        bucket?.delete(wake);
        if (bucket && bucket.size === 0) {
          this.activeIdleWaiters.delete(projectKey);
        }
        resolve();
      };
      const timer = setTimeout(wake, ms);
      timer.unref?.();
      bucket.add(wake);
    });
  }

  private wakeIdleWaiters(projectKey?: string): void {
    if (projectKey !== undefined) {
      const bucket = this.activeIdleWaiters.get(projectKey);
      if (!bucket) return;
      for (const wake of [...bucket]) {
        wake();
      }
      return;
    }
    for (const bucket of [...this.activeIdleWaiters.values()]) {
      for (const wake of [...bucket]) {
        wake();
      }
    }
    this.activeIdleWaiters.clear();
  }

  private async waitForUserIdle(
    projectKey: string,
    isCancelled: () => boolean
  ): Promise<void> {
    if (this.activityPauseMs <= 0) return;

    while (!isCancelled()) {
      // Never stall a pinned foreground cold-boot scan that the user is actively awaiting
      if (this.isProjectPinned(projectKey)) return;
      const elapsed = this.now() - this.lastUserActivityAt;
      const remaining = this.activityPauseMs - elapsed;
      if (remaining <= 0) return;
      await this.interruptibleSleep(
        projectKey,
        Math.min(remaining, this.activityPauseMs)
      );
    }
  }

  private async collectProjectRubyFiles(
    projectRoot: string,
    config: WorkspaceConfig | undefined,
    maxFiles: number,
    indexTests: boolean,
    isCancelled: () => boolean
  ): Promise<Array<{ filePath: string; relativePath: string }>> {
    const discovered: Array<{ filePath: string; relativePath: string }> = [];
    const seenFiles = new Set<string>();
    const visitedDirs = new Set<string>([normalizePathKey(projectRoot)]);
    const queue: string[] = [projectRoot];

    while (queue.length > 0 && discovered.length < maxFiles) {
      if (isCancelled()) return discovered;
      const dir = queue.shift()!;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => {
        if (dir === projectRoot) {
          const prioDiff =
            filePriorityBucket(`${a.name}/`) - filePriorityBucket(`${b.name}/`);
          if (prioDiff !== 0) return prioDiff;
        }
        return a.name.localeCompare(b.name);
      });

      for (const entry of entries) {
        if (discovered.length >= maxFiles || isCancelled()) break;
        const entryPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          const dirKey = normalizePathKey(entryPath);
          if (visitedDirs.has(dirKey)) continue;
          if (config && isFileExcluded(entryPath, projectRoot, config)) {
            continue;
          }
          visitedDirs.add(dirKey);
          queue.push(entryPath);
        } else if (entry.isFile() && entry.name.endsWith(".rb")) {
          if (config && isFileExcluded(entryPath, projectRoot, config)) {
            continue;
          }
          const absFile = canonicalizePath(entryPath);
          const rel = normalizePosixPath(computeRelativePath(projectRoot, absFile));
          if (rel === "db/schema.rb" || isRailsRouteFile(rel)) continue;
          if (isSkippedTestFile(rel, indexTests)) continue;
          const fileKey = normalizePathKey(absFile);
          if (seenFiles.has(fileKey)) continue;
          seenFiles.add(fileKey);
          discovered.push({ filePath: absFile, relativePath: rel });
        } else if (entry.isSymbolicLink()) {
          let targetStats;
          try {
            targetStats = await stat(entryPath);
          } catch {
            // Broken symlink or permission error — skip cleanly
            continue;
          }
          if (targetStats.isDirectory()) {
            if (IGNORED_DIRS.has(entry.name)) continue;
            const dirKey = normalizePathKey(entryPath);
            if (visitedDirs.has(dirKey)) continue;
            if (config && isFileExcluded(entryPath, projectRoot, config)) {
              continue;
            }
            visitedDirs.add(dirKey);
            queue.push(entryPath);
          } else if (targetStats.isFile() && entry.name.endsWith(".rb")) {
            if (config && isFileExcluded(entryPath, projectRoot, config)) {
              continue;
            }
            const absFile = canonicalizePath(entryPath);
            const rel = normalizePosixPath(computeRelativePath(projectRoot, absFile));
            if (rel === "db/schema.rb" || isRailsRouteFile(rel)) continue;
            if (isSkippedTestFile(rel, indexTests)) continue;
            const fileKey = normalizePathKey(absFile);
            if (seenFiles.has(fileKey)) continue;
            seenFiles.add(fileKey);
            discovered.push({ filePath: absFile, relativePath: rel });
          }
        }
      }
    }

    return sortFilesByPriority(discovered);
  }
}
