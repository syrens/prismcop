import path from "node:path";
import type { Node } from "@ruby/prism";
import type { Position, Range } from "vscode-languageserver/node";
import {
  canonicalizePath,
  computeRelativePath,
  isWindowsDrivePath,
  normalizePathKey,
  normalizePosixPath,
} from "../config.js";
import type { ParsedRubyDocument, SourceMapper } from "../parser.js";
import {
  camelize,
  moduleBodyExtendsConcern,
  RAILS_CALLBACK_DSL_METHODS,
  singularize,
} from "./extractor.js";
import {
  resolveControllerActionViews,
  resolveRenderCallViews,
} from "./railsViews.js";
import { modelTableNameCandidates } from "./schemaParser.js";
import type { ProjectSymbolIndex } from "./symbolIndex.js";
import {
  filePathToUri,
  type IndexedSchemaTable,
  type IndexedSymbol,
} from "./types.js";

const MAX_HIERARCHY_DEPTH = 8;
const MAX_DELEGATE_DEPTH = 4;
const MAX_FALLBACK_RESULTS = 20;

const ASSOCIATION_METHODS = new Set([
  "belongs_to",
  "has_one",
  "has_many",
  "has_and_belongs_to_many",
]);

const PLURAL_ASSOCIATION_METHODS = new Set([
  "has_many",
  "has_and_belongs_to_many",
]);

const INSTANCE_CONSTRUCTOR_METHODS = new Set([
  "new",
  "find",
  "find_by",
  "find_by!",
  "create",
  "create!",
  "build",
  "first",
  "first!",
  "last",
  "last!",
  "take",
  "take!",
  "find_or_create_by",
  "find_or_create_by!",
  "find_or_initialize_by",
]);

const CONSTANT_KINDS = new Set(["class", "module", "constant"]);
const INSTANCE_CALLABLE_KINDS = new Set(["method", "attr", "association"]);
const SINGLETON_CALLABLE_KINDS = new Set(["singleton_method", "scope"]);
const ALL_CALLABLE_KINDS = new Set([
  "method",
  "singleton_method",
  "attr",
  "scope",
  "association",
]);

export interface ResolutionResult {
  originRange: Range;
  matches: IndexedSymbol[];
}

interface ByteLoc {
  startOffset: number;
  length: number;
}

