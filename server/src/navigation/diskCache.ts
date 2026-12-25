import { createHash } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Range } from "vscode-languageserver/node";
import {
  isWindowsDrivePath,
  normalizePathKey,
  normalizePosixPath,
} from "../config.js";
import { isRailsRouteFile } from "./routesParser.js";
import {
  filePathToUri,
  type IndexedClassMeta,
  type IndexedReference,
  type IndexedReferenceKind,
  type IndexedRoute,
  type IndexedRouteFileStat,
  type IndexedRoutesSnapshot,
  type IndexedSchemaColumn,
  type IndexedSchemaSnapshot,
  type IndexedSchemaTable,
  type IndexedSymbol,
  type IndexedSymbolKind,
  type SymbolVisibility,
} from "./types.js";

export const INDEX_CACHE_SCHEMA_VERSION = 3;
export const SNAPSHOT_SCHEMA_VERSION = INDEX_CACHE_SCHEMA_VERSION;
export const INDEX_CACHE_PRISMCOP_VERSION = "0.3.7";

export interface CompactDiskSymbol {
  name: string;
  qualifiedName: string;
  containerName: string;
  kind: IndexedSymbolKind;
  visibility: SymbolVisibility;
  signature: string;
  range: Range;
  selectionRange: Range;
  superclass?: string;
  mixins?: string[];
  targetClassName?: string;
  delegateTo?: {
    receiver: string;
    targetMethod: string;
  };
}

export interface CompactDiskClassMeta {
  qualifiedName: string;
  name: string;
  kind: "class" | "module";
  superclass?: string;
  tableName?: string;
  abstractClass?: boolean;
  isConcern?: boolean;
  includes: string[];
  extends: string[];
  prepends: string[];
}

export interface DiskCacheFileEntry {
  mtimeMs: number;
  size: number;
  symbols: CompactDiskSymbol[];
  classes: CompactDiskClassMeta[];
  refs: IndexedReference[];
}

export interface ProjectIndexSnapshot {
  schemaVersion: number;
  prismcopVersion: string;
  projectRoot: string;
  files: Record<string, DiskCacheFileEntry>;
  schemaTables?: IndexedSchemaSnapshot;
  routes?: IndexedRoute[];
  routeFiles?: IndexedRouteFileStat[];
}

export interface HydratedDiskFileEntry {
  filePath: string;
  relativePath: string;
  mtimeMs: number;
  size: number;
  symbols: IndexedSymbol[];
  classMetas: IndexedClassMeta[];
  references: IndexedReference[];
}

export interface HydratedProjectSnapshot {
  files: HydratedDiskFileEntry[];
  schemaTables?: IndexedSchemaSnapshot;
  routesSnapshot?: IndexedRoutesSnapshot;
}

const VALID_SYMBOL_KINDS = new Set<IndexedSymbolKind>([
  "class",
  "module",
  "method",
  "singleton_method",
  "constant",
  "attr",
  "scope",
  "association",
]);

const VALID_SYMBOL_VISIBILITIES = new Set<SymbolVisibility>([
  "public",
  "private",
  "protected",
]);

const VALID_REFERENCE_KINDS = new Set<IndexedReferenceKind>([
  "call",
  "constant",
  "callback",
  "block_pass",
]);

const RETRYABLE_RENAME_ERROR_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const DEFAULT_RENAME_RETRY_DELAYS_MS = [25, 75, 150] as const;

export interface SaveSnapshotOptions {
  renameFn?: (oldPath: string, newPath: string) => Promise<void>;
  retryDelaysMs?: readonly number[];
}

let tempWriteCounter = 0;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function getErrorCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function delayMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Returns the snapshot path `<storagePath>/index/<sha256(normalizePathKey(projectRoot))>.json`.
 */
