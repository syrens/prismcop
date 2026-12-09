import { statSync } from "node:fs";
import path from "node:path";
import {
  canonicalizePath,
  isPathInside,
  normalizePosixPath,
} from "../config.js";
import { filePathToUri, type IndexedSymbol } from "./types.js";

export const RAILS_VIEW_EXTENSIONS = [
  ".html.erb",
  ".turbo_stream.erb",
  ".json.jbuilder",
  ".text.erb",
  ".erb",
  ".html.haml",
  ".html.slim",
] as const;

const LINE_ONE_RANGE = {
  start: { line: 0, character: 0 },
  end: { line: 0, character: 0 },
};

/**
 * Extracts the Rails view directory path from a controller's relative path
 * (e.g., `app/controllers/admin/orders_controller.rb` -> `"admin/orders"`).
 */
export function deriveControllerViewDir(
  relativeFilePath: string
): string | null {
  const posix = normalizePosixPath(relativeFilePath).replace(/^\.\//, "");
  const match = posix.match(/^app\/controllers\/(.+)_controller\.rb$/);
  return match ? match[1]! : null;
}

function deriveViewDirFromFile(relativeFilePath: string): string | null {
  const fromController = deriveControllerViewDir(relativeFilePath);
  if (fromController) return fromController;

  const posix = normalizePosixPath(relativeFilePath).replace(/^\.\//, "");
  const viewMatch = posix.match(/^app\/views\/(.+)\/[^/]+$/);
  if (viewMatch) return viewMatch[1]!;

  const mailerMatch = posix.match(/^app\/mailers\/(.+_mailer)\.rb$/);
  if (mailerMatch) return mailerMatch[1]!;

  return null;
}

function sanitizeTemplateSegments(rawTemplate: string): string[] | null {
  const cleaned = normalizePosixPath(rawTemplate.trim()).replace(/^\/+/, "");
  if (!cleaned) return null;
  const parts = cleaned.split("/").filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  if (parts.some((p) => p === "." || p === "..")) return null;
  return parts;
}

function buildViewSymbol(
  projectRoot: string,
  absFilePath: string,
  relativePath: string,
  isPartial: boolean
): IndexedSymbol {
  const canonical = canonicalizePath(absFilePath);
  const baseName = path.posix.basename(relativePath);
  return {
    name: baseName,
    qualifiedName: relativePath,
    containerName: path.posix.dirname(relativePath),
    kind: "constant",
    visibility: "public",
    signature: isPartial
      ? `# Rails Partial: ${relativePath}`
      : `# Rails View: ${relativePath}`,
    filePath: canonical,
    relativePath,
    uri: filePathToUri(canonical),
    range: LINE_ONE_RANGE,
    selectionRange: LINE_ONE_RANGE,
    isViewTarget: true,
  };
}

function probeViewCandidates(
  projectRoot: string,
  viewDirRel: string,
  baseName: string,
  isPartial: boolean
): IndexedSymbol[] {
  const results: IndexedSymbol[] = [];
  const filePrefix =
    isPartial && !baseName.startsWith("_") ? `_${baseName}` : baseName;

  // If the literal already contains a dot (e.g. `show.html` or `show.html.erb`),
  // probe the exact name first, then `.erb`, then standard view extensions (deduplicated).
  const candidateNames = filePrefix.includes(".")
    ? [
        ...new Set([
          filePrefix,
          `${filePrefix}.erb`,
          ...RAILS_VIEW_EXTENSIONS.map((ext) => `${filePrefix}${ext}`),
        ]),
      ]
    : RAILS_VIEW_EXTENSIONS.map((ext) => `${filePrefix}${ext}`);

  const viewsBase = viewDirRel ? `app/views/${viewDirRel}` : "app/views";
  for (const fileName of candidateNames) {
    const relPath = `${viewsBase}/${fileName}`;
    const rawAbs = path.resolve(projectRoot, ...relPath.split("/"));
    if (!isPathInside(rawAbs, projectRoot)) continue;
    let canonical: string;
    try {
      canonical = canonicalizePath(rawAbs);
      if (!isPathInside(canonical, projectRoot)) continue;
      if (!statSync(canonical).isFile()) continue;
    } catch {
      continue;
    }
    results.push(buildViewSymbol(projectRoot, canonical, relPath, isPartial));
  }
  return results;
}

/**
 * Resolves a controller action `def <action>` in `app/controllers/**\/*_controller.rb`
 * to existing template file(s) under `app/views/<controller_dir>/<action>.<ext>`.
 */
export function resolveControllerActionViews(
  projectRoot: string,
  relativeFilePath: string,
  actionName: string
): IndexedSymbol[] {
  const controllerDir = deriveControllerViewDir(relativeFilePath);
  if (!controllerDir) return [];
  const segs = sanitizeTemplateSegments(actionName);
  if (!segs || segs.length !== 1) return [];
  return probeViewCandidates(projectRoot, controllerDir, segs[0]!, false);
}

/**
 * Resolves literal `render :show`, `render "admin/orders/show"`,
 * `render partial: "item"`, or `render partial: "shared/header"` calls
 * to existing view/partial file(s) inside `<projectRoot>/app/views/**`.
 */
export function resolveRenderCallViews(
  projectRoot: string,
  relativeFilePath: string,
  rawTemplate: string,
  isPartial: boolean,
  allowPartialFallback: boolean
): IndexedSymbol[] {
  const segments = sanitizeTemplateSegments(rawTemplate);
  if (!segments) return [];

  let targetDir: string;
  let baseName: string;
  if (segments.length > 1) {
    targetDir = segments.slice(0, -1).join("/");
    baseName = segments[segments.length - 1]!;
  } else {
    const inferredDir = deriveViewDirFromFile(relativeFilePath);
    if (!inferredDir) return [];
    targetDir = inferredDir;
    baseName = segments[0]!;
  }

  const direct = probeViewCandidates(projectRoot, targetDir, baseName, isPartial);
  if (direct.length > 0) return direct;

  if (!isPartial && allowPartialFallback) {
    return probeViewCandidates(projectRoot, targetDir, baseName, true);
  }

  return [];
}