function locCoversOffset(loc: ByteLoc | null | undefined, offset: number): boolean {
  if (!loc) return false;
  return offset >= loc.startOffset && offset <= loc.startOffset + loc.length;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readConstantPath(node: any, mapper: SourceMapper): string {
  if (!node) return "";
  const type = node.constructor?.name;
  if (type === "ConstantReadNode" && typeof node.name === "string") {
    return node.name;
  }
  if (type === "ConstantPathNode") {
    const name = typeof node.name === "string" ? node.name : "";
    if (!node.parent) {
      return `::${name}`;
    }
    const parent = readConstantPath(node.parent, mapper);
    return parent ? `${parent}::${name}` : name;
  }
  if (node.location) {
    return mapper
      .sliceBytes(node.location.startOffset, node.location.length)
      .replace(/\s+/g, "")
      .trim();
  }
  return "";
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readSymbolOrString(node: any): string | null {
  if (!node) return null;
  const type = node.constructor?.name;
  if (type === "SymbolNode" || type === "StringNode") {
    const val = node.unescaped?.value;
    return typeof val === "string" && val.length > 0 ? val : null;
  }
  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readClassNameOption(args: readonly any[]): string | null {
  for (let i = args.length - 1; i >= 0; i--) {
    const arg = args[i];
    const type = arg?.constructor?.name;
    if (type !== "KeywordHashNode" && type !== "HashNode") continue;
    const elements = arg.elements;
    if (!Array.isArray(elements)) continue;
    for (const el of elements) {
      if (el?.constructor?.name !== "AssocNode") continue;
      if (readSymbolOrString(el.key) === "class_name") {
        return readSymbolOrString(el.value);
      }
    }
  }
  return null;
}

function splitSegments(rawPath: string): {
  rootAnchored: boolean;
  segments: string[];
} {
  const trimmed = rawPath.trim();
  const rootAnchored = trimmed.startsWith("::");
  const clean = rootAnchored ? trimmed.slice(2) : trimmed;
  const segments = clean
    .split("::")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return { rootAnchored, segments };
}

function dedupeSymbols(symbols: readonly IndexedSymbol[]): IndexedSymbol[] {
  const seen = new Set<string>();
  const out: IndexedSymbol[] = [];
  for (const sym of symbols) {
    const key = `${normalizePathKey(sym.filePath)}:${sym.range.start.line}:${sym.range.start.character}:${sym.kind}:${sym.qualifiedName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(sym);
  }
  return out;
}

type CursorHit =
  | {
      kind: "constant";
      rawPath: string;
      originLoc: ByteLoc;
      namespaces: string[];
    }
  | {
      kind: "callback_symbol";
      methodName: string;
      originLoc: ByteLoc;
      namespaces: string[];
      inSingletonClass: boolean;
    }
  | {
      kind: "association_symbol";
      targetClassName: string;
      originLoc: ByteLoc;
      namespaces: string[];
    }
  | {
      kind: "method_call";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      callNode: any;
      methodName: string;
      originLoc: ByteLoc;
      namespaces: string[];
      inSingletonClass: boolean;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      enclosingDef: any | null;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      enclosingContainerNode: any;
    }
  | {
      kind: "def_name";
      methodName: string;
      isSingleton: boolean;
      isDslDecl?: boolean;
      originLoc: ByteLoc;
      defLine: number;
      namespaces: string[];
    }
  | {
      kind: "super";
      originLoc: ByteLoc;
      namespaces: string[];
      inSingletonClass: boolean;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      enclosingDef: any | null;
    }
  | {
      kind: "symbol_to_proc";
      methodName: string;
      originLoc: ByteLoc;
      namespaces: string[];
    }
  | {
      kind: "render_view";
      templateName: string;
      isPartial: boolean;
      allowPartialFallback: boolean;
      originLoc: ByteLoc;
    };

interface HitContext {
  namespaces: string[];
  inSingletonClass: boolean;
  inConcern: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  enclosingDef: any | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  enclosingContainerNode: any;
}

function findCursorHit(
  root: Node,
  mapper: SourceMapper,
  offset: number
): CursorHit | null {
  let bestHit: CursorHit | null = null;

  const walk = (node: Node, ctx: HitContext): void => {
    if (!locCoversOffset(node.location, offset)) {
      return;
    }

    const type = node.constructor.name;

    if (type === "ModuleNode" || type === "ClassNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const decl = node as any;
      if (decl.constantPath && locCoversOffset(decl.constantPath.location, offset)) {
        walk(decl.constantPath, ctx);
        return;
      }
      if (type === "ClassNode" && decl.superclass && locCoversOffset(decl.superclass.location, offset)) {
        walk(decl.superclass, ctx);
        return;
      }

      const rawPath = decl.constantPath
        ? readConstantPath(decl.constantPath, mapper)
        : String(decl.name ?? "");
      const { rootAnchored, segments } = splitSegments(rawPath);
      const nextNamespaces = rootAnchored
        ? segments
        : [...ctx.namespaces, ...segments];

      if (decl.body) {
        const isConcernClassMethods =
          type === "ModuleNode" &&
          rawPath === "ClassMethods" &&
          ctx.inConcern;
        const isConcernMod =
          type === "ModuleNode" &&
          !isConcernClassMethods &&
          moduleBodyExtendsConcern(decl.body, mapper);
        walk(decl.body, {
          namespaces: isConcernClassMethods ? ctx.namespaces : nextNamespaces,
          inSingletonClass: isConcernClassMethods,
          inConcern: isConcernMod,
          enclosingDef: null,
          enclosingContainerNode: decl,
        });
      }
      return;
    }

    if (type === "SingletonClassNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const scls = node as any;
      if (scls.expression && locCoversOffset(scls.expression.location, offset)) {
        walk(scls.expression, ctx);
        return;
      }
      if (scls.body) {
        walk(scls.body, {
          namespaces: ctx.namespaces,
          inSingletonClass: true,
          inConcern: false,
          enclosingDef: null,
          enclosingContainerNode: scls,
        });
      }
      return;
    }

    if (type === "DefNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const def = node as any;
      if (def.receiver && locCoversOffset(def.receiver.location, offset)) {
        walk(def.receiver, ctx);
        return;
      }
      if (def.nameLoc && locCoversOffset(def.nameLoc, offset)) {
        bestHit = {
          kind: "def_name",
          methodName: String(def.name ?? ""),
          isSingleton: Boolean(def.receiver) || ctx.inSingletonClass,
          originLoc: def.nameLoc,
          defLine: mapper.byteOffsetToPosition(def.location.startOffset).line,
          namespaces: ctx.namespaces,
        };
        return;
      }
      if (def.body && locCoversOffset(def.body.location, offset)) {
        walk(def.body, {
          ...ctx,
          enclosingDef: def,
        });
      }
      return;
    }

    if (type === "ConstantReadNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cr = node as any;
      bestHit = {
        kind: "constant",
        rawPath: String(cr.name ?? ""),
        originLoc: cr.location,
        namespaces: ctx.namespaces,
      };
      return;
    }

    if (type === "ConstantPathNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cp = node as any;
      if (cp.parent && locCoversOffset(cp.parent.location, offset)) {
        walk(cp.parent, ctx);
        return;
      }
      const originLoc =
        cp.nameLoc && locCoversOffset(cp.nameLoc, offset)
          ? cp.nameLoc
          : cp.location;
      bestHit = {
        kind: "constant",
        rawPath: readConstantPath(cp, mapper),
        originLoc,
        namespaces: ctx.namespaces,
      };
      return;
    }

    if (
      type === "ConstantWriteNode" ||
      type === "ConstantOrWriteNode" ||
      type === "ConstantAndWriteNode" ||
      type === "ConstantOperatorWriteNode" ||
      type === "ConstantTargetNode"
    ) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cw = node as any;
      const nameLoc = cw.nameLoc ?? cw.location;
      if (nameLoc && locCoversOffset(nameLoc, offset)) {
        bestHit = {
          kind: "constant",
          rawPath: String(cw.name ?? ""),
          originLoc: nameLoc,
          namespaces: ctx.namespaces,
        };
        return;
      }
      if (cw.value && locCoversOffset(cw.value.location, offset)) {
        walk(cw.value, ctx);
      }
      return;
    }

    if (type === "ConstantPathWriteNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cpw = node as any;
      if (cpw.target && locCoversOffset(cpw.target.location, offset)) {
        walk(cpw.target, ctx);
        return;
      }
      if (cpw.value && locCoversOffset(cpw.value.location, offset)) {
        walk(cpw.value, ctx);
      }
      return;
    }

    if (type === "SuperNode" || type === "ForwardingSuperNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sup = node as any;
      if (sup.arguments_ && locCoversOffset(sup.arguments_.location, offset)) {
        walk(sup.arguments_, ctx);
        return;
      }
      if (sup.block && locCoversOffset(sup.block.location, offset)) {
        walk(sup.block, ctx);
        return;
      }
      const kwLoc = sup.keywordLoc ?? sup.location;
      if (locCoversOffset(kwLoc, offset)) {
        bestHit = {
          kind: "super",
          originLoc: kwLoc,
          namespaces: ctx.namespaces,
          inSingletonClass: ctx.inSingletonClass,
          enclosingDef: ctx.enclosingDef,
        };
      }
      return;
    }

    if (type === "BlockArgumentNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const ba = node as any;
      if (
        ba.expression?.constructor?.name === "SymbolNode" &&
        locCoversOffset(ba.expression.location, offset)
      ) {
        const symVal = readSymbolOrString(ba.expression);
        if (symVal) {
          bestHit = {
            kind: "symbol_to_proc",
            methodName: symVal,
            originLoc: ba.expression.location,
            namespaces: ctx.namespaces,
          };
          return;
        }
      }
      if (ba.expression && locCoversOffset(ba.expression.location, offset)) {
        walk(ba.expression, ctx);
      }
      return;
    }

    if (type === "CallNode") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const call = node as any;
      const args: unknown[] = Array.isArray(call.arguments_?.arguments_)
        ? call.arguments_.arguments_
        : [];

      // Check Rails callback / association symbol arguments first
      if (call.receiver === null && typeof call.name === "string" && args.length > 0) {
        if (RAILS_CALLBACK_DSL_METHODS.has(call.name)) {
          for (const arg of args) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const a = arg as any;
            if (
              a?.constructor?.name === "SymbolNode" &&
              locCoversOffset(a.location, offset)
            ) {
              const symVal = readSymbolOrString(a);
              if (symVal) {
                bestHit = {
                  kind: "callback_symbol",
                  methodName: symVal,
                  originLoc: a.location,
                  namespaces: ctx.namespaces,
                  inSingletonClass: ctx.inSingletonClass,
                };
                return;
              }
            }
          }
        }

        if (ASSOCIATION_METHODS.has(call.name)) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const first = args[0] as any;
          if (
            first?.constructor?.name === "SymbolNode" &&
            locCoversOffset(first.location, offset)
          ) {
            const assocName = readSymbolOrString(first);
            if (assocName) {
              const explicit = readClassNameOption(args.slice(1));
              const targetClassName =
                explicit ??
                camelize(
                  PLURAL_ASSOCIATION_METHODS.has(call.name)
                    ? singularize(assocName)
                    : assocName
                );
              bestHit = {
                kind: "association_symbol",
                targetClassName,
                originLoc: first.location,
                namespaces: ctx.namespaces,
              };
              return;
            }
          }
        }

        // `attr_reader` / `attr_writer` / `attr_accessor` / `scope` symbol definitions
        if (
          call.name === "attr_reader" ||
          call.name === "attr_writer" ||
          call.name === "attr_accessor" ||
          call.name === "scope"
        ) {
          const targets = call.name === "scope" ? args.slice(0, 1) : args;
          for (const arg of targets) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const a = arg as any;
            if (
              a?.constructor?.name === "SymbolNode" &&
              locCoversOffset(a.location, offset)
            ) {
              const symVal = readSymbolOrString(a);
              if (symVal) {
                const defLine = mapper.byteRangeToLspRange(
                  call.location.startOffset,
                  call.location.length
                ).start.line;
                bestHit = {
                  kind: "def_name",
                  methodName: symVal,
                  isSingleton: call.name === "scope",
                  isDslDecl: true,
                  defLine,
                  originLoc: a.location,
                  namespaces: ctx.namespaces,
                };
                return;
              }
            }
          }
        }

        // Literal `render` view / partial jumps (`render :show`, `render "admin/orders/show"`, `render partial: "shared/header"`)
        if (call.name === "render") {
          const hitRender = extractRenderViewHit(call, args, offset);
          if (hitRender) {
            bestHit = hitRender;
            return;
          }
        }
      }

      if (call.receiver && locCoversOffset(call.receiver.location, offset)) {
        walk(call.receiver, ctx);
        return;
      }
      if (call.arguments_ && locCoversOffset(call.arguments_.location, offset)) {
        walk(call.arguments_, ctx);
        return;
      }
      if (call.block && locCoversOffset(call.block.location, offset)) {
        if (
          call.receiver === null &&
          call.name === "class_methods" &&
          call.block.constructor?.name === "BlockNode"
        ) {
          walk(call.block, {
            ...ctx,
            inSingletonClass: true,
          });
        } else {
          walk(call.block, ctx);
        }
        return;
      }

      if (call.messageLoc && locCoversOffset(call.messageLoc, offset)) {
        bestHit = {
          kind: "method_call",
          callNode: call,
          methodName: String(call.name ?? ""),
          originLoc: call.messageLoc,
          namespaces: ctx.namespaces,
          inSingletonClass: ctx.inSingletonClass,
          enclosingDef: ctx.enclosingDef,
          enclosingContainerNode: ctx.enclosingContainerNode,
        };
      }
      return;
    }

    if (
      type === "CallOrWriteNode" ||
      type === "CallAndWriteNode" ||
      type === "CallOperatorWriteNode"
    ) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const call = node as any;
      if (call.receiver && locCoversOffset(call.receiver.location, offset)) {
        walk(call.receiver, ctx);
        return;
      }
      if (call.value && locCoversOffset(call.value.location, offset)) {
        walk(call.value, ctx);
        return;
      }
      if (call.messageLoc && locCoversOffset(call.messageLoc, offset)) {
        bestHit = {
          kind: "method_call",
          callNode: call,
          methodName: String(call.readName ?? ""),
          originLoc: call.messageLoc,
          namespaces: ctx.namespaces,
          inSingletonClass: ctx.inSingletonClass,
          enclosingDef: ctx.enclosingDef,
          enclosingContainerNode: ctx.enclosingContainerNode,
        };
      }
      return;
    }

    for (const child of node.compactChildNodes()) {
      if (child && locCoversOffset(child.location, offset)) {
        walk(child, ctx);
        if (bestHit) return;
      }
    }
  };

  walk(root, {
    namespaces: [],
    inSingletonClass: false,
    inConcern: false,
    enclosingDef: null,
    enclosingContainerNode: root,
  });

  return bestHit;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractRenderViewHit(call: any, args: readonly any[], offset: number): Extract<CursorHit, { kind: "render_view" }> | null {
  const cursorOnRenderKw =
    Boolean(call.messageLoc) && locCoversOffset(call.messageLoc, offset);

  // 1. Keyword options: `render partial: "item"`, `render template: "orders/show"`, `render action: :show`
  for (let i = args.length - 1; i >= 0; i--) {
    const arg = args[i];
    const type = arg?.constructor?.name;
    if (type !== "KeywordHashNode" && type !== "HashNode") continue;
    const elements = arg.elements;
    if (!Array.isArray(elements)) continue;
    for (const el of elements) {
      if (el?.constructor?.name !== "AssocNode") continue;
      const key = readSymbolOrString(el.key);
      if (key !== "partial" && key !== "template" && key !== "action") continue;
      const val = readSymbolOrString(el.value);
      if (!val || !el.value?.location) continue;
      if (locCoversOffset(el.value.location, offset) || cursorOnRenderKw) {
        return {
          kind: "render_view",
          templateName: val,
          isPartial: key === "partial",
          allowPartialFallback: false,
          originLoc: locCoversOffset(el.value.location, offset)
            ? el.value.location
            : call.messageLoc,
        };
      }
    }
  }

  // 2. Positional literal: `render :show`, `render "show"`, `render "admin/orders/show"`, `render "item"`
  const first = args[0];
  const firstVal = readSymbolOrString(first);
  if (firstVal && first?.location) {
    if (locCoversOffset(first.location, offset) || cursorOnRenderKw) {
      return {
        kind: "render_view",
        templateName: firstVal,
        isPartial: false,
        allowPartialFallback: true,
        originLoc: locCoversOffset(first.location, offset)
          ? first.location
          : call.messageLoc,
      };
    }
  }

  return null;
}

function resolveRouteHelperForCall(
  methodName: string,
  projectRoot: string,
  index: ProjectSymbolIndex
): IndexedSymbol[] {
  if (index.routesByHelper.size === 0) return [];
  const match = methodName.match(/^(.+)_(?:path|url)$/);
  if (!match) return [];
  const helperBase = match[1]!;
  const routes = index.getRoutesForHelper(helperBase);
  if (routes.length === 0) return [];

  const results: IndexedSymbol[] = [];
  for (const route of routes) {
    const posixRel = normalizePosixPath(route.relativePath);
    const routeAbs =
      process.platform !== "win32" && isWindowsDrivePath(projectRoot)
        ? `${normalizePosixPath(projectRoot).replace(/\/+$/, "")}/${posixRel}`
        : canonicalizePath(path.resolve(projectRoot, ...posixRel.split("/")));
    const range = {
      start: { line: route.line, character: route.character },
      end: { line: route.line, character: route.character + route.length },
    };

    const controllerClass = route.controller
      ? `${camelize(route.controller)}Controller`
      : "";
    let controllerTarget:
      | { qualifiedName: string; uri: string; line: number }
      | undefined;
    if (controllerClass && route.action) {
      const actionHits = resolveMethodOnHierarchy(
        controllerClass,
        route.action,
        "instance",
        index
      );
      const actionSym = actionHits[0];
      if (actionSym) {
        controllerTarget = {
          qualifiedName: `${controllerClass}#${route.action}`,
          uri: actionSym.uri,
          line: actionSym.range.start.line,
        };
      }
    }

    const verbsStr = route.verbs.join("|");
    const signature = `${methodName} # => ${verbsStr} ${route.pathPattern}`;
    results.push({
      name: methodName,
      qualifiedName: methodName,
      containerName: controllerClass,
      kind: "method",
      visibility: "public",
      signature,
      filePath: routeAbs,
      relativePath: route.relativePath,
      uri: filePathToUri(routeAbs),
      range,
      selectionRange: range,
      routeMeta: {
        helperBase: route.helperBase,
        verbs: route.verbs,
        pathPattern: route.pathPattern,
        controller: route.controller,
        action: route.action,
        ...(controllerTarget ? { controllerTarget } : {}),
      },
    });
  }

  return results;
}