export function getIndexSnapshotPath(
  storagePath: string,
  projectRoot: string
): string {
  const hash = createHash("sha256")
    .update(normalizePathKey(projectRoot))
    .digest("hex");
  return path.join(storagePath, "index", `${hash}.json`);
}

function isValidPosition(pos: unknown): boolean {
  if (!pos || typeof pos !== "object") return false;
  const p = pos as Record<string, unknown>;
  return (
    typeof p["line"] === "number" &&
    Number.isFinite(p["line"]) &&
    p["line"] >= 0 &&
    typeof p["character"] === "number" &&
    Number.isFinite(p["character"]) &&
    p["character"] >= 0
  );
}

function isValidRange(range: unknown): range is Range {
  if (!range || typeof range !== "object") return false;
  const r = range as Record<string, unknown>;
  return isValidPosition(r["start"]) && isValidPosition(r["end"]);
}

function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.startsWith("\\")) return false;
  const normalized = normalizePosixPath(rel);
  if (normalized.startsWith("/") || isWindowsDrivePath(normalized)) {
    return false;
  }
  const segments = normalized.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

function joinProjectRelativePath(
  projectRoot: string,
  relativePath: string
): string {
  const posixRel = normalizePosixPath(relativePath);
  if (process.platform !== "win32" && isWindowsDrivePath(projectRoot)) {
    const cleanRoot = normalizePosixPath(projectRoot).replace(/\/+$/, "");
    return `${cleanRoot}/${posixRel}`;
  }
  return path.resolve(projectRoot, ...posixRel.split("/"));
}

export function compactSymbolsForDisk(
  symbols: readonly IndexedSymbol[]
): CompactDiskSymbol[] {
  return symbols.map((sym) => {
    const out: CompactDiskSymbol = {
      name: sym.name,
      qualifiedName: sym.qualifiedName,
      containerName: sym.containerName,
      kind: sym.kind,
      visibility: sym.visibility,
      signature: sym.signature,
      range: sym.range,
      selectionRange: sym.selectionRange,
    };
    if (sym.superclass !== undefined) out.superclass = sym.superclass;
    if (sym.mixins !== undefined && sym.mixins.length > 0) {
      out.mixins = sym.mixins;
    }
    if (sym.targetClassName !== undefined) {
      out.targetClassName = sym.targetClassName;
    }
    if (sym.delegateTo !== undefined) {
      out.delegateTo = {
        receiver: sym.delegateTo.receiver,
        targetMethod: sym.delegateTo.targetMethod,
      };
    }
    return out;
  });
}

export function compactClassMetasForDisk(
  classMetas: readonly IndexedClassMeta[]
): CompactDiskClassMeta[] {
  return classMetas.map((meta) => {
    const out: CompactDiskClassMeta = {
      qualifiedName: meta.qualifiedName,
      name: meta.name,
      kind: meta.kind,
      includes: meta.includes,
      extends: meta.extends,
      prepends: meta.prepends,
    };
    if (meta.superclass !== undefined) out.superclass = meta.superclass;
    if (meta.tableName !== undefined) out.tableName = meta.tableName;
    if (meta.abstractClass === true) out.abstractClass = true;
    if (meta.isConcern === true) out.isConcern = true;
    return out;
  });
}

export function compactReferencesForDisk(
  references: readonly IndexedReference[]
): IndexedReference[] {
  return references.map((r) => {
    const out: IndexedReference = {
      name: r.name,
      kind: r.kind,
      line: r.line,
      character: r.character,
      length: r.length,
    };
    if (r.receiverHint !== undefined) out.receiverHint = r.receiverHint;
    if (r.namespaceContext !== undefined) {
      out.namespaceContext = r.namespaceContext;
    }
    return out;
  });
}

function isNonNegativeInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
  );
}

function isPositiveInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value > 0
  );
}

