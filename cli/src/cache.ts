import { createHash } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { WorkspaceConfig } from "../../server/src/types.js";
import type { CliOffense } from "./types.js";

export const DEFAULT_CACHE_FILENAME = ".prismcop_cache";
export const MAX_CACHE_ENTRIES = 10_000;
const CACHE_SCHEMA_VERSION = 1;

export interface CacheEntry {
  hash: string;
  offenses: CliOffense[];
}

interface CacheFilePayload {
  version: number;
  prismcopVersion: string;
  entries: Record<string, CacheEntry>;
}

/**
 * Recursively canonicalizes arbitrary JSON-like values with sorted object keys
 * so SHA-256 hashes are 100% deterministic regardless of key insertion order.
 */
function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value instanceof Set) {
    return [...value].map(canonicalizeValue).sort();
  }
  if (value instanceof Map) {
    return [...value.entries()]
      .sort(([a], [b]) => String(a).localeCompare(String(b)))
      .map(([k, v]) => [k, canonicalizeValue(v)]);
  }
  if (value instanceof RegExp) {
    return value.toString();
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) {
      sorted[key] = canonicalizeValue(v);
    }
  }
  return sorted;
}

/**
 * Produces a deterministic JSON representation of the effective lint configuration
 * (including Set/Map fields on `WorkspaceConfig` plus CLI `--only`/`--except` filters).
 */
export function serializeEffectiveConfig(
  config: WorkspaceConfig,
  only: readonly string[] = [],
  except: readonly string[] = []
): string {
  const normalized = {
    targetRubyVersion: config.targetRubyVersion,
    targetRubyVersionParts: config.targetRubyVersionParts ?? null,
    targetRailsVersion: config.targetRailsVersion ?? null,
    targetRailsVersionParts: config.targetRailsVersionParts ?? null,
    excludePatterns: [...config.excludePatterns].sort(),
    disabledRules: [...config.disabledRules].sort(),
    enabledRules: config.enabledRules ? [...config.enabledRules].sort() : [],
    severityOverrides: canonicalizeValue(config.severityOverrides),
    copExcludePatterns: config.copExcludePatterns
      ? canonicalizeValue(config.copExcludePatterns)
      : [],
    copIncludePatterns: config.copIncludePatterns
      ? canonicalizeValue(config.copIncludePatterns)
      : [],
    copOptions: config.copOptions ? canonicalizeValue(config.copOptions) : [],
    lintMode: Boolean(config.lintMode),
    only: [...only].sort(),
    except: [...except].sort(),
  };
  return JSON.stringify(normalized);
}

/**
 * Computes the SHA-256 content-hash cache key for a single Ruby file:
 * `SHA-256(prismcopVersion + resolvedConfigHash + relativePath + fileContent)`.
 */
export function computeFileCacheHash(params: {
  prismcopVersion: string;
  serializedConfig: string;
  relativePath: string;
  content: string;
}): string {
  return createHash("sha256")
    .update(params.prismcopVersion)
    .update("\0")
    .update(params.serializedConfig)
    .update("\0")
    .update(params.relativePath)
    .update("\0")
    .update(params.content)
    .digest("hex");
}

function isValidCliOffense(value: unknown): value is CliOffense {
  if (!value || typeof value !== "object") return false;
  const o = value as Record<string, unknown>;
  if (
    (o["severity"] !== "error" &&
      o["severity"] !== "warning" &&
      o["severity"] !== "convention") ||
    typeof o["message"] !== "string" ||
    typeof o["cop_name"] !== "string" ||
    typeof o["corrected"] !== "boolean" ||
    typeof o["correctable"] !== "boolean" ||
    typeof o["sourceLine"] !== "string"
  ) {
    return false;
  }
  const loc = o["location"];
  if (!loc || typeof loc !== "object") return false;
  const l = loc as Record<string, unknown>;
  return (
    typeof l["start_line"] === "number" &&
    typeof l["start_column"] === "number" &&
    typeof l["last_line"] === "number" &&
    typeof l["last_column"] === "number"
  );
}

export class PrismCopCache {
  private readonly cacheFilePath: string;
  private readonly prismcopVersion: string;
  private readonly maxEntries: number;
  private entries: Record<string, CacheEntry> = {};
  private dirty = false;
  private loadedFromDisk = false;