function resolveSchemaColumnForClass(
  classQName: string,
  methodName: string,
  projectRoot: string,
  index: ProjectSymbolIndex
): IndexedSymbol[] {
  if (index.schemaTablesByName.size === 0 || !classQName) return [];

  const cleanColName = methodName.replace(/[=?]$/, "");
  if (!cleanColName) return [];

  const candidateTables: string[] = [];
  const visitedClasses = new Set<string>();
  let currentClass: string | null = classQName;
  let depth = 0;

  while (currentClass && depth < MAX_HIERARCHY_DEPTH && !visitedClasses.has(currentClass)) {
    depth++;
    visitedClasses.add(currentClass);

    const metas = index.classesByQualifiedName.get(currentClass) ?? [];
    for (const meta of metas) {
      if (meta.tableName && !candidateTables.includes(meta.tableName)) {
        candidateTables.push(meta.tableName);
      }
    }
    for (const candidate of modelTableNameCandidates(currentClass)) {
      if (!candidateTables.includes(candidate)) {
        candidateTables.push(candidate);
      }
    }

    // Walk up superclass (supports STI subclasses like `AdminUser < User`)
    let nextSuper: string | null = null;
    const parentSegs = currentClass.split("::").slice(0, -1);
    for (const meta of metas) {
      if (!meta.superclass) continue;
      if (
        meta.superclass === "ApplicationRecord" ||
        meta.superclass === "ActiveRecord::Base"
      ) {
        continue;
      }
      const resolvedSuper = resolveClassQualifiedName(
        meta.superclass,
        parentSegs,
        index
      );
      if (resolvedSuper) {
        nextSuper = resolvedSuper;
        break;
      }
    }
    currentClass = nextSuper;
  }

  for (const tableName of candidateTables) {
    const table = index.getSchemaTable(tableName);
    if (!table) continue;
    const col = table.columns.find((c) => c.name === cleanColName);
    if (!col) continue;

    const schemaAbs = canonicalizePath(path.join(projectRoot, "db", "schema.rb"));
    const range = {
      start: { line: col.line, character: col.character },
      end: { line: col.line, character: col.character + col.length },
    };

    const metaParts: string[] = [];
    if (col.nullable === false) metaParts.push("null: false");
    if (col.defaultValue !== undefined) {
      metaParts.push(`default: ${col.defaultValue}`);
    }
    const constraintSuffix =
      metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";
    const signature = `${classQName}#${col.name} # => ${col.columnType}${constraintSuffix}`;

    return [
      {
        name: col.name,
        qualifiedName: `${classQName}#${col.name}`,
        containerName: classQName,
        kind: "attr",
        visibility: "public",
        signature,
        filePath: schemaAbs,
        relativePath: "db/schema.rb",
        uri: filePathToUri(schemaAbs),
        range,
        selectionRange: range,
        schemaColumnMeta: {
          tableName: table.tableName,
          columnType: col.columnType,
          ...(col.nullable !== undefined ? { nullable: col.nullable } : {}),
          ...(col.defaultValue !== undefined
            ? { defaultValue: col.defaultValue }
            : {}),
        },
      },
    ];
  }

  return [];
}

