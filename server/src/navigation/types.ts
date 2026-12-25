import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Range } from "vscode-languageserver/node";
import { isWindowsDrivePath, normalizePosixPath } from "../config.js";

export type IndexedSymbolKind =
  | "class"
  | "module"
  | "method"
  | "singleton_method"
  | "constant"
  | "attr"
  | "scope"
  | "association";

export type SymbolVisibility = "public" | "private" | "protected";

export interface IndexedSymbol {
  name: string;
  qualifiedName: string;
  containerName: string;
  kind: IndexedSymbolKind;
  visibility: SymbolVisibility;
  signature: string;
  filePath: string;
  relativePath: string;
  uri: string;
  range: Range;
  selectionRange: Range;
  superclass?: string;
  mixins?: string[];
  targetClassName?: string;
  /** Optional target metadata for `delegate :foo, to: :bar` declarations. */
  delegateTo?: {
    receiver: string;
    targetMethod: string;
  };
  /** Transient metadata set only when a `delegate` symbol jumps through to its target. */
  delegateFrom?: {
    qualifiedName: string;
    relativePath: string;
    uri: string;
    line: number;
  };
  /** Transient metadata set only when resolved to a `db/schema.rb` column. */
  schemaColumnMeta?: {
    tableName: string;
    columnType: string;
    nullable?: boolean;
    defaultValue?: string;
  };
  /** Transient flag set only when resolved to an `app/views/**` file. */
  isViewTarget?: boolean;
  /** Transient metadata set only when resolved to a Rails route helper (`config/routes.rb`). */
  routeMeta?: {
    helperBase: string;
    verbs: string[];
    pathPattern: string;
    controller: string;
    action: string;
    controllerTarget?: {
      qualifiedName: string;
      uri: string;
      line: number;
    };
  };
}

export type IndexedReferenceKind =
  | "call"
  | "constant"
  | "callback"
  | "block_pass";

export interface IndexedReference {
  name: string;
  kind: IndexedReferenceKind;
  line: number;
  character: number;
  length: number;
  receiverHint?: string;
  /**
   * Enclosing lexical class/module namespace (`ctx.namespaces.join("::")`) for
   * unqualified constant reads (sibling-namespace isolation) and untyped
   * explicit-receiver calls (protected method peer-receiver matching).
   */
  namespaceContext?: string;
}

export interface IndexedSchemaColumn {
  name: string;
  columnType: string;
  nullable?: boolean;
  defaultValue?: string;
  line: number;
  character: number;
  length: number;
}

export interface IndexedSchemaTable {
  tableName: string;
  line: number;
  character: number;
  length: number;
  columns: IndexedSchemaColumn[];
}

export interface IndexedSchemaSnapshot {
  mtimeMs: number;
  size: number;
  tables: IndexedSchemaTable[];
}

export interface IndexedRoute {
  helperBase: string;
  verbs: string[];
  pathPattern: string;
  controller: string;
  action: string;
  relativePath: string;
  line: number;
  character: number;
  length: number;
}

export interface IndexedRouteFileStat {
  relativePath: string;
  mtimeMs: number;
  size: number;
}

export interface IndexedRoutesSnapshot {
  routeFiles: IndexedRouteFileStat[];
  routes: IndexedRoute[];
}

export interface IndexedClassMeta {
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
  filePath: string;
}

export interface NavigationSettings {
  enabled: boolean;
  hoverEnabled: boolean;
  maxFiles: number;
  indexTests: boolean;
}

export const DEFAULT_NAVIGATION_MAX_FILES = 5000;
export const DEFAULT_NAVIGATION_INDEX_TESTS = false;
export const MAX_INDEXABLE_FILE_BYTES = 512 * 1024; // 512 KB

/**
 * Converts an OS filesystem path (POSIX or Windows drive path, on any host OS)
 * into a clean `file://` URI, preserving `file:///C:/...` drive formatting
 * without percent-encoding the Windows drive colon.
 */
export function filePathToUri(filePath: string): string {
  if (isWindowsDrivePath(filePath)) {
    const normalized = normalizePosixPath(filePath);
    const drive = normalized[0]!.toUpperCase();
    const restRaw = normalized.slice(2);
    const segments = restRaw
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/");
    const leadingSlash = segments.startsWith("/") ? segments : `/${segments}`;
    return `file:///${drive}:${leadingSlash}`;
  }
  return pathToFileURL(path.resolve(filePath)).href;
}