function validateSchemaSnapshot(raw: unknown): IndexedSchemaSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  if (
    typeof s["mtimeMs"] !== "number" ||
    !Number.isFinite(s["mtimeMs"]) ||
    typeof s["size"] !== "number" ||
    !Number.isFinite(s["size"]) ||
    !Array.isArray(s["tables"])
  ) {
    return null;
  }

  const tables: IndexedSchemaTable[] = [];
  for (const t of s["tables"]) {
    if (!t || typeof t !== "object") return null;
    const tr = t as Record<string, unknown>;
    if (
      typeof tr["tableName"] !== "string" ||
      tr["tableName"].length === 0 ||
      !isNonNegativeInt(tr["line"]) ||
      !isNonNegativeInt(tr["character"]) ||
      !isPositiveInt(tr["length"]) ||
      !Array.isArray(tr["columns"])
    ) {
      return null;
    }

    const columns: IndexedSchemaColumn[] = [];
    for (const c of tr["columns"]) {
      if (!c || typeof c !== "object") return null;
      const cr = c as Record<string, unknown>;
      if (
        typeof cr["name"] !== "string" ||
        cr["name"].length === 0 ||
        typeof cr["columnType"] !== "string" ||
        cr["columnType"].length === 0 ||
        !isNonNegativeInt(cr["line"]) ||
        !isNonNegativeInt(cr["character"]) ||
        !isPositiveInt(cr["length"])
      ) {
        return null;
      }
      if (
        cr["nullable"] !== undefined &&
        typeof cr["nullable"] !== "boolean"
      ) {
        return null;
      }
      if (
        cr["defaultValue"] !== undefined &&
        typeof cr["defaultValue"] !== "string"
      ) {
        return null;
      }
      const col: IndexedSchemaColumn = {
        name: cr["name"],
        columnType: cr["columnType"],
        line: cr["line"],
        character: cr["character"],
        length: cr["length"],
      };
      if (typeof cr["nullable"] === "boolean") col.nullable = cr["nullable"];
      if (typeof cr["defaultValue"] === "string") {
        col.defaultValue = cr["defaultValue"];
      }
      columns.push(col);
    }

    tables.push({
      tableName: tr["tableName"],
      line: tr["line"],
      character: tr["character"],
      length: tr["length"],
      columns,
    });
  }

  return {
    mtimeMs: s["mtimeMs"],
    size: s["size"],
    tables,
  };
}

function validateRoutesSnapshot(
  rawRoutes: unknown,
  rawRouteFiles: unknown
): IndexedRoutesSnapshot | null {
  if (!Array.isArray(rawRoutes) || !Array.isArray(rawRouteFiles)) return null;

  const routeFiles: IndexedRouteFileStat[] = [];
  for (const rf of rawRouteFiles) {
    if (!rf || typeof rf !== "object") return null;
    const rec = rf as Record<string, unknown>;
    const rel = rec["relativePath"];
    const mtimeMs = rec["mtimeMs"];
    const size = rec["size"];
    const isMissingSentinel = mtimeMs === -1 && size === -1;
    if (
      typeof rel !== "string" ||
      !isSafeRelativePath(rel) ||
      !isRailsRouteFile(rel) ||
      typeof mtimeMs !== "number" ||
      !Number.isFinite(mtimeMs) ||
      typeof size !== "number" ||
      !Number.isFinite(size) ||
      (!isMissingSentinel && (mtimeMs < 0 || size < 0))
    ) {
      return null;
    }
    routeFiles.push({
      relativePath: normalizePosixPath(rel),
      mtimeMs,
      size,
    });
  }

  const routes: IndexedRoute[] = [];
  for (const r of rawRoutes) {
    if (!r || typeof r !== "object") return null;
    const rec = r as Record<string, unknown>;
    if (
      typeof rec["helperBase"] !== "string" ||
      rec["helperBase"].length === 0 ||
      !isStringArray(rec["verbs"]) ||
      rec["verbs"].length === 0 ||
      typeof rec["pathPattern"] !== "string" ||
      typeof rec["controller"] !== "string" ||
      typeof rec["action"] !== "string" ||
      typeof rec["relativePath"] !== "string" ||
      !isSafeRelativePath(rec["relativePath"]) ||
      !isRailsRouteFile(rec["relativePath"]) ||
      !isNonNegativeInt(rec["line"]) ||
      !isNonNegativeInt(rec["character"]) ||
      !isPositiveInt(rec["length"])
    ) {
      return null;
    }
    routes.push({
      helperBase: rec["helperBase"],
      verbs: rec["verbs"],
      pathPattern: rec["pathPattern"],
      controller: rec["controller"],
      action: rec["action"],
      relativePath: normalizePosixPath(rec["relativePath"]),
      line: rec["line"],
      character: rec["character"],
      length: rec["length"],
    });
  }

  return { routeFiles, routes };
}