function resolveConstantSymbols(
  rawPath: string,
  enclosingNamespaces: readonly string[],
  index: ProjectSymbolIndex,
  options: { allowUnqualifiedFallback?: boolean } = {}
): IndexedSymbol[] {
  const { rootAnchored, segments } = splitSegments(rawPath);
  if (segments.length === 0) return [];
  const relPath = segments.join("::");

  const candidates: string[] = [];
  if (rootAnchored) {
    candidates.push(relPath);
  } else {
    for (let depth = enclosingNamespaces.length; depth >= 0; depth--) {
      const prefix = enclosingNamespaces.slice(0, depth).join("::");
      candidates.push(prefix ? `${prefix}::${relPath}` : relPath);
    }
  }

  for (const qn of candidates) {
    const exact = index.byQualifiedName
      .get(qn)
      ?.filter((s) => CONSTANT_KINDS.has(s.kind));
    if (exact && exact.length > 0) {
      return dedupeSymbols(exact);
    }
  }

  // Last-resort short-name fallback ONLY when explicitly allowed (never for hierarchy edges)
  if (
    options.allowUnqualifiedFallback === true &&
    !rootAnchored &&
    segments.length === 1
  ) {
    const byShort = index.byName
      .get(segments[0]!)
      ?.filter((s) => CONSTANT_KINDS.has(s.kind));
    if (byShort && byShort.length > 0) {
      return dedupeSymbols(byShort);
    }
  }

  return [];
}

function resolveClassQualifiedName(
  rawPath: string,
  enclosingNamespaces: readonly string[],
  index: ProjectSymbolIndex
): string | null {
  const resolved = resolveConstantSymbols(rawPath, enclosingNamespaces, index, {
    allowUnqualifiedFallback: false,
  });
  const classOrMod = resolved.find(
    (s) => s.kind === "class" || s.kind === "module"
  );
  return classOrMod ? classOrMod.qualifiedName : null;
}

function lookupDirectMembers(
  classQName: string,
  methodName: string,
  mode: "instance" | "singleton" | "any",
  index: ProjectSymbolIndex
): IndexedSymbol[] {
  const results: IndexedSymbol[] = [];
  if (mode === "instance" || mode === "any") {
    const inst = index.byQualifiedName.get(`${classQName}#${methodName}`);
    if (inst) {
      for (const s of inst) {
        if (INSTANCE_CALLABLE_KINDS.has(s.kind)) results.push(s);
      }
    }
  }
  if (mode === "singleton" || mode === "any") {
    const sing = index.byQualifiedName.get(`${classQName}.${methodName}`);
    if (sing) {
      for (const s of sing) {
        if (SINGLETON_CALLABLE_KINDS.has(s.kind)) results.push(s);
      }
    }
  }
  return dedupeSymbols(results);
}

function resolveMethodOnHierarchy(
  startClassQName: string,
  methodName: string,
  mode: "instance" | "singleton" | "any",
  index: ProjectSymbolIndex,
  options: { skipSelf?: boolean } = {}
): IndexedSymbol[] {
  const visited = new Set<string>();

  const search = (
    classQName: string,
    depth: number,
    skipDirect: boolean
  ): IndexedSymbol[] => {
    if (depth > MAX_HIERARCHY_DEPTH) return [];
    const visitKey = `${classQName}::${mode}`;
    if (visited.has(visitKey)) return [];
    visited.add(visitKey);

    const metas = index.classesByQualifiedName.get(classQName) ?? [];
    const namespaceSegments = classQName.split("::");
    const parentSegments = namespaceSegments.slice(0, -1);

    // 1. Prepends (for instance methods) precede self in Ruby MRO
    if (mode === "instance" || mode === "any") {
      for (const meta of metas) {
        for (const prep of [...meta.prepends].reverse()) {
          const resolvedPrep = resolveClassQualifiedName(
            prep,
            namespaceSegments,
            index
          );
          if (resolvedPrep) {
            const hit = resolveMethodInMixin(
              resolvedPrep,
              methodName,
              mode,
              index,
              visited,
              depth + 1
            );
            if (hit.length > 0) return hit;
          }
        }
      }
    }

    // 2. Direct definitions on this class/module
    if (!skipDirect) {
      const direct = lookupDirectMembers(classQName, methodName, mode, index);
      if (direct.length > 0) return direct;
    }

    // 3. Mixins: `include` (instance) or `extend` (singleton), plus `ActiveSupport::Concern`
    //    `class_methods` / `included` scopes mixed in via `include` / `prepend`
    for (const meta of metas) {
      const mixinNames =
        mode === "singleton"
          ? [...meta.extends].reverse()
          : [...meta.includes].reverse();
      for (const mixinName of mixinNames) {
        const resolvedMixin = resolveClassQualifiedName(
          mixinName,
          namespaceSegments,
          index
        );
        if (resolvedMixin) {
          // `extend Foo` exposes `Foo`'s instance methods as singleton methods on the class
          const mixinMode = mode === "singleton" ? "instance" : mode;
          const hit = resolveMethodInMixin(
            resolvedMixin,
            methodName,
            mixinMode,
            index,
            visited,
            depth + 1
          );
          if (hit.length > 0) return hit;
        }
      }

      if (mode === "singleton" || mode === "any") {
        const concernMixins = [
          ...[...meta.prepends].reverse(),
          ...[...meta.includes].reverse(),
        ];
        for (const mixinName of concernMixins) {
          const resolvedMixin = resolveClassQualifiedName(
            mixinName,
            namespaceSegments,
            index
          );
          if (resolvedMixin) {
            const hit = resolveConcernClassMethod(
              resolvedMixin,
              methodName,
              index,
              visited,
              depth + 1
            );
            if (hit.length > 0) return hit;
          }
        }
      }
    }

    // 4. Superclass chain
    for (const meta of metas) {
      if (!meta.superclass) continue;
      const resolvedSuper = resolveClassQualifiedName(
        meta.superclass,
        parentSegments,
        index
      );
      if (resolvedSuper) {
        const hit = search(resolvedSuper, depth + 1, false);
        if (hit.length > 0) return hit;
      }
    }

    return [];
  };

  return search(startClassQName, 0, options.skipSelf === true);
}