  constructor(
    cacheFilePath: string,
    prismcopVersion: string,
    maxEntries: number = MAX_CACHE_ENTRIES
  ) {
    this.cacheFilePath = cacheFilePath;
    this.prismcopVersion = prismcopVersion;
    this.maxEntries = Math.max(1, maxEntries);
  }

  get filePath(): string {
    return this.cacheFilePath;
  }

  get size(): number {
    return Object.keys(this.entries).length;
  }

  /**
   * Loads cached entries from disk. Missing, malformed, or version-mismatched
   * cache files are safely ignored so linting never fails due to cache corruption.
   */
  async load(): Promise<void> {
    this.entries = {};
    this.dirty = false;
    this.loadedFromDisk = false;

    let raw: string;
    try {
      raw = await readFile(this.cacheFilePath, "utf8");
    } catch {
      return;
    }

    try {
      const parsed = JSON.parse(raw) as Partial<CacheFilePayload>;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        parsed.version !== CACHE_SCHEMA_VERSION ||
        parsed.prismcopVersion !== this.prismcopVersion ||
        !parsed.entries ||
        typeof parsed.entries !== "object"
      ) {
        return;
      }

      const validated: Record<string, CacheEntry> = {};
      for (const [key, entry] of Object.entries(parsed.entries)) {
        if (
          entry &&
          typeof entry === "object" &&
          typeof entry.hash === "string" &&
          Array.isArray(entry.offenses) &&
          entry.offenses.every(isValidCliOffense)
        ) {
          validated[key] = {
            hash: entry.hash,
            offenses: entry.offenses,
          };
        }
      }

      this.entries = validated;
      this.pruneIfNeeded();
      this.loadedFromDisk = true;
    } catch {
      // Corrupt JSON -> start clean
      this.entries = {};
    }
  }

  /**
   * Returns cached offenses for `fileKey` if the stored content hash matches `hash`.
   */
  get(fileKey: string, hash: string): CliOffense[] | null {
    const entry = this.entries[fileKey];
    if (!entry || entry.hash !== hash) {
      return null;
    }
    return entry.offenses;
  }

  /**
   * Stores offenses for `fileKey` under `hash` and marks the cache dirty,
   * pruning the oldest entries if the cache exceeds `maxEntries`.
   */
  set(fileKey: string, hash: string, offenses: CliOffense[]): void {
    const existing = this.entries[fileKey];
    if (existing && existing.hash === hash) {
      return;
    }
    if (existing) {
      delete this.entries[fileKey];
    }
    this.entries[fileKey] = { hash, offenses };
    this.pruneIfNeeded();
    this.dirty = true;
  }

  private pruneIfNeeded(): void {
    const keys = Object.keys(this.entries);
    if (keys.length <= this.maxEntries) return;
    const excess = keys.length - this.maxEntries;
    for (let i = 0; i < excess; i++) {
      delete this.entries[keys[i]!];
    }
  }

  /**
   * Persists the cache file atomically (write temp + rename) when modified.
   * Silently ignores write errors (e.g. read-only CI workspace).
   */
  async save(): Promise<void> {
    if (!this.dirty && this.loadedFromDisk) {
      return;
    }
    if (Object.keys(this.entries).length === 0 && !this.dirty) {
      return;
    }

    const payload: CacheFilePayload = {
      version: CACHE_SCHEMA_VERSION,
      prismcopVersion: this.prismcopVersion,
      entries: this.entries,
    };
    const serialized = JSON.stringify(payload);
    const dir = path.dirname(this.cacheFilePath);
    const tmpPath = `${this.cacheFilePath}.${process.pid}.${Date.now()}.tmp`;

    try {
      await mkdir(dir, { recursive: true });
      await writeFile(tmpPath, serialized, "utf8");
      try {
        await rename(tmpPath, this.cacheFilePath);
      } catch {
        // Fallback when atomic rename across devices/permissions fails
        await writeFile(this.cacheFilePath, serialized, "utf8");
        await unlink(tmpPath).catch(() => {});
      }
      this.dirty = false;
      this.loadedFromDisk = true;
    } catch {
      await unlink(tmpPath).catch(() => {});
    }
  }
}