/**
 * Loads and validates a project's persisted symbol index snapshot from disk.
 * Automatically discards corrupt JSON or mismatched schema/PrismCop versions.
 */
export async function loadProjectSnapshot(
  storagePath: string,
  projectRoot: string
): Promise<HydratedProjectSnapshot | null> {
  const snapshotPath = getIndexSnapshotPath(storagePath, projectRoot);
  let raw: string;
  try {
    raw = await readFile(snapshotPath, "utf8");
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    await unlink(snapshotPath).catch(() => {});
    return null;
  }

  if (!parsed || typeof parsed !== "object") {
    await unlink(snapshotPath).catch(() => {});
    return null;
  }

  const snap = parsed as Partial<ProjectIndexSnapshot>;
  if (
    snap.schemaVersion !== INDEX_CACHE_SCHEMA_VERSION ||
    typeof snap.prismcopVersion !== "string" ||
    snap.prismcopVersion.trim().length === 0 ||
    typeof snap.projectRoot !== "string" ||
    normalizePathKey(snap.projectRoot) !== normalizePathKey(projectRoot) ||
    !snap.files ||
    typeof snap.files !== "object" ||
    Array.isArray(snap.files)
  ) {
    await unlink(snapshotPath).catch(() => {});
    return null;
  }

  const discardCorrupt = async (): Promise<null> => {
    await unlink(snapshotPath).catch(() => {});
    return null;
  };

  const hydrated: HydratedDiskFileEntry[] = [];
  for (const [rawRel, entry] of Object.entries(snap.files)) {
    if (!isSafeRelativePath(rawRel)) return discardCorrupt();
    if (!entry || typeof entry !== "object") return discardCorrupt();
    if (
      typeof entry.mtimeMs !== "number" ||
      !Number.isFinite(entry.mtimeMs) ||
      typeof entry.size !== "number" ||
      !Number.isFinite(entry.size) ||
      !Array.isArray(entry.symbols) ||
      !Array.isArray(entry.classes) ||
      !Array.isArray(entry.refs)
    ) {
      return discardCorrupt();
    }

    const relativePath = normalizePosixPath(rawRel);
    const filePath = joinProjectRelativePath(projectRoot, relativePath);
    const uri = filePathToUri(filePath);

    const symbols: IndexedSymbol[] = [];
    for (const s of entry.symbols) {
      if (
        !s ||
        typeof s !== "object" ||
        typeof s.name !== "string" ||
        typeof s.qualifiedName !== "string" ||
        typeof s.containerName !== "string" ||
        typeof s.kind !== "string" ||
        !VALID_SYMBOL_KINDS.has(s.kind as IndexedSymbolKind) ||
        typeof s.visibility !== "string" ||
        !VALID_SYMBOL_VISIBILITIES.has(s.visibility as SymbolVisibility) ||
        typeof s.signature !== "string" ||
        !isValidRange(s.range) ||
        !isValidRange(s.selectionRange)
      ) {
        return discardCorrupt();
      }
      if (s.superclass !== undefined && typeof s.superclass !== "string") {
        return discardCorrupt();
      }
      if (s.mixins !== undefined && !isStringArray(s.mixins)) {
        return discardCorrupt();
      }
      if (
        s.targetClassName !== undefined &&
        typeof s.targetClassName !== "string"
      ) {
        return discardCorrupt();
      }
      if (s.delegateTo !== undefined) {
        const dt = s.delegateTo as Record<string, unknown>;
        if (
          !dt ||
          typeof dt !== "object" ||
          typeof dt["receiver"] !== "string" ||
          dt["receiver"].length === 0 ||
          typeof dt["targetMethod"] !== "string" ||
          dt["targetMethod"].length === 0
        ) {
          return discardCorrupt();
        }
      }

      const fullSym: IndexedSymbol = {
        name: s.name,
        qualifiedName: s.qualifiedName,
        containerName: s.containerName,
        kind: s.kind as IndexedSymbolKind,
        visibility: s.visibility as SymbolVisibility,
        signature: s.signature,
        filePath,
        relativePath,
        uri,
        range: s.range,
        selectionRange: s.selectionRange,
      };
      if (s.superclass !== undefined) fullSym.superclass = s.superclass;
      if (s.mixins !== undefined) fullSym.mixins = s.mixins;
      if (s.targetClassName !== undefined) {
        fullSym.targetClassName = s.targetClassName;
      }
      if (s.delegateTo !== undefined) {
        fullSym.delegateTo = {
          receiver: s.delegateTo.receiver,
          targetMethod: s.delegateTo.targetMethod,
        };
      }
      symbols.push(fullSym);
    }

    const classMetas: IndexedClassMeta[] = [];
    for (const m of entry.classes) {
      if (
        !m ||
        typeof m !== "object" ||
        typeof m.qualifiedName !== "string" ||
        typeof m.name !== "string" ||
        (m.kind !== "class" && m.kind !== "module") ||
        !isStringArray(m.includes) ||
        !isStringArray(m.extends) ||
        !isStringArray(m.prepends)
      ) {
        return discardCorrupt();
      }
      if (m.superclass !== undefined && typeof m.superclass !== "string") {
        return discardCorrupt();
      }
      if (m.tableName !== undefined && typeof m.tableName !== "string") {
        return discardCorrupt();
      }
      if (
        m.abstractClass !== undefined &&
        typeof m.abstractClass !== "boolean"
      ) {
        return discardCorrupt();
      }
      if (m.isConcern !== undefined && typeof m.isConcern !== "boolean") {
        return discardCorrupt();
      }
      const fullMeta: IndexedClassMeta = {
        qualifiedName: m.qualifiedName,
        name: m.name,
        kind: m.kind,
        includes: m.includes,
        extends: m.extends,
        prepends: m.prepends,
        filePath,
      };
      if (m.superclass !== undefined) fullMeta.superclass = m.superclass;
      if (m.tableName !== undefined) fullMeta.tableName = m.tableName;
      if (m.abstractClass === true) fullMeta.abstractClass = true;
      if (m.isConcern === true) fullMeta.isConcern = true;
      classMetas.push(fullMeta);
    }

    const references: IndexedReference[] = [];
    for (const r of entry.refs) {
      if (
        !r ||
        typeof r !== "object" ||
        typeof r.name !== "string" ||
        r.name.length === 0 ||
        typeof r.kind !== "string" ||
        !VALID_REFERENCE_KINDS.has(r.kind as IndexedReferenceKind) ||
        !isNonNegativeInt(r.line) ||
        !isNonNegativeInt(r.character) ||
        !isPositiveInt(r.length)
      ) {
        return discardCorrupt();
      }
      if (
        r.receiverHint !== undefined &&
        typeof r.receiverHint !== "string"
      ) {
        return discardCorrupt();
      }
      if (
        r.namespaceContext !== undefined &&
        typeof r.namespaceContext !== "string"
      ) {
        return discardCorrupt();
      }
      const ref: IndexedReference = {
        name: r.name,
        kind: r.kind as IndexedReferenceKind,
        line: r.line,
        character: r.character,
        length: r.length,
      };
      if (r.receiverHint !== undefined) ref.receiverHint = r.receiverHint;
      if (r.namespaceContext !== undefined) {
        ref.namespaceContext = r.namespaceContext;
      }
      references.push(ref);
    }

    hydrated.push({
      filePath,
      relativePath,
      mtimeMs: entry.mtimeMs,
      size: entry.size,
      symbols,
      classMetas,
      references,
    });
  }

  let schemaTables: IndexedSchemaSnapshot | undefined;
  if (snap.schemaTables !== undefined) {
    const validatedSchema = validateSchemaSnapshot(snap.schemaTables);
    if (!validatedSchema) {
      return discardCorrupt();
    }
    schemaTables = validatedSchema;
  }

  let routesSnapshot: IndexedRoutesSnapshot | undefined;
  if (snap.routes !== undefined || snap.routeFiles !== undefined) {
    const validatedRoutes = validateRoutesSnapshot(snap.routes, snap.routeFiles);
    if (!validatedRoutes) {
      return discardCorrupt();
    }
    routesSnapshot = validatedRoutes;
  }

  return {
    files: hydrated,
    ...(schemaTables ? { schemaTables } : {}),
    ...(routesSnapshot ? { routesSnapshot } : {}),
  };
}