function resolveMethodInMixin(
  mixinQName: string,
  methodName: string,
  mode: "instance" | "singleton" | "any",
  index: ProjectSymbolIndex,
  visited: Set<string>,
  depth: number
): IndexedSymbol[] {
  if (depth > MAX_HIERARCHY_DEPTH) return [];
  const visitKey = `${mixinQName}::${mode}`;
  if (visited.has(visitKey)) return [];
  visited.add(visitKey);

  const metas = index.classesByQualifiedName.get(mixinQName) ?? [];
  const nsSegments = mixinQName.split("::");

  for (const meta of metas) {
    for (const prep of [...meta.prepends].reverse()) {
      const resolved = resolveClassQualifiedName(prep, nsSegments, index);
      if (resolved) {
        const hit = resolveMethodInMixin(
          resolved,
          methodName,
          mode,
          index,
          visited,
          depth + 1
        );
        if (hit.length > 0) return hit;
      }
    }
  }

  const direct = lookupDirectMembers(mixinQName, methodName, mode, index);
  if (direct.length > 0) return direct;

  for (const meta of metas) {
    for (const nested of [...meta.includes].reverse()) {
      const resolved = resolveClassQualifiedName(nested, nsSegments, index);
      if (resolved) {
        const hit = resolveMethodInMixin(
          resolved,
          methodName,
          mode,
          index,
          visited,
          depth + 1
        );
        if (hit.length > 0) return hit;
      }
    }
  }
  return [];
}

/**
 * Resolves singleton/class methods and scopes exposed via `ActiveSupport::Concern`
 * (`class_methods do ... end`, `module ClassMethods`, and `included do scope ... end`)
 * across transitive concern `include` / `prepend` chains (cycle-guarded).
 */
function resolveConcernClassMethod(
  mixinQName: string,
  methodName: string,
  index: ProjectSymbolIndex,
  visited: Set<string>,
  depth: number
): IndexedSymbol[] {
  if (depth > MAX_HIERARCHY_DEPTH) return [];
  const visitKey = `${mixinQName}::concern_singleton`;
  if (visited.has(visitKey)) return [];
  visited.add(visitKey);

  const direct = lookupDirectMembers(mixinQName, methodName, "singleton", index);
  if (direct.length > 0) return direct;

  // Fallback for `module ClassMethods` when `extend ActiveSupport::Concern` appeared after it
  const classMethodsHit = lookupDirectMembers(
    `${mixinQName}::ClassMethods`,
    methodName,
    "instance",
    index
  );
  if (classMethodsHit.length > 0) return classMethodsHit;

  const metas = index.classesByQualifiedName.get(mixinQName) ?? [];
  const nsSegments = mixinQName.split("::");
  for (const meta of metas) {
    const nestedMixins = [
      ...[...meta.prepends].reverse(),
      ...[...meta.includes].reverse(),
    ];
    for (const nested of nestedMixins) {
      const resolved = resolveClassQualifiedName(nested, nsSegments, index);
      if (resolved) {
        const hit = resolveConcernClassMethod(
          resolved,
          methodName,
          index,
          visited,
          depth + 1
        );
        if (hit.length > 0) return hit;
      }
    }
  }
  return [];
}

/**
 * Extracts a class name from simple constructor/finder calls such as
 * `User.new(...)`, `User.find(...)`, `Orders::SyncService.create(...)`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function inferClassFromExpression(expr: any, mapper: SourceMapper): string | null {
  if (!expr) return null;
  if (expr.constructor?.name !== "CallNode") return null;
  if (!INSTANCE_CONSTRUCTOR_METHODS.has(expr.name)) return null;
  const recv = expr.receiver;
  if (!recv) return null;
  const recvType = recv.constructor?.name;
  if (recvType === "ConstantReadNode" || recvType === "ConstantPathNode") {
    const raw = readConstantPath(recv, mapper);
    return raw.length > 0 ? raw : null;
  }
  return null;
}

/**
 * Lightweight intra-method (and intra-class for ivars) assignment inference
 * for receiver variables (`user = User.find(...)`, `@order = Order.new`).
 */
function inferVariableClassName(
  varName: string,
  isIvar: boolean,
  beforeOffset: number,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  enclosingDef: any | null,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  enclosingContainerNode: any,
  mapper: SourceMapper
): string | null {
  const targetWriteType = isIvar
    ? "InstanceVariableWriteNode"
    : "LocalVariableWriteNode";

  const findInScope = (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    scopeNode: any,
    maxOffset: number,
    descendDefs: boolean
  ): string | null => {
    if (!scopeNode) return null;
    let bestOffset = -1;
    let bestClass: string | null = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stack: any[] = [scopeNode];

    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur) continue;
      const type = cur.constructor?.name;

      if (
        cur !== scopeNode &&
        (type === "ClassNode" ||
          type === "ModuleNode" ||
          type === "SingletonClassNode" ||
          (!descendDefs && type === "DefNode"))
      ) {
        continue;
      }

      if (
        type === targetWriteType &&
        cur.name === varName &&
        cur.location.startOffset < maxOffset &&
        cur.location.startOffset > bestOffset
      ) {
        const inferred = inferClassFromExpression(cur.value, mapper);
        if (inferred) {
          bestOffset = cur.location.startOffset;
          bestClass = inferred;
        }
      }

      if (typeof cur.compactChildNodes === "function") {
        const children = cur.compactChildNodes();
        for (let i = children.length - 1; i >= 0; i--) {
          if (children[i]) stack.push(children[i]);
        }
      }
    }

    return bestClass;
  };

  if (enclosingDef) {
    const inDef = findInScope(enclosingDef.body, beforeOffset, false);
    if (inDef) return inDef;
  }

  // For instance variables (`@order`), also scan other methods in the enclosing class
  // (e.g. `before_action :load_order` setting `@order = Order.find(...)`)
  if (isIvar && enclosingContainerNode) {
    return findInScope(enclosingContainerNode, Number.MAX_SAFE_INTEGER, true);
  }

  return null;
}

