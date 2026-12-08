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
}

export interface IndexedClassMeta {
  qualifiedName: string;
  name: string;
  kind: "class" | "module";
  superclass?: string;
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