/**
 * Atomically writes a project's compact symbol index snapshot to disk
 * (`<file>.tmp` -> `fs.rename` with bounded Windows EPERM/EBUSY/EACCES retry),
 * cleaning up the temp file on failure. Returns `true` on success, `false` on failure.
 */
export async function saveProjectSnapshot(
  storagePath: string,
  projectRoot: string,
  files: Record<string, DiskCacheFileEntry>,
  options: SaveSnapshotOptions & {
    schemaTables?: IndexedSchemaSnapshot;
    routesSnapshot?: IndexedRoutesSnapshot;
  } = {}
): Promise<boolean> {
  const snapshotPath = getIndexSnapshotPath(storagePath, projectRoot);
  const dir = path.dirname(snapshotPath);
  const tmpPath = `${snapshotPath}.${process.pid}.${++tempWriteCounter}.tmp`;
  const renameFn = options.renameFn ?? rename;
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RENAME_RETRY_DELAYS_MS;

  const payload: ProjectIndexSnapshot = {
    schemaVersion: INDEX_CACHE_SCHEMA_VERSION,
    prismcopVersion: INDEX_CACHE_PRISMCOP_VERSION,
    projectRoot,
    files,
    ...(options.schemaTables ? { schemaTables: options.schemaTables } : {}),
    ...(options.routesSnapshot
      ? {
          routes: options.routesSnapshot.routes,
          routeFiles: options.routesSnapshot.routeFiles,
        }
      : {}),
  };

  try {
    await mkdir(dir, { recursive: true });
    await writeFile(tmpPath, JSON.stringify(payload), "utf8");

    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try {
        await renameFn(tmpPath, snapshotPath);
        return true;
      } catch (err: unknown) {
        const code = getErrorCode(err);
        if (
          attempt < retryDelays.length &&
          code !== undefined &&
          RETRYABLE_RENAME_ERROR_CODES.has(code)
        ) {
          await delayMs(retryDelays[attempt]!);
          continue;
        }
        throw err;
      }
    }
    return false;
  } catch {
    await unlink(tmpPath).catch(() => {});
    return false;
  }
}

/**
 * Deletes a project's persisted snapshot file from disk (if it exists).
 */
export async function deleteProjectSnapshot(
  storagePath: string,
  projectRoot: string
): Promise<void> {
  const snapshotPath = getIndexSnapshotPath(storagePath, projectRoot);
  await unlink(snapshotPath).catch(() => {});
}