function rankFallbackMatches(
  methodName: string,
  expectedMode: "instance" | "singleton" | "any",
  canonicalFilePath: string,
  currentRelativePath: string,
  enclosingNamespace: string,
  index: ProjectSymbolIndex
): IndexedSymbol[] {
  const candidates = (index.byName.get(methodName) ?? []).filter((s) =>
    ALL_CALLABLE_KINDS.has(s.kind)
  );
  if (candidates.length === 0) return [];

  const deduped = dedupeSymbols(candidates);
  const currentFileKey = normalizePathKey(canonicalFilePath);
  const currentDir = path.posix.dirname(currentRelativePath);

  const kindMatches = (sym: IndexedSymbol): boolean => {
    if (expectedMode === "any") return true;
    if (expectedMode === "singleton") {
      return SINGLETON_CALLABLE_KINDS.has(sym.kind);
    }
    return INSTANCE_CALLABLE_KINDS.has(sym.kind);
  };

  const sharesNamespaceOrDir = (sym: IndexedSymbol): boolean => {
    if (path.posix.dirname(sym.relativePath) === currentDir) return true;
    if (enclosingNamespace && sym.containerName) {
      const topNs = enclosingNamespace.split("::")[0]!;
      if (
        sym.containerName === topNs ||
        sym.containerName.startsWith(`${topNs}::`)
      ) {
        return true;
      }
    }
    return false;
  };

  deduped.sort((a, b) => {
    const aSameFile = normalizePathKey(a.filePath) === currentFileKey ? 0 : 1;
    const bSameFile = normalizePathKey(b.filePath) === currentFileKey ? 0 : 1;
    if (aSameFile !== bSameFile) return aSameFile - bSameFile;

    const aSameArea = sharesNamespaceOrDir(a) ? 0 : 1;
    const bSameArea = sharesNamespaceOrDir(b) ? 0 : 1;
    if (aSameArea !== bSameArea) return aSameArea - bSameArea;

    const aKind = kindMatches(a) ? 0 : 1;
    const bKind = kindMatches(b) ? 0 : 1;
    if (aKind !== bKind) return aKind - bKind;

    if (a.relativePath.length !== b.relativePath.length) {
      return a.relativePath.length - b.relativePath.length;
    }
    const pathCmp = a.relativePath.localeCompare(b.relativePath);
    if (pathCmp !== 0) return pathCmp;

    if (a.range.start.line !== b.range.start.line) {
      return a.range.start.line - b.range.start.line;
    }
    return a.range.start.character - b.range.start.character;
  });

  return deduped.slice(0, MAX_FALLBACK_RESULTS);
}

export interface ResolveSymbolOptions {
  /**
   * When `true` (default), controller actions (`def show`) and literal `render`
   * calls resolve to matching `app/views/**` templates for Go-to-Definition and
   * Hover. Set to `false` for Find All References / Rename so controller actions
   * resolve to their Ruby method symbol instead of synthetic view targets.
   */
  includeViewTargets?: boolean;
  /**
   * When `true` (default), `delegate :foo, to: :bar` symbols jump through
   * statically to the target method or `db/schema.rb` column (cycle-guarded,
   * max depth 4). Set to `false` for Find All References / Rename.
   */
  followDelegates?: boolean;
}

export interface ModelSchemaCardData {
  table: IndexedSchemaTable;
  schemaUri: string;
  schemaRelativePath: string;
}

/**
 * Checks whether a single `class` symbol is a concrete ActiveRecord model and
 * resolves its matching `db/schema.rb` table (explicit `table_name` first, then
 * pluralized snake_case candidates). Skips `self.abstract_class = true` classes.
 */
export function resolveModelSchemaCard(
  classSym: IndexedSymbol,
  projectRoot: string,
  index: ProjectSymbolIndex,
  lazyFlags?: { tableName?: string; abstractClass?: boolean }
): ModelSchemaCardData | null {
  if (classSym.kind !== "class" || index.schemaTablesByName.size === 0) {
    return null;
  }

  const metas = index.classesByQualifiedName.get(classSym.qualifiedName) ?? [];
  if (lazyFlags?.abstractClass === true || metas.some((m) => m.abstractClass === true)) {
    return null;
  }

  // Determine whether class inherits from ApplicationRecord / ActiveRecord::Base
  let inheritsAR = false;
  const visited = new Set<string>();
  let currentClass: string | null = classSym.qualifiedName;
  let depth = 0;

  while (
    currentClass &&
    depth < MAX_HIERARCHY_DEPTH &&
    !visited.has(currentClass)
  ) {
    depth++;
    visited.add(currentClass);
    const curMetas = index.classesByQualifiedName.get(currentClass) ?? [];
    const parentSegs = currentClass.split("::").slice(0, -1);

    let nextSuper: string | null = null;
    for (const meta of curMetas) {
      if (!meta.superclass) continue;
      const cleanSuper = meta.superclass.replace(/^::/, "");
      if (
        cleanSuper === "ApplicationRecord" ||
        cleanSuper === "ActiveRecord::Base"
      ) {
        inheritsAR = true;
        nextSuper = null;
        break;
      }
      const resolvedSuper = resolveClassQualifiedName(
        meta.superclass,
        parentSegs,
        index
      );
      if (resolvedSuper) {
        nextSuper = resolvedSuper;
        break;
      }
    }
    if (inheritsAR) break;
    currentClass = nextSuper;
  }

  const inModelsDir = normalizePosixPath(classSym.relativePath).startsWith(
    "app/models/"
  );
  if (!inheritsAR && !inModelsDir) {
    return null;
  }

  const candidateTables: string[] = [];
  for (const meta of metas) {
    if (meta.tableName && !candidateTables.includes(meta.tableName)) {
      candidateTables.push(meta.tableName);
    }
  }
  if (lazyFlags?.tableName && !candidateTables.includes(lazyFlags.tableName)) {
    candidateTables.push(lazyFlags.tableName);
  }
  for (const candidate of modelTableNameCandidates(classSym.qualifiedName)) {
    if (!candidateTables.includes(candidate)) {
      candidateTables.push(candidate);
    }
  }

  for (const tableName of candidateTables) {
    const table = index.getSchemaTable(tableName);
    if (!table) continue;
    const schemaAbs =
      process.platform !== "win32" && isWindowsDrivePath(projectRoot)
        ? `${normalizePosixPath(projectRoot).replace(/\/+$/, "")}/db/schema.rb`
        : canonicalizePath(path.join(projectRoot, "db", "schema.rb"));
    return {
      table,
      schemaUri: filePathToUri(schemaAbs),
      schemaRelativePath: "db/schema.rb",
    };
  }

  return null;
}

/**
 * Statically follows a `delegate :foo, to: :bar` symbol to its underlying
 * singleton method (`to: :class`), associated model's instance method, or
 * associated model's `db/schema.rb` column (cycle-guarded, max depth 4).
 * Returns the target symbol(s) with transient `delegateFrom` breadcrumb metadata,
 * or `null` when unresolved.
 */
