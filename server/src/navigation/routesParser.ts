import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { Node } from "@ruby/prism";
import {
  canonicalizePath,
  computeRelativePath,
  isPathInside,
  normalizePathKey,
  normalizePosixPath,
} from "../config.js";
import { parseRuby, type ParsedRubyDocument, type SourceMapper } from "../parser.js";
import { singularize } from "./extractor.js";
import { pluralize } from "./schemaParser.js";
import {
  type IndexedRoute,
  type IndexedRouteFileStat,
  type IndexedRoutesSnapshot,
  MAX_INDEXABLE_FILE_BYTES,
} from "./types.js";

const MAX_DRAW_DEPTH = 5;
const MAX_ROUTES_PER_PROJECT = 10000;

const HTTP_VERB_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "match",
]);

const DEFAULT_RESOURCES_ACTIONS = [
  "index",
  "create",
  "new",
  "edit",
  "show",
  "update",
  "destroy",
] as const;

const DEFAULT_SINGULAR_RESOURCE_ACTIONS = [
  "create",
  "new",
  "edit",
  "show",
  "update",
  "destroy",
] as const;

interface RouteScope {
  pathPrefix: string[];
  modulePrefix: string[];
  asPrefix: string[];
  scopeController?: string;
  resourceController?: string;
  resourceMode?: "member" | "collection";
  memberPathPrefix?: string[];
  memberAsPrefix?: string[];
  collectionPathPrefix?: string[];
  collectionAsPrefix?: string[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readStringOrSymbol(node: any): string | null {
  if (!node) return null;
  const type = node.constructor?.name;
  if (type === "StringNode" || type === "SymbolNode") {
    const val = node.unescaped?.value;
    return typeof val === "string" && val.length > 0 ? val : null;
  }
  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readStringOrSymbolAllowEmpty(node: any): string | null {
  if (!node) return null;
  const type = node.constructor?.name;
  if (type === "StringNode" || type === "SymbolNode") {
    const val = node.unescaped?.value;
    return typeof val === "string" ? val : null;
  }
  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readStringOrSymbolList(node: any): string[] {
  if (!node) return [];
  const single = readStringOrSymbol(node);
  if (single) return [single];
  if (node.constructor?.name === "ArrayNode" && Array.isArray(node.elements)) {
    const out: string[] = [];
    for (const el of node.elements) {
      const val = readStringOrSymbol(el);
      if (val) out.push(val);
    }
    return out;
  }
  return [];
}

interface ParsedOptions {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  options: Map<string, any>;
  /** Hash-rocket route mapping (`get "/health" => "health#show"`) if present. */
  rocketPath?: string;
  rocketTarget?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractCallOptions(args: readonly any[]): ParsedOptions {
  const options = new Map<string, unknown>();
  let rocketPath: string | undefined;
  let rocketTarget: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const type = arg?.constructor?.name;
    if (type !== "KeywordHashNode" && type !== "HashNode") continue;
    const elements = arg.elements;
    if (!Array.isArray(elements)) continue;
    for (const el of elements) {
      if (el?.constructor?.name !== "AssocNode") continue;
      const keyType = el.key?.constructor?.name;
      const keyStr = readStringOrSymbol(el.key);
      if (!keyStr) continue;
      const valStr = readStringOrSymbol(el.value);
      // Rails shorthand `get "/health" => "health#show"` or `get :status => "health#status"`
      if (
        !rocketPath &&
        valStr &&
        valStr.includes("#") &&
        (keyType === "StringNode" ||
          (keyType === "SymbolNode" &&
            keyStr !== "to" &&
            keyStr !== "as" &&
            keyStr !== "path" &&
            keyStr !== "module" &&
            keyStr !== "controller" &&
            keyStr !== "action" &&
            keyStr !== "on" &&
            keyStr !== "via" &&
            keyStr !== "only" &&
            keyStr !== "except" &&
            keyStr !== "param"))
      ) {
        rocketPath = keyStr;
        rocketTarget = valStr;
        continue;
      }
      options.set(keyStr, el.value);
    }
  }

  return { options, rocketPath, rocketTarget };
}

function joinPath(segments: readonly string[]): string {
  const parts: string[] = [];
  for (const raw of segments) {
    const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
    if (!trimmed) continue;
    for (const seg of trimmed.split("/")) {
      if (seg.length > 0) parts.push(seg);
    }
  }
  return `/${parts.join("/")}`;
}

function joinHelper(parts: readonly string[]): string {
  return parts
    .map((p) =>
      p
        .trim()
        .replace(/^\/+|\/+$/g, "")
        .replace(/[^a-zA-Z0-9_]+/g, "_")
        .replace(/^_+|_+$/g, "")
    )
    .filter((p) => p.length > 0)
    .join("_");
}

function resolveController(
  modulePrefix: readonly string[],
  localModule: string | null | undefined,
  explicitController: string | null | undefined,
  fallbackController: string | undefined
): string {
  const raw = explicitController ?? fallbackController ?? "";
  if (!raw) return "";
  if (raw.startsWith("/")) {
    return raw.replace(/^\/+/, "");
  }
  const mods = [...modulePrefix];
  if (localModule && localModule.length > 0) {
    mods.push(localModule);
  }
  const cleanRaw = raw.replace(/^\/+|\/+$/g, "");
  if (mods.length === 0) return cleanRaw;
  const modPath = mods
    .map((m) => m.replace(/^\/+|\/+$/g, ""))
    .filter((m) => m.length > 0)
    .join("/");
  return modPath ? `${modPath}/${cleanRaw}` : cleanRaw;
}

function splitControllerAction(
  toValue: string
): { controller: string; action: string } | null {
  const idx = toValue.indexOf("#");
  if (idx <= 0 || idx === toValue.length - 1) return null;
  const controller = toValue.slice(0, idx).trim();
  const action = toValue.slice(idx + 1).trim();
  if (!controller || !action) return null;
  return { controller, action };
}

function locToCoords(
  mapper: SourceMapper,
  loc: { startOffset: number; length: number }
): { line: number; character: number; length: number } {
  const range = mapper.byteRangeToLspRange(loc.startOffset, loc.length);
  const length =
    range.end.line === range.start.line
      ? Math.max(1, range.end.character - range.start.character)
      : Math.max(1, loc.length);
  return {
    line: range.start.line,
    character: range.start.character,
    length,
  };
}

function sanitizeDrawTarget(raw: string): string[] | null {
  const cleaned = normalizePosixPath(raw.trim()).replace(/^\/+/, "");
  if (!cleaned) return null;
  const parts = cleaned.split("/").filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  if (parts.some((p) => p === "." || p === "..")) return null;
  return parts;
}

function deriveHelperSegmentFromPath(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/^\/+|\/+$/g, "");
  if (!cleaned) return "";
  const segs = cleaned.split("/").filter((s) => s.length > 0);
  if (segs.length === 0) return "";
  // Skip dynamic parameter/glob segments when auto-deriving unnamed route helpers
  if (segs.some((s) => s.startsWith(":") || s.startsWith("*"))) {
    return "";
  }
  return segs
    .map((s) => s.replace(/[^a-zA-Z0-9_]+/g, "_").replace(/^_+|_+$/g, ""))
    .filter((s) => s.length > 0)
    .join("_");
}

function resolveMatchVerbs(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  viaNode: any
): string[] {
  if (!viaNode) return ["MATCH"];
  const raw = readStringOrSymbolList(viaNode);
  if (raw.length === 0) return ["MATCH"];
  const verbs: string[] = [];
  for (const item of raw) {
    const upper = item.toUpperCase();
    if (upper === "ALL") {
      return ["GET", "POST", "PUT", "PATCH", "DELETE"];
    }
    if (!verbs.includes(upper)) {
      verbs.push(upper);
    }
  }
  return verbs.length > 0 ? verbs : ["MATCH"];
}

export interface ParseRoutesOptions {
  targetRubyVersion?: number;
  /** Optional override for reading route files (e.g., live open editor buffer). */
  readFileText?: (absPath: string) => Promise<string | undefined>;
}

/**
 * Checks whether a project-relative POSIX path refers to `config/routes.rb`
 * or a drawn route file under `config/routes/**\/*.rb`.
 */
export function isRailsRouteFile(relativePath: string): boolean {
  const posix = normalizePosixPath(relativePath).replace(/^\.\//, "");
  return (
    posix === "config/routes.rb" ||
    (posix.startsWith("config/routes/") && posix.endsWith(".rb"))
  );
}

/**
 * Extracts routes from a single already-parsed `config/routes.rb` AST (without
 * disk I/O for `draw` statements — useful for pure unit testing).
 */
export function parseRoutesAst(
  parsed: ParsedRubyDocument,
  relativePath = "config/routes.rb"
): IndexedRoute[] {
  const routes: IndexedRoute[] = [];
  walkRoutesNode(
    parsed.result.value,
    parsed.mapper,
    relativePath,
    { pathPrefix: [], modulePrefix: [], asPrefix: [] },
    routes
  );
  return routes;
}

/**
 * Parses `<projectRoot>/config/routes.rb` and any static `draw(:name)` files
 * strictly contained inside `<projectRoot>/config/routes/**\/*.rb` (with symlink
 * containment checks, cycle protection via `visitedFiles`, and max depth 5).
 */
export async function parseProjectRoutes(
  projectRoot: string,
  options: ParseRoutesOptions = {}
): Promise<IndexedRoutesSnapshot | null> {
  const canonicalRoot = canonicalizePath(projectRoot);
  const mainRoutesPath = path.join(canonicalRoot, "config", "routes.rb");
  const expectedRoutesDir = path.join(canonicalRoot, "config", "routes");
  const routesDir = canonicalizePath(expectedRoutesDir);
  const caseFold = process.platform === "darwin" || process.platform === "win32";
  const routesDirSafe =
    normalizePosixPath(caseFold ? routesDir.toLowerCase() : routesDir) ===
    normalizePosixPath(
      caseFold ? expectedRoutesDir.toLowerCase() : expectedRoutesDir
    );

  let mainStats;
  try {
    mainStats = await stat(mainRoutesPath);
  } catch {
    return null;
  }
  if (!mainStats.isFile() || mainStats.size > MAX_INDEXABLE_FILE_BYTES * 4) {
    return null;
  }

  const routes: IndexedRoute[] = [];
  const routeFiles: IndexedRouteFileStat[] = [];
  const seenRouteFilePaths = new Set<string>();
  const visitedFiles = new Set<string>();
  const targetRubyVersion = options.targetRubyVersion ?? 3.3;

  const recordRouteFile = (entry: IndexedRouteFileStat): void => {
    const key = caseFold
      ? entry.relativePath.toLowerCase()
      : entry.relativePath;
    if (seenRouteFilePaths.has(key)) return;
    seenRouteFilePaths.add(key);
    routeFiles.push(entry);
  };

  const parseFileRecursive = async (
    absPath: string,
    scope: RouteScope,
    depth: number
  ): Promise<void> => {
    if (depth > MAX_DRAW_DEPTH || routes.length >= MAX_ROUTES_PER_PROJECT) {
      return;
    }

    let canonicalFile: string;
    let fileStats;
    try {
      canonicalFile = canonicalizePath(absPath);
      fileStats = await stat(canonicalFile);
    } catch {
      return;
    }
    if (!fileStats.isFile() || fileStats.size > MAX_INDEXABLE_FILE_BYTES * 4) {
      return;
    }
    if (!isPathInside(canonicalFile, canonicalRoot)) {
      return;
    }
    if (depth > 0 && !isPathInside(canonicalFile, routesDir)) {
      return;
    }

    const fileKey = normalizePathKey(canonicalFile);
    if (visitedFiles.has(fileKey)) {
      return;
    }
    visitedFiles.add(fileKey);

    const relPath =
      normalizePosixPath(computeRelativePath(canonicalRoot, canonicalFile)) ||
      "config/routes.rb";

    recordRouteFile({
      relativePath: relPath,
      mtimeMs: fileStats.mtimeMs,
      size: fileStats.size,
    });

    let source: string | undefined;
    if (options.readFileText) {
      source = await options.readFileText(canonicalFile);
    }
    if (typeof source !== "string") {
      try {
        source = await readFile(canonicalFile, "utf8");
      } catch {
        return;
      }
    }

    let parsed: ParsedRubyDocument;
    try {
      parsed = await parseRuby(source, {
        targetRubyVersion,
        filepath: canonicalFile,
      });
    } catch {
      return;
    }

    const pendingDraws: Array<{ drawName: string; scope: RouteScope }> = [];
    walkRoutesNode(
      parsed.result.value,
      parsed.mapper,
      relPath,
      scope,
      routes,
      (drawName, drawScope) => {
        pendingDraws.push({ drawName, scope: drawScope });
      }
    );

    for (const draw of pendingDraws) {
      if (routes.length >= MAX_ROUTES_PER_PROJECT) break;
      if (!routesDirSafe) continue;
      const segs = sanitizeDrawTarget(draw.drawName);
      if (!segs) continue;
      const last = segs[segs.length - 1]!;
      const fileSegs = last.endsWith(".rb")
        ? segs
        : [...segs.slice(0, -1), `${last}.rb`];
      const candidate = path.resolve(routesDir, ...fileSegs);
      if (!isPathInside(candidate, routesDir)) continue;
      let existsOnDisk = false;
      try {
        const s = await stat(candidate);
        existsOnDisk = s.isFile();
      } catch {
        existsOnDisk = false;
      }
      if (!existsOnDisk) {
        // Record missing `draw(...)` target with sentinel (-1, -1) so warm-boot
        // reconciliation detects when the drawn file is later created on disk (H3).
        const missingRel = normalizePosixPath(
          path.posix.join("config/routes", ...fileSegs)
        );
        if (isRailsRouteFile(missingRel)) {
          recordRouteFile({
            relativePath: missingRel,
            mtimeMs: -1,
            size: -1,
          });
        }
        continue;
      }
      await parseFileRecursive(candidate, draw.scope, depth + 1);
    }
  };

  await parseFileRecursive(
    mainRoutesPath,
    { pathPrefix: [], modulePrefix: [], asPrefix: [] },
    0
  );

  return { routeFiles, routes };
}

function walkRoutesNode(
  node: Node,
  mapper: SourceMapper,
  relativePath: string,
  scope: RouteScope,
  routes: IndexedRoute[],
  onDraw?: (drawName: string, scope: RouteScope) => void
): void {
  if (routes.length >= MAX_ROUTES_PER_PROJECT) return;

  const type = node.constructor.name;
  if (type === "CallNode") {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const call = node as any;
    const name: string = typeof call.name === "string" ? call.name : "";
    const args: unknown[] = Array.isArray(call.arguments_?.arguments_)
      ? call.arguments_.arguments_
      : [];
    const blockBody: Node | null =
      call.block?.constructor?.name === "BlockNode"
        ? (call.block.body ?? null)
        : null;

    // 1. Top-level `Rails.application.routes.draw do ... end`
    if (name === "draw" && blockBody) {
      walkRoutesNode(blockBody, mapper, relativePath, scope, routes, onDraw);
      return;
    }

    // 2. Static `draw(:admin)` / `draw("api/v5")` delegation
    if (name === "draw" && !blockBody && call.receiver === null && args.length > 0) {
      const target = readStringOrSymbol(args[0]);
      if (target && onDraw) {
        onDraw(target, scope);
      }
      return;
    }

    if (call.receiver === null) {
      const { options, rocketPath, rocketTarget } = extractCallOptions(args);

      // 3. `namespace :admin`
      if (name === "namespace" && blockBody && args.length > 0) {
        const nsName = readStringOrSymbol(args[0]);
        if (nsName) {
          const pathOpt = options.has("path")
            ? (readStringOrSymbolAllowEmpty(options.get("path")) ?? undefined)
            : undefined;
          const modOpt = options.has("module")
            ? (readStringOrSymbolAllowEmpty(options.get("module")) ?? undefined)
            : undefined;
          const asOpt = options.has("as")
            ? (readStringOrSymbolAllowEmpty(options.get("as")) ?? undefined)
            : undefined;

          const nextScope: RouteScope = {
            ...scope,
            pathPrefix:
              pathOpt !== undefined
                ? pathOpt.length > 0
                  ? [...scope.pathPrefix, pathOpt]
                  : [...scope.pathPrefix]
                : [...scope.pathPrefix, nsName],
            modulePrefix:
              modOpt !== undefined
                ? modOpt.length > 0
                  ? [...scope.modulePrefix, modOpt]
                  : [...scope.modulePrefix]
                : [...scope.modulePrefix, nsName],
            asPrefix:
              asOpt !== undefined
                ? asOpt.length > 0
                  ? [...scope.asPrefix, asOpt]
                  : [...scope.asPrefix]
                : [...scope.asPrefix, nsName],
            scopeController: undefined,
            resourceController: undefined,
            resourceMode: undefined,
          };
          walkRoutesNode(blockBody, mapper, relativePath, nextScope, routes, onDraw);
          return;
        }
      }

      // 4. `scope "/v5", module: :api, as: :v5, controller: :sessions do ... end`
      if (name === "scope" && blockBody) {
        const positionalPath =
          args.length > 0 ? readStringOrSymbolAllowEmpty(args[0]) : null;
        const pathOpt = options.has("path")
          ? readStringOrSymbolAllowEmpty(options.get("path"))
          : positionalPath;
        const modOpt = options.has("module")
          ? readStringOrSymbolAllowEmpty(options.get("module"))
          : null;
        const asOpt = options.has("as")
          ? readStringOrSymbolAllowEmpty(options.get("as"))
          : null;
        const ctrlOpt = options.has("controller")
          ? readStringOrSymbol(options.get("controller"))
          : null;

        const nextScope: RouteScope = {
          ...scope,
          pathPrefix:
            pathOpt && pathOpt.length > 0
              ? [...scope.pathPrefix, pathOpt]
              : [...scope.pathPrefix],
          modulePrefix:
            modOpt && modOpt.length > 0
              ? [...scope.modulePrefix, modOpt]
              : [...scope.modulePrefix],
          asPrefix:
            asOpt && asOpt.length > 0
              ? [...scope.asPrefix, asOpt]
              : [...scope.asPrefix],
          scopeController: ctrlOpt
            ? resolveController(
                modOpt ? [...scope.modulePrefix, modOpt] : scope.modulePrefix,
                undefined,
                ctrlOpt,
                undefined
              )
            : scope.scopeController,
          resourceMode: undefined,
        };
        walkRoutesNode(blockBody, mapper, relativePath, nextScope, routes, onDraw);
        return;
      }

      // 5. `constraints(...) { ... }`, `defaults(...) { ... }`, `concern(...)`
      if (
        (name === "constraints" || name === "defaults" || name === "authenticated") &&
        blockBody
      ) {
        walkRoutesNode(blockBody, mapper, relativePath, scope, routes, onDraw);
        return;
      }

      // 6. `member do ... end` / `collection do ... end` inside `resources`/`resource`
      if ((name === "member" || name === "collection") && blockBody) {
        walkRoutesNode(
          blockBody,
          mapper,
          relativePath,
          { ...scope, resourceMode: name },
          routes,
          onDraw
        );
        return;
      }

      // 7. `resources :orders` / `resource :profile`
      if ((name === "resources" || name === "resource") && args.length > 0) {
        const isSingular = name === "resource";
        const resourceNames: string[] = [];
        for (const arg of args) {
          const val = readStringOrSymbol(arg);
          if (val) resourceNames.push(val);
        }

        const onlyList = options.has("only")
          ? new Set(readStringOrSymbolList(options.get("only")))
          : null;
        const exceptList = options.has("except")
          ? new Set(readStringOrSymbolList(options.get("except")))
          : null;
        const asDisabled = options.get("as")?.constructor?.name === "NilNode";
        const asOpt =
          options.has("as") && !asDisabled
            ? (readStringOrSymbolAllowEmpty(options.get("as")) ?? undefined)
            : undefined;
        const pathOpt = options.has("path")
          ? (readStringOrSymbolAllowEmpty(options.get("path")) ?? undefined)
          : undefined;
        const ctrlOpt = options.has("controller")
          ? (readStringOrSymbol(options.get("controller")) ?? undefined)
          : undefined;
        const modOpt = options.has("module")
          ? (readStringOrSymbolAllowEmpty(options.get("module")) ?? undefined)
          : undefined;
        const paramOpt = options.has("param")
          ? (readStringOrSymbol(options.get("param")) ?? undefined)
          : undefined;

        const baseActions: readonly string[] = isSingular
          ? DEFAULT_SINGULAR_RESOURCE_ACTIONS
          : DEFAULT_RESOURCES_ACTIONS;
        const enabledActions = new Set<string>(
          baseActions.filter((act) => {
            if (onlyList && !onlyList.has(act)) return false;
            if (exceptList && exceptList.has(act)) return false;
            return true;
          })
        );

        const coords = locToCoords(mapper, call.messageLoc ?? call.location);

        for (const resName of resourceNames) {
          const singularName = isSingular ? resName : singularize(resName);
          const pluralAsSeg = asOpt !== undefined ? asOpt : resName;
          const singularAsSeg =
            asOpt !== undefined
              ? isSingular
                ? asOpt
                : singularize(asOpt)
              : singularName;

          const pathSeg = pathOpt !== undefined ? pathOpt : resName;
          const resPathSegments =
            pathSeg.length > 0 ? [...scope.pathPrefix, pathSeg] : [...scope.pathPrefix];
          const basePath = joinPath(resPathSegments);
          const paramToken = `:${paramOpt ?? "id"}`;
          const memberPathSegments = isSingular
            ? resPathSegments
            : [...resPathSegments, paramToken];
          const memberPath = joinPath(memberPathSegments);

          const controller = resolveController(
            scope.modulePrefix,
            modOpt ?? undefined,
            ctrlOpt,
            isSingular ? pluralize(resName) : resName
          );

          const pluralHelper = joinHelper([...scope.asPrefix, pluralAsSeg]);
          const singularHelper = joinHelper([...scope.asPrefix, singularAsSeg]);

          const pushRoute = (
            helperBase: string,
            verbs: string[],
            pathPattern: string,
            action: string
          ): void => {
            if (asDisabled || !helperBase || routes.length >= MAX_ROUTES_PER_PROJECT) {
              return;
            }
            routes.push({
              helperBase,
              verbs,
              pathPattern,
              controller,
              action,
              relativePath,
              ...coords,
            });
          };

          if (isSingular) {
            if (enabledActions.has("new")) {
              pushRoute(
                joinHelper(["new", singularHelper]),
                ["GET"],
                joinPath([...resPathSegments, "new"]),
                "new"
              );
            }
            if (enabledActions.has("edit")) {
              pushRoute(
                joinHelper(["edit", singularHelper]),
                ["GET"],
                joinPath([...resPathSegments, "edit"]),
                "edit"
              );
            }
            const mainVerbs: string[] = [];
            let primaryAction = "show";
            if (enabledActions.has("show")) mainVerbs.push("GET");
            if (enabledActions.has("update")) {
              mainVerbs.push("PATCH", "PUT");
              if (!enabledActions.has("show")) primaryAction = "update";
            }
            if (enabledActions.has("destroy")) {
              mainVerbs.push("DELETE");
              if (!enabledActions.has("show") && !enabledActions.has("update")) {
                primaryAction = "destroy";
              }
            }
            if (enabledActions.has("create")) {
              mainVerbs.push("POST");
              if (mainVerbs.length === 1) primaryAction = "create";
            }
            if (mainVerbs.length > 0) {
              pushRoute(singularHelper, mainVerbs, basePath, primaryAction);
            }
          } else {
            // Collection helper (`orders_path`, or `series_index_path` if uncountable)
            const collectionVerbs: string[] = [];
            let collectionAction = "index";
            if (enabledActions.has("index")) collectionVerbs.push("GET");
            if (enabledActions.has("create")) {
              collectionVerbs.push("POST");
              if (!enabledActions.has("index")) collectionAction = "create";
            }
            if (collectionVerbs.length > 0) {
              const colHelper =
                pluralHelper === singularHelper && enabledActions.has("show")
                  ? `${pluralHelper}_index`
                  : pluralHelper;
              pushRoute(colHelper, collectionVerbs, basePath, collectionAction);
            }

            if (enabledActions.has("new")) {
              pushRoute(
                joinHelper(["new", singularHelper]),
                ["GET"],
                joinPath([...resPathSegments, "new"]),
                "new"
              );
            }
            if (enabledActions.has("edit")) {
              pushRoute(
                joinHelper(["edit", singularHelper]),
                ["GET"],
                joinPath([...memberPathSegments, "edit"]),
                "edit"
              );
            }

            const memberVerbs: string[] = [];
            let memberAction = "show";
            if (enabledActions.has("show")) memberVerbs.push("GET");
            if (enabledActions.has("update")) {
              memberVerbs.push("PATCH", "PUT");
              if (!enabledActions.has("show")) memberAction = "update";
            }
            if (enabledActions.has("destroy")) {
              memberVerbs.push("DELETE");
              if (!enabledActions.has("show") && !enabledActions.has("update")) {
                memberAction = "destroy";
              }
            }
            if (memberVerbs.length > 0) {
              pushRoute(singularHelper, memberVerbs, memberPath, memberAction);
            }
          }

          if (blockBody) {
            const nestedParamToken = `:${singularName}_${paramOpt ?? "id"}`;
            const nestedPathPrefix = isSingular
              ? resPathSegments
              : [...resPathSegments, nestedParamToken];
            const nestedAsPrefix =
              singularAsSeg.length > 0
                ? [...scope.asPrefix, singularAsSeg]
                : [...scope.asPrefix];
            const nestedModulePrefix =
              modOpt && modOpt.length > 0
                ? [...scope.modulePrefix, modOpt]
                : [...scope.modulePrefix];

            const childScope: RouteScope = {
              pathPrefix: nestedPathPrefix,
              modulePrefix: nestedModulePrefix,
              asPrefix: nestedAsPrefix,
              scopeController: undefined,
              resourceController: controller,
              resourceMode: undefined,
              memberPathPrefix: memberPathSegments,
              memberAsPrefix: nestedAsPrefix,
              collectionPathPrefix: resPathSegments,
              collectionAsPrefix:
                pluralAsSeg.length > 0
                  ? [...scope.asPrefix, pluralAsSeg]
                  : [...scope.asPrefix],
            };
            walkRoutesNode(blockBody, mapper, relativePath, childScope, routes, onDraw);
          }
        }
        return;
      }

      // 8. `root "home#index"` / `root to: "home#index"`
      if (name === "root") {
        const toOpt = options.has("to")
          ? readStringOrSymbol(options.get("to"))
          : args.length > 0
            ? readStringOrSymbol(args[0])
            : null;
        const ctrlOpt = options.has("controller")
          ? readStringOrSymbol(options.get("controller"))
          : null;
        const actionOpt = options.has("action")
          ? readStringOrSymbol(options.get("action"))
          : null;
        const asDisabled = options.get("as")?.constructor?.name === "NilNode";
        const asOpt =
          options.has("as") && !asDisabled
            ? readStringOrSymbol(options.get("as"))
            : null;
        if (asDisabled) return;

        let controller = "";
        let action = actionOpt ?? "index";
        if (toOpt) {
          const split = splitControllerAction(toOpt);
          if (split) {
            controller = resolveController(
              scope.modulePrefix,
              undefined,
              split.controller,
              undefined
            );
            action = split.action;
          }
        } else if (ctrlOpt) {
          controller = resolveController(
            scope.modulePrefix,
            undefined,
            ctrlOpt,
            undefined
          );
        }

        const helperBase = joinHelper([...scope.asPrefix, asOpt ?? "root"]);
        if (helperBase) {
          const coords = locToCoords(mapper, call.messageLoc ?? call.location);
          routes.push({
            helperBase,
            verbs: ["GET"],
            pathPattern: joinPath(scope.pathPrefix),
            controller,
            action,
            relativePath,
            ...coords,
          });
        }
        return;
      }

      // 9. HTTP verb routes: `get`, `post`, `put`, `patch`, `delete`, `match`
      if (HTTP_VERB_METHODS.has(name)) {
        const firstArgStr =
          args.length > 0 ? readStringOrSymbol(args[0]) : null;
        const rawPath = rocketPath ?? firstArgStr;
        if (!rawPath) return;

        const toOpt =
          rocketTarget ??
          (options.has("to") ? readStringOrSymbol(options.get("to")) : null);
        const ctrlOpt = options.has("controller")
          ? readStringOrSymbol(options.get("controller"))
          : null;
        const actionOpt = options.has("action")
          ? readStringOrSymbol(options.get("action"))
          : null;
        const asDisabled = options.get("as")?.constructor?.name === "NilNode";
        const asOpt =
          options.has("as") && !asDisabled
            ? readStringOrSymbol(options.get("as"))
            : null;
        const onOpt = options.has("on")
          ? readStringOrSymbol(options.get("on"))
          : null;

        const effectiveMode =
          onOpt === "member" || onOpt === "collection"
            ? onOpt
            : scope.resourceMode;

        // Handle shorthand `get "orders#show"` (no explicit `to:`)
        let cleanRawPath = rawPath;
        let shorthandTarget: { controller: string; action: string } | null = null;
        if (!toOpt && rawPath.includes("#")) {
          shorthandTarget = splitControllerAction(rawPath);
          if (shorthandTarget) {
            cleanRawPath = `${shorthandTarget.controller}/${shorthandTarget.action}`;
          }
        }

        let controller = "";
        let action = actionOpt ?? "";
        if (toOpt) {
          const split = splitControllerAction(toOpt);
          if (split) {
            controller = resolveController(
              scope.modulePrefix,
              undefined,
              split.controller,
              undefined
            );
            action = split.action;
          }
        } else if (shorthandTarget) {
          controller = resolveController(
            scope.modulePrefix,
            undefined,
            shorthandTarget.controller,
            undefined
          );
          action = shorthandTarget.action;
        } else if (ctrlOpt) {
          controller = resolveController(
            scope.modulePrefix,
            undefined,
            ctrlOpt,
            undefined
          );
          action = action || deriveHelperSegmentFromPath(cleanRawPath);
        } else if (scope.scopeController) {
          // VM2: Explicit `scope controller: :sessions` takes precedence over path splitting
          controller = scope.scopeController;
          action = action || deriveHelperSegmentFromPath(cleanRawPath);
        } else {
          // Check multi-segment `"orders/export"` paths before implicit `resourceController`
          // so `get "audit_logs/export"` inside `resources :orders` maps to `audit_logs#export`.
          const pathSegs = cleanRawPath
            .replace(/^\/+|\/+$/g, "")
            .split("/")
            .filter((s) => s.length > 0 && !s.startsWith(":"));
          if (!effectiveMode && pathSegs.length >= 2) {
            controller = resolveController(
              scope.modulePrefix,
              undefined,
              pathSegs.slice(0, -1).join("/"),
              undefined
            );
            action = action || pathSegs[pathSegs.length - 1]!;
          } else if (scope.resourceController) {
            controller = scope.resourceController;
            action = action || deriveHelperSegmentFromPath(cleanRawPath);
          } else if (pathSegs.length >= 2) {
            controller = resolveController(
              scope.modulePrefix,
              undefined,
              pathSegs.slice(0, -1).join("/"),
              undefined
            );
            action = action || pathSegs[pathSegs.length - 1]!;
          }
        }

        if (asDisabled) return;

        let pathPattern: string;
        let helperBase: string;

        if (effectiveMode === "member") {
          pathPattern = joinPath([
            ...(scope.memberPathPrefix ?? scope.pathPrefix),
            cleanRawPath,
          ]);
          const actionSeg = asOpt ?? deriveHelperSegmentFromPath(cleanRawPath);
          helperBase = actionSeg
            ? joinHelper([actionSeg, ...(scope.memberAsPrefix ?? scope.asPrefix)])
            : "";
        } else if (effectiveMode === "collection") {
          pathPattern = joinPath([
            ...(scope.collectionPathPrefix ?? scope.pathPrefix),
            cleanRawPath,
          ]);
          const actionSeg = asOpt ?? deriveHelperSegmentFromPath(cleanRawPath);
          helperBase = actionSeg
            ? joinHelper([
                actionSeg,
                ...(scope.collectionAsPrefix ?? scope.asPrefix),
              ])
            : "";
        } else {
          pathPattern = joinPath([...scope.pathPrefix, cleanRawPath]);
          const seg = asOpt ?? deriveHelperSegmentFromPath(cleanRawPath);
          helperBase = seg ? joinHelper([...scope.asPrefix, seg]) : "";
        }

        if (helperBase) {
          const verbs =
            name === "match"
              ? resolveMatchVerbs(options.get("via"))
              : [name.toUpperCase()];
          const coords = locToCoords(mapper, call.messageLoc ?? call.location);
          routes.push({
            helperBase,
            verbs,
            pathPattern,
            controller,
            action,
            relativePath,
            ...coords,
          });
        }
        return;
      }
    }
  }

  for (const child of node.compactChildNodes()) {
    if (child) {
      walkRoutesNode(child, mapper, relativePath, scope, routes, onDraw);
    }
  }
}