export function resolveDelegateTarget(
  originSym: IndexedSymbol,
  projectRoot: string,
  index: ProjectSymbolIndex,
  overrideDelegateTo?: { receiver: string; targetMethod: string },
  maxDepth: number = MAX_DELEGATE_DEPTH
): IndexedSymbol[] | null {
  const originBreadcrumb = {
    qualifiedName: originSym.qualifiedName,
    relativePath: originSym.relativePath,
    uri: originSym.uri,
    line: originSym.range.start.line,
  };

  const visited = new Set<string>([originSym.qualifiedName]);
  const state = { hitCycle: false };

  const follow = (
    sym: IndexedSymbol,
    dt: { receiver: string; targetMethod: string },
    depth: number
  ): IndexedSymbol[] | null => {
    if (depth >= maxDepth) {
      state.hitCycle = true;
      return null;
    }
    if (!sym.containerName) return null;

    const cleanReceiver = dt.receiver.replace(/^@+/, "");
    const targetMethod = dt.targetMethod;
    if (!cleanReceiver || !targetMethod) return null;

    let candidates: IndexedSymbol[] = [];

    if (cleanReceiver === "class") {
      candidates = resolveMethodOnHierarchy(
        sym.containerName,
        targetMethod,
        "singleton",
        index
      );
    } else {
      // Match `belongs_to` / `has_one` association on the owning class (and its MRO/concerns)
      const assocMatches = resolveMethodOnHierarchy(
        sym.containerName,
        cleanReceiver,
        "instance",
        index
      );
      const assoc = assocMatches.find(
        (m) =>
          m.kind === "association" &&
          Boolean(m.targetClassName) &&
          (m.signature.startsWith("belongs_to ") ||
            m.signature.startsWith("has_one "))
      );
      const rawTargetClass = assoc?.targetClassName;
      if (!rawTargetClass) {
        return null;
      }

      const nsSegments = sym.containerName.split("::");
      const targetClassQName = resolveClassQualifiedName(
        rawTargetClass,
        nsSegments,
        index
      );
      if (!targetClassQName) {
        return null;
      }

      candidates = resolveMethodOnHierarchy(
        targetClassQName,
        targetMethod,
        "instance",
        index
      );
      if (candidates.length === 0) {
        candidates = resolveSchemaColumnForClass(
          targetClassQName,
          targetMethod,
          projectRoot,
          index
        );
      }
    }

    if (candidates.length === 0) return null;

    const out: IndexedSymbol[] = [];
    for (const cand of candidates) {
      if (visited.has(cand.qualifiedName)) {
        // Cycle detected (e.g. A -> B -> A): block infinite recursion
        state.hitCycle = true;
        continue;
      }
      if (cand.delegateTo) {
        visited.add(cand.qualifiedName);
        const beforeCycle = state.hitCycle;
        state.hitCycle = false;
        const chained = follow(cand, cand.delegateTo, depth + 1);
        const innerHitCycle = state.hitCycle;
        state.hitCycle = beforeCycle || innerHitCycle;
        if (chained && chained.length > 0) {
          out.push(...chained);
          continue;
        }
        if (innerHitCycle) {
          // Do not land partway inside a delegate cycle; fall back to origin line
          continue;
        }
      }
      out.push({
        ...cand,
        delegateFrom: originBreadcrumb,
      });
    }

    return out.length > 0 ? dedupeSymbols(out) : null;
  };

  const initialDt = overrideDelegateTo ?? originSym.delegateTo;
  if (!initialDt) return null;
  return follow(originSym, initialDt, 0);
}

/**
 * Resolves the symbol under `position` in `parsed` using `projectIndex`,
 * strictly scoped to the document's `projectRoot`.
 */
export function resolveSymbolAtPosition(
  parsed: ParsedRubyDocument,
  filePath: string,
  projectRoot: string,
  position: Position,
  projectIndex: ProjectSymbolIndex,
  options: ResolveSymbolOptions = {}
): ResolutionResult | null {
  const includeViewTargets = options.includeViewTargets ?? true;
  const followDelegates = options.followDelegates ?? true;
  const offset = parsed.mapper.positionToByteOffsetStrict(position);
  if (offset === null) return null;
  const hit = findCursorHit(parsed.result.value, parsed.mapper, offset);
  if (!hit) return null;

  const finalize = (matches: IndexedSymbol[]): ResolutionResult | null => {
    if (matches.length === 0) return null;
    if (!followDelegates) {
      return { originRange, matches };
    }
    const resolved: IndexedSymbol[] = [];
    for (const sym of matches) {
      if (sym.delegateTo) {
        const delegated = resolveDelegateTarget(sym, projectRoot, projectIndex);
        if (delegated && delegated.length > 0) {
          resolved.push(...delegated);
          continue;
        }
      }
      resolved.push(sym);
    }
    const deduped = dedupeSymbols(resolved);
    return deduped.length > 0 ? { originRange, matches: deduped } : null;
  };

  const originRange = parsed.mapper.byteRangeToLspRange(
    hit.originLoc.startOffset,
    hit.originLoc.length
  );
  const canonicalFile = canonicalizePath(filePath);
  const currentRelativePath =
    normalizePosixPath(computeRelativePath(projectRoot, canonicalFile)) ||
    canonicalFile;

  // 1. Constants / Classes / Modules
  if (hit.kind === "constant") {
    const matches = resolveConstantSymbols(
      hit.rawPath,
      hit.namespaces,
      projectIndex,
      { allowUnqualifiedFallback: true }
    );
    return matches.length > 0 ? { originRange, matches } : null;
  }

  // 2a. Rails association symbol (`belongs_to :company` -> `class Company`)
  if (hit.kind === "association_symbol") {
    const matches = resolveConstantSymbols(
      hit.targetClassName,
      hit.namespaces,
      projectIndex,
      { allowUnqualifiedFallback: true }
    );
    return matches.length > 0 ? { originRange, matches } : null;
  }

  // 2c. Symbol-to-proc block argument (`users.each(&:activate)`)
  if (hit.kind === "symbol_to_proc") {
    const enclosingClass = hit.namespaces.join("::");
    const fallback = rankFallbackMatches(
      hit.methodName,
      "instance",
      canonicalFile,
      currentRelativePath,
      enclosingClass,
      projectIndex
    );
    return finalize(fallback);
  }

  // 2b. Rails callback symbol (`before_action :load_order` -> `def load_order`)
  if (hit.kind === "callback_symbol") {
    const enclosingClass = hit.namespaces.join("::");
    if (enclosingClass) {
      const hierarchyHits = resolveMethodOnHierarchy(
        enclosingClass,
        hit.methodName,
        "instance",
        projectIndex
      );
      if (hierarchyHits.length > 0) {
        return finalize(hierarchyHits);
      }
    }
    const fallback = rankFallbackMatches(
      hit.methodName,
      "instance",
      canonicalFile,
      currentRelativePath,
      enclosingClass,
      projectIndex
    );
    return finalize(fallback);
  }

  // 2d. Rails `render` view / partial literal jump
  if (hit.kind === "render_view") {
    if (!includeViewTargets) return null;
    const viewMatches = resolveRenderCallViews(
      projectRoot,
      currentRelativePath,
      hit.templateName,
      hit.isPartial,
      hit.allowPartialFallback
    );
    return viewMatches.length > 0 ? { originRange, matches: viewMatches } : null;
  }

  // 3. Cursor on a `def` name itself (controller action -> view jump, or Hover on definitions)
  if (hit.kind === "def_name") {
    if (includeViewTargets && !hit.isSingleton && !hit.isDslDecl) {
      const viewMatches = resolveControllerActionViews(
        projectRoot,
        currentRelativePath,
        hit.methodName
      );
      if (viewMatches.length > 0) {
        return { originRange, matches: viewMatches };
      }
    }
    const fileSymbols =
      projectIndex.byFile.get(normalizePathKey(canonicalFile)) ?? [];
    const exact = fileSymbols.filter(
      (s) =>
        s.name === hit.methodName &&
        s.range.start.line === hit.defLine &&
        (s.kind === "method" ||
          s.kind === "singleton_method" ||
          s.kind === "attr" ||
          s.kind === "scope")
    );
    if (exact.length > 0) {
      return finalize(exact);
    }
    const enclosingClass = hit.namespaces.join("::");
    if (enclosingClass) {
      const mode = hit.isSingleton ? "singleton" : "instance";
      const direct = lookupDirectMembers(
        enclosingClass,
        hit.methodName,
        mode,
        projectIndex
      );
      if (direct.length > 0) return finalize(direct);
    }
    return null;
  }

  // 4. `super` -> resolve enclosing method on mixins / superclass chain
  if (hit.kind === "super") {
    const methodName =
      typeof hit.enclosingDef?.name === "string" ? hit.enclosingDef.name : "";
    const enclosingClass = hit.namespaces.join("::");
    if (!methodName || !enclosingClass) return null;
    const isSingleton =
      Boolean(hit.enclosingDef?.receiver) || hit.inSingletonClass;
    const mode = isSingleton ? "singleton" : "instance";
    const matches = resolveMethodOnHierarchy(
      enclosingClass,
      methodName,
      mode,
      projectIndex,
      { skipSelf: true }
    );
    return finalize(matches);
  }

  // 5. Method calls (`CallNode`)
  const { callNode, methodName, namespaces, inSingletonClass, enclosingDef, enclosingContainerNode } =
    hit;
  const enclosingClass = namespaces.join("::");
  const receiver = callNode.receiver;

  // 5a. Explicit Constant Receiver (`OrderSyncService.call`, `User.active`)
  if (
    receiver &&
    (receiver.constructor?.name === "ConstantReadNode" ||
      receiver.constructor?.name === "ConstantPathNode")
  ) {
    const recvRaw = readConstantPath(receiver, parsed.mapper);
    const targetQName = resolveClassQualifiedName(
      recvRaw,
      namespaces,
      projectIndex
    );
    if (targetQName) {
      // `Foo.new` -> jump to `Foo#initialize` if defined, else `class Foo`
      if (methodName === "new") {
        const initMatches = resolveMethodOnHierarchy(
          targetQName,
          "initialize",
          "instance",
          projectIndex
        );
        if (initMatches.length > 0) {
          return finalize(initMatches);
        }
        const clsMatches = resolveConstantSymbols(
          recvRaw,
          namespaces,
          projectIndex
        );
        if (clsMatches.length > 0) {
          return finalize(clsMatches);
        }
      }

      const singletonMatches = resolveMethodOnHierarchy(
        targetQName,
        methodName,
        "singleton",
        projectIndex
      );
      if (singletonMatches.length > 0) {
        return finalize(singletonMatches);
      }
    }

    const fallback = rankFallbackMatches(
      methodName,
      "singleton",
      canonicalFile,
      currentRelativePath,
      enclosingClass,
      projectIndex
    );
    return finalize(fallback);
  }

  // 5b. Explicit `self` receiver or receiverless call (`validate_totals`, `self.process`)
  if (!receiver || receiver.constructor?.name === "SelfNode") {
    const isSingletonContext =
      inSingletonClass || Boolean(enclosingDef?.receiver);
    const primaryMode: "instance" | "singleton" = isSingletonContext
      ? "singleton"
      : "instance";

    if (enclosingClass) {
      const hierarchyHits = resolveMethodOnHierarchy(
        enclosingClass,
        methodName,
        primaryMode,
        projectIndex
      );
      if (hierarchyHits.length > 0) {
        return finalize(hierarchyHits);
      }

      if (primaryMode === "instance") {
        const schemaHits = resolveSchemaColumnForClass(
          enclosingClass,
          methodName,
          projectRoot,
          projectIndex
        );
        if (schemaHits.length > 0) {
          return finalize(schemaHits);
        }
      }
    }

    // Rails route helpers (`users_path`, `edit_admin_order_url`, `root_path`)
    const routeHits = resolveRouteHelperForCall(
      methodName,
      projectRoot,
      projectIndex
    );
    if (routeHits.length > 0) {
      return { originRange, matches: routeHits };
    }

    // Check top-level methods if no class hit
    const fallback = rankFallbackMatches(
      methodName,
      primaryMode,
      canonicalFile,
      currentRelativePath,
      enclosingClass,
      projectIndex
    );
    return finalize(fallback);
  }

  // 5c. Lightweight local/ivar/constructor receiver inference
  let inferredClassRaw: string | null = null;
  const recvType = receiver.constructor?.name;
  if (recvType === "LocalVariableReadNode" && typeof receiver.name === "string") {
    inferredClassRaw = inferVariableClassName(
      receiver.name,
      false,
      callNode.location.startOffset,
      enclosingDef,
      enclosingContainerNode,
      parsed.mapper
    );
  } else if (
    recvType === "InstanceVariableReadNode" &&
    typeof receiver.name === "string"
  ) {
    inferredClassRaw = inferVariableClassName(
      receiver.name,
      true,
      callNode.location.startOffset,
      enclosingDef,
      enclosingContainerNode,
      parsed.mapper
    );
  } else if (recvType === "CallNode") {
    inferredClassRaw = inferClassFromExpression(receiver, parsed.mapper);
    // Also check if receiver is an association call on the enclosing class (`company.name`)
    if (!inferredClassRaw && receiver.receiver === null && enclosingClass) {
      const assocHits = resolveMethodOnHierarchy(
        enclosingClass,
        String(receiver.name ?? ""),
        "instance",
        projectIndex
      );
      const assocWithTarget = assocHits.find((s) => s.targetClassName);
      if (assocWithTarget?.targetClassName) {
        inferredClassRaw = assocWithTarget.targetClassName;
      }
    }
  }

  if (inferredClassRaw) {
    const targetQName = resolveClassQualifiedName(
      inferredClassRaw,
      namespaces,
      projectIndex
    );
    if (targetQName) {
      const inferredHits = resolveMethodOnHierarchy(
        targetQName,
        methodName,
        "instance",
        projectIndex
      );
      if (inferredHits.length > 0) {
        return finalize(inferredHits);
      }

      const schemaHits = resolveSchemaColumnForClass(
        targetQName,
        methodName,
        projectRoot,
        projectIndex
      );
      if (schemaHits.length > 0) {
        return finalize(schemaHits);
      }
    }
  }

  // Rails route helpers called on an explicit receiver (e.g. `main_app.orders_path`, `url_helpers.root_url`)
  const explicitRouteHits = resolveRouteHelperForCall(
    methodName,
    projectRoot,
    projectIndex
  );
  if (explicitRouteHits.length > 0) {
    return { originRange, matches: explicitRouteHits };
  }

  // 5d. Workspace fallback (ambiguous receiver, capped at 20)
  const fallback = rankFallbackMatches(
    methodName,
    "instance",
    canonicalFile,
    currentRelativePath,
    enclosingClass,
    projectIndex
  );
  return finalize(fallback);
}
