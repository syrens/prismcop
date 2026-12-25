import { readFile } from "node:fs/promises";
import type { Node } from "@ruby/prism";
import type { Location, Position, Range } from "vscode-languageserver/node";
import {
  canonicalizePath,
  computeRelativePath,
  isPathInside,
  normalizePathKey,
  normalizePosixPath,
} from "../config.js";
import { parseRuby, type ParsedRubyDocument, type SourceMapper } from "../parser.js";
import { resolveSymbolAtPosition } from "./resolver.js";
import type { ProjectSymbolIndex } from "./symbolIndex.js";
import { filePathToUri, type IndexedSymbol } from "./types.js";

const MAX_REFERENCE_RESULTS = 200;

const HARD_SCOPE_BOUNDARY_NODES = new Set([
  "DefNode",
  "ClassNode",
  "ModuleNode",
  "SingletonClassNode",
]);

const LOCAL_VAR_NODES = new Set([
  "LocalVariableReadNode",
  "LocalVariableWriteNode",
  "LocalVariableTargetNode",
  "LocalVariableOperatorWriteNode",
  "LocalVariableOrWriteNode",
  "LocalVariableAndWriteNode",
]);

const LOCAL_WRITE_NODES = new Set([
  "LocalVariableWriteNode",
  "LocalVariableTargetNode",
  "LocalVariableOperatorWriteNode",
  "LocalVariableOrWriteNode",
  "LocalVariableAndWriteNode",
]);

const KEYWORD_PARAM_NODES = new Set([
  "RequiredKeywordParameterNode",
  "OptionalKeywordParameterNode",
]);

const PARAM_NODES = new Set([
  "RequiredParameterNode",
  "OptionalParameterNode",
  "RestParameterNode",
  "RequiredKeywordParameterNode",
  "OptionalKeywordParameterNode",
  "KeywordRestParameterNode",
  "BlockParameterNode",
  "BlockLocalVariableNode",
]);

const IVAR_NODES = new Set([
  "InstanceVariableReadNode",
  "InstanceVariableWriteNode",
  "InstanceVariableTargetNode",
  "InstanceVariableOperatorWriteNode",
  "InstanceVariableOrWriteNode",
  "InstanceVariableAndWriteNode",
]);

const CONSTANT_KINDS = new Set(["class", "module", "constant"]);
const CALLABLE_KINDS = new Set([
  "method",
  "singleton_method",
  "scope",
  "attr",
  "association",
]);

interface ByteLoc {
  startOffset: number;
  length: number;
}

function locCoversOffset(
  loc: ByteLoc | null | undefined,
  offset: number
): boolean {
  if (!loc) return false;
  return offset >= loc.startOffset && offset <= loc.startOffset + loc.length;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getIdentifierLoc(node: any): ByteLoc | null {
  if (!node) return null;
  if (node.nameLoc && typeof node.nameLoc.startOffset === "number") {
    return node.nameLoc;
  }
  if (node.location && typeof node.location.startOffset === "number") {
    return node.location;
  }
  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function collectDeclaredParamNames(paramsHolder: any): Set<string> {
  const names = new Set<string>();
  if (!paramsHolder) return names;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const addNode = (n: any): void => {
    if (!n) return;
    const type = n.constructor?.name;
    if (type === "MultiTargetNode") {
      for (const child of n.compactChildNodes?.() ?? []) {
        addNode(child);
      }
      return;
    }
    if (typeof n.name === "string" && n.name.length > 0) {
      names.add(n.name);
    }
  };

  // BlockParametersNode wraps `parameters` + `locals` (`|x; local_a|`)
  const inner =
    paramsHolder.constructor?.name === "BlockParametersNode"
      ? paramsHolder.parameters
      : paramsHolder;

  if (paramsHolder.constructor?.name === "BlockParametersNode") {
    for (const loc of paramsHolder.locals ?? []) {
      addNode(loc);
    }
  }

  if (inner) {
    for (const p of inner.requireds ?? []) addNode(p);
    for (const p of inner.optionals ?? []) addNode(p);
    if (inner.rest) addNode(inner.rest);
    for (const p of inner.posts ?? []) addNode(p);
    for (const p of inner.keywords ?? []) addNode(p);
    if (inner.keywordRest) addNode(inner.keywordRest);
    if (inner.block) addNode(inner.block);
  }

  return names;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function collectDeclaredKeywordParamNames(paramsHolder: any): Set<string> {
  const names = new Set<string>();
  if (!paramsHolder) return names;
  const inner =
    paramsHolder.constructor?.name === "BlockParametersNode"
      ? paramsHolder.parameters
      : paramsHolder;
  if (!inner) return names;
  for (const p of inner.keywords ?? []) {
    if (typeof p?.name === "string" && p.name.length > 0) {
      names.add(p.name);
    }
  }
  return names;
}

interface OrderedParamEntry {
  names: string[];
  defaultExpr?: Node;
  isKeyword: boolean;
}

/**
 * Extracts block/method parameter entries in exact Ruby declaration order
 * (`requireds`, `optionals`, `rest`, `posts`, `keywords`, `keywordRest`, `block`, `locals`),
 * retaining each optional parameter's default value expression for progressive
 * left-to-right lexical scope resolution (`|price, tax = price * 0.1|`).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function collectOrderedParamEntries(paramsHolder: any): OrderedParamEntry[] {
  const entries: OrderedParamEntry[] = [];
  if (!paramsHolder) return entries;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const collectNames = (n: any, out: string[]): void => {
    if (!n) return;
    if (n.constructor?.name === "MultiTargetNode") {
      for (const child of n.compactChildNodes?.() ?? []) {
        collectNames(child, out);
      }
      return;
    }
    if (typeof n.name === "string" && n.name.length > 0) {
      out.push(n.name);
    }
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pushParam = (p: any, isKeyword = false): void => {
    if (!p) return;
    const names: string[] = [];
    collectNames(p, names);
    const defaultExpr: Node | undefined =
      p.constructor?.name === "OptionalParameterNode" ||
      p.constructor?.name === "OptionalKeywordParameterNode"
        ? (p.value ?? undefined)
        : undefined;
    if (names.length > 0 || defaultExpr) {
      entries.push({
        names,
        ...(defaultExpr ? { defaultExpr } : {}),
        isKeyword,
      });
    }
  };

  const inner =
    paramsHolder.constructor?.name === "BlockParametersNode"
      ? paramsHolder.parameters
      : paramsHolder;

  if (inner) {
    for (const p of inner.requireds ?? []) pushParam(p, false);
    for (const p of inner.optionals ?? []) pushParam(p, false);
    if (inner.rest) pushParam(inner.rest, false);
    for (const p of inner.posts ?? []) pushParam(p, false);
    for (const p of inner.keywords ?? []) pushParam(p, true);
    if (inner.keywordRest) pushParam(inner.keywordRest, false);
    if (inner.block) pushParam(inner.block, false);
  }

  if (paramsHolder.constructor?.name === "BlockParametersNode") {
    for (const loc of paramsHolder.locals ?? []) {
      pushParam(loc, false);
    }
  }

  return entries;
}

/**
 * Collects local variables assigned directly within `scopeNode` (without
 * descending into nested hard scope boundaries or child blocks/lambdas).
 */
function collectDirectLocalWrites(scopeNode: Node): Set<string> {
  const writes = new Set<string>();
  const walk = (node: Node, isRoot: boolean): void => {
    const type = node.constructor.name;
    if (!isRoot) {
      if (
        HARD_SCOPE_BOUNDARY_NODES.has(type) ||
        type === "BlockNode" ||
        type === "LambdaNode"
      ) {
        return;
      }
      if (LOCAL_WRITE_NODES.has(type)) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const name = (node as any).name;
        if (typeof name === "string" && name.length > 0) {
          writes.add(name);
        }
      }
    }
    for (const child of node.compactChildNodes()) {
      if (child) walk(child, false);
    }
  };
  walk(scopeNode, true);
  return writes;
}

export interface LocalCursorTarget {
  kind: "local" | "param" | "keyword_param";
  name: string;
  originRange: Range;
  ownerScope: Node;
  declLoc?: ByteLoc;
}

export interface IvarCursorTarget {
  kind: "ivar";
  name: string;
  originRange: Range;
  enclosingClassNode: Node;
  enclosingClassQName: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function readDeclClassName(decl: any, mapper: SourceMapper): string {
  if (!decl) return "";
  if (decl.constantPath?.location) {
    return mapper
      .sliceBytes(
        decl.constantPath.location.startOffset,
        decl.constantPath.location.length
      )
      .replace(/\s+/g, "")
      .trim();
  }
  return typeof decl.name === "string" ? decl.name : "";
}

/**
 * Inspects the AST at `offset` to determine if the cursor rests on a local
 * variable, method/block parameter, or instance variable (`@foo`).
 */
export function findLocalOrIvarAtOffset(
  root: Node,
  mapper: SourceMapper,
  offset: number
): LocalCursorTarget | IvarCursorTarget | null {
  let foundLocal: LocalCursorTarget | null = null;
  let foundIvar: IvarCursorTarget | null = null;

  interface ScopeFrame {
    node: Node;
    isBlock: boolean;
    declaredParams: Set<string>;
    keywordParams: Set<string>;
    directLocalWrites: Set<string>;
  }

  interface WalkState {
    scopes: ScopeFrame[];
    enclosingClassNode: Node;
    namespaces: string[];
  }

  const resolveOwnerFrame = (
    varName: string,
    scopes: readonly ScopeFrame[]
  ): ScopeFrame => {
    // Locate the innermost hard scope boundary (`def`, `class`, `module`, `ProgramNode`)
    let hardIdx = 0;
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (!scopes[i]!.isBlock) {
        hardIdx = i;
        break;
      }
    }

    // 1. If any enclosing block declares `varName` as a parameter/block-local,
    //    the innermost such block owns `varName` (shadowing outer scopes).
    for (let i = scopes.length - 1; i > hardIdx; i--) {
      if (scopes[i]!.declaredParams.has(varName)) {
        return scopes[i]!;
      }
    }

    // 2. Otherwise, check outward-in from `hardIdx` to the innermost block:
    //    if the hard scope introduces `varName` (param or direct write), it owns it.
    const hardFrame = scopes[hardIdx]!;
    if (
      hardFrame.declaredParams.has(varName) ||
      hardFrame.directLocalWrites.has(varName)
    ) {
      return hardFrame;
    }

    // 3. Block-introduced local variable: owned by the outermost enclosing block
    //    that directly assigns `varName` (isolated from unrelated sibling blocks).
    for (let i = hardIdx + 1; i < scopes.length; i++) {
      if (scopes[i]!.directLocalWrites.has(varName)) {
        return scopes[i]!;
      }
    }

    return hardFrame;
  };

  const walk = (node: Node, state: WalkState): void => {
    if (!locCoversOffset(node.location, offset)) return;
    const type = node.constructor.name;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const n = node as any;

    if (LOCAL_VAR_NODES.has(type) && typeof n.name === "string") {
      const idLoc = getIdentifierLoc(n);
      if (idLoc && locCoversOffset(idLoc, offset)) {
        const ownerFrame = resolveOwnerFrame(n.name, state.scopes);
        const isKwParam = ownerFrame.keywordParams.has(n.name);
        foundLocal = {
          kind: isKwParam ? "keyword_param" : "local",
          name: n.name,
          originRange: mapper.byteRangeToLspRange(
            idLoc.startOffset,
            idLoc.length
          ),
          ownerScope: ownerFrame.node,
        };
        return;
      }
    }

    if (PARAM_NODES.has(type) && typeof n.name === "string") {
      const idLoc = getIdentifierLoc(n);
      if (idLoc && locCoversOffset(idLoc, offset)) {
        const ownerFrame = resolveOwnerFrame(n.name, state.scopes);
        const isKw = KEYWORD_PARAM_NODES.has(type);
        foundLocal = {
          kind: isKw ? "keyword_param" : "param",
          name: n.name,
          originRange: mapper.byteRangeToLspRange(
            idLoc.startOffset,
            idLoc.length
          ),
          ownerScope: ownerFrame.node,
          declLoc: idLoc,
        };
        return;
      }
    }

    if (IVAR_NODES.has(type) && typeof n.name === "string") {
      const idLoc = getIdentifierLoc(n);
      if (idLoc && locCoversOffset(idLoc, offset)) {
        foundIvar = {
          kind: "ivar",
          name: n.name,
          originRange: mapper.byteRangeToLspRange(
            idLoc.startOffset,
            idLoc.length
          ),
          enclosingClassNode: state.enclosingClassNode,
          enclosingClassQName: state.namespaces.join("::"),
        };
        return;
      }
    }

    if (type === "ClassNode" || type === "ModuleNode") {
      const raw = readDeclClassName(n, mapper);
      const rootAnchored = raw.startsWith("::");
      const segs = (rootAnchored ? raw.slice(2) : raw)
        .split("::")
        .filter((s) => s.length > 0);
      const nextNs = rootAnchored ? segs : [...state.namespaces, ...segs];
      const nextState: WalkState = {
        scopes: [
          ...state.scopes,
          {
            node,
            isBlock: false,
            declaredParams: new Set(),
            keywordParams: new Set(),
            directLocalWrites: collectDirectLocalWrites(node),
          },
        ],
        enclosingClassNode: node,
        namespaces: nextNs,
      };
      for (const child of node.compactChildNodes()) {
        if (child) walk(child, nextState);
      }
      return;
    }

    if (type === "SingletonClassNode") {
      const nextState: WalkState = {
        scopes: [
          ...state.scopes,
          {
            node,
            isBlock: false,
            declaredParams: new Set(),
            keywordParams: new Set(),
            directLocalWrites: collectDirectLocalWrites(node),
          },
        ],
        enclosingClassNode: state.enclosingClassNode,
        namespaces: state.namespaces,
      };
      for (const child of node.compactChildNodes()) {
        if (child) walk(child, nextState);
      }
      return;
    }

    if (type === "DefNode") {
      const nextState: WalkState = {
        scopes: [
          ...state.scopes,
          {
            node,
            isBlock: false,
            declaredParams: collectDeclaredParamNames(n.parameters),
            keywordParams: collectDeclaredKeywordParamNames(n.parameters),
            directLocalWrites: collectDirectLocalWrites(node),
          },
        ],
        enclosingClassNode: state.enclosingClassNode,
        namespaces: state.namespaces,
      };
      for (const child of node.compactChildNodes()) {
        if (child) walk(child, nextState);
      }
      return;
    }

    if (type === "BlockNode" || type === "LambdaNode") {
      // Evaluate parameter default expressions progressively in declaration order:
      // earlier block params are already in scope (`|price, tax = price * 0.1|`),
      // while a param's own default (`|x = x|`) still resolves against the outer scope.
      const orderedParams = collectOrderedParamEntries(n.parameters);
      const seenParams = new Set<string>();
      const seenKeywords = new Set<string>();
      for (const entry of orderedParams) {
        if (entry.defaultExpr && locCoversOffset(entry.defaultExpr.location, offset)) {
          const progressiveState: WalkState = {
            scopes: [
              ...state.scopes,
              {
                node,
                isBlock: true,
                declaredParams: new Set(seenParams),
                keywordParams: new Set(seenKeywords),
                directLocalWrites: new Set(),
              },
            ],
            enclosingClassNode: state.enclosingClassNode,
            namespaces: state.namespaces,
          };
          walk(entry.defaultExpr, progressiveState);
          if (foundLocal || foundIvar) return;
        }
        for (const name of entry.names) {
          seenParams.add(name);
          if (entry.isKeyword) seenKeywords.add(name);
        }
      }

      const nextState: WalkState = {
        scopes: [
          ...state.scopes,
          {
            node,
            isBlock: true,
            declaredParams: collectDeclaredParamNames(n.parameters),
            keywordParams: collectDeclaredKeywordParamNames(n.parameters),
            directLocalWrites: collectDirectLocalWrites(node),
          },
        ],
        enclosingClassNode: state.enclosingClassNode,
        namespaces: state.namespaces,
      };
      for (const child of node.compactChildNodes()) {
        if (child) walk(child, nextState);
      }
      return;
    }

    for (const child of node.compactChildNodes()) {
      if (child) walk(child, state);
    }
  };

  walk(root, {
    scopes: [
      {
        node: root,
        isBlock: false,
        declaredParams: new Set(),
        keywordParams: new Set(),
        directLocalWrites: collectDirectLocalWrites(root),
      },
    ],
    enclosingClassNode: root,
    namespaces: [],
  });

  return foundLocal ?? foundIvar;
}

/**
 * Collects exact identifier ranges for a local variable or parameter inside its
 * owning lexical scope, strictly respecting inner block parameter shadowing and
 * hard scope boundaries (`def`, `class`, `module`, `class << self`).
 */
export function collectLocalScopeRanges(
  ownerScope: Node,
  varName: string,
  mapper: SourceMapper,
  includeDeclaration: boolean
): Range[] {
  const ranges: Range[] = [];
  let seenFirstWriteOrParam = false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ownerParams = collectDeclaredParamNames((ownerScope as any).parameters);
  const ownerDirectWrites = collectDirectLocalWrites(ownerScope);
  const ownerIntroducesVar =
    ownerParams.has(varName) || ownerDirectWrites.has(varName);

  const walk = (node: Node, isRoot: boolean): void => {
    const type = node.constructor.name;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const n = node as any;

    if (!isRoot && HARD_SCOPE_BOUNDARY_NODES.has(type)) {
      return;
    }

    if (!isRoot && (type === "BlockNode" || type === "LambdaNode")) {
      const blockParams = collectDeclaredParamNames(n.parameters);
      if (blockParams.has(varName)) {
        // Walk parameter defaults declared BEFORE (or at) `varName` against the outer
        // scope (`x = 1; fn { |a = x, x = x, b = x| }`), stopping once `varName` shadows.
        for (const entry of collectOrderedParamEntries(n.parameters)) {
          if (entry.defaultExpr) {
            walk(entry.defaultExpr, false);
          }
          if (entry.names.includes(varName)) {
            break;
          }
        }
        return;
      }
      // If the outer ownerScope did not introduce `varName`, a child block that
      // introduces its own block-local `varName` is an independent scope.
      if (!ownerIntroducesVar && collectDirectLocalWrites(node).has(varName)) {
        return;
      }
    }

    if (
      (LOCAL_VAR_NODES.has(type) || PARAM_NODES.has(type)) &&
      n.name === varName
    ) {
      const idLoc = getIdentifierLoc(n);
      if (idLoc) {
        const isDecl =
          PARAM_NODES.has(type) ||
          (!seenFirstWriteOrParam &&
            (type === "LocalVariableWriteNode" ||
              type === "LocalVariableTargetNode"));
        if (isDecl) {
          seenFirstWriteOrParam = true;
        }
        if (includeDeclaration || !isDecl) {
          ranges.push(mapper.byteRangeToLspRange(idLoc.startOffset, idLoc.length));
        }
      }
    }

    // For a root BlockNode/LambdaNode, only skip parameter default expressions that
    // appear AT OR BEFORE `varName` is declared (those evaluate before `varName` enters
    // block scope, e.g. `|x = x|`). Defaults declared AFTER `varName` (e.g.
    // `|price, tax = price * 0.1|`) DO see `varName` in the block scope.
    if (isRoot && (type === "BlockNode" || type === "LambdaNode")) {
      const skippedDefaultExprs = new Set<Node>();
      let varDeclaredYet = false;
      for (const entry of collectOrderedParamEntries(n.parameters)) {
        if (entry.defaultExpr && !varDeclaredYet) {
          skippedDefaultExprs.add(entry.defaultExpr);
        }
        if (entry.names.includes(varName)) {
          varDeclaredYet = true;
        }
      }
      const walkSkipDefaults = (cur: Node): void => {
        if (skippedDefaultExprs.has(cur)) return;
        const cType = cur.constructor.name;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const cn = cur as any;
        if (
          (LOCAL_VAR_NODES.has(cType) || PARAM_NODES.has(cType)) &&
          cn.name === varName
        ) {
          const idLoc = getIdentifierLoc(cn);
          if (idLoc) {
            const isDecl =
              PARAM_NODES.has(cType) ||
              (!seenFirstWriteOrParam &&
                (cType === "LocalVariableWriteNode" ||
                  cType === "LocalVariableTargetNode"));
            if (isDecl) seenFirstWriteOrParam = true;
            if (includeDeclaration || !isDecl) {
              ranges.push(
                mapper.byteRangeToLspRange(idLoc.startOffset, idLoc.length)
              );
            }
          }
        }
        for (const child of cur.compactChildNodes()) {
          if (child) walkSkipDefaults(child);
        }
      };
      if (n.parameters) {
        walkSkipDefaults(n.parameters);
      }
      if (n.body) {
        walk(n.body, false);
      }
      return;
    }

    for (const child of node.compactChildNodes()) {
      if (child) walk(child, false);
    }
  };

  walk(ownerScope, true);
  return dedupeAndSortRanges(ranges);
}

/**
 * Collects all `@ivar` occurrences within an enclosing class/module AST node
 * (skipping nested unrelated class/module definitions).
 */
export function collectIvarRangesInNode(
  scopeNode: Node,
  ivarName: string,
  mapper: SourceMapper
): Range[] {
  const ranges: Range[] = [];

  const walk = (node: Node, isRoot: boolean): void => {
    const type = node.constructor.name;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const n = node as any;

    if (!isRoot && (type === "ClassNode" || type === "ModuleNode")) {
      return;
    }

    if (IVAR_NODES.has(type) && n.name === ivarName) {
      const idLoc = getIdentifierLoc(n);
      if (idLoc) {
        ranges.push(mapper.byteRangeToLspRange(idLoc.startOffset, idLoc.length));
      }
    }

    for (const child of node.compactChildNodes()) {
      if (child) walk(child, false);
    }
  };

  walk(scopeNode, true);
  return dedupeAndSortRanges(ranges);
}

function collectIvarRangesForQualifiedClass(
  root: Node,
  targetClassQName: string,
  ivarName: string,
  mapper: SourceMapper
): Range[] {
  const ranges: Range[] = [];

  const walk = (node: Node, namespaces: string[]): void => {
    const type = node.constructor.name;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const n = node as any;

    if (type === "ClassNode" || type === "ModuleNode") {
      const raw = readDeclClassName(n, mapper);
      const rootAnchored = raw.startsWith("::");
      const segs = (rootAnchored ? raw.slice(2) : raw)
        .split("::")
        .filter((s) => s.length > 0);
      const nextNs = rootAnchored ? segs : [...namespaces, ...segs];
      const qName = nextNs.join("::");
      if (qName === targetClassQName) {
        ranges.push(...collectIvarRangesInNode(node, ivarName, mapper));
      }
      if (n.body) {
        walk(n.body, nextNs);
      }
      return;
    }

    for (const child of node.compactChildNodes()) {
      if (child) walk(child, namespaces);
    }
  };

  walk(root, []);
  return dedupeAndSortRanges(ranges);
}

function dedupeAndSortRanges(ranges: readonly Range[]): Range[] {
  const seen = new Set<string>();
  const out: Range[] = [];
  for (const r of ranges) {
    const key = `${r.start.line}:${r.start.character}:${r.end.line}:${r.end.character}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  out.sort((a, b) =>
    a.start.line !== b.start.line
      ? a.start.line - b.start.line
      : a.start.character - b.start.character
  );
  return out;
}

function resolveHierarchyEdgeNames(
  rawEdge: string,
  enclosingQName: string,
  index: ProjectSymbolIndex
): string[] {
  const rootAnchored = rawEdge.startsWith("::");
  const cleanEdge = rootAnchored ? rawEdge.slice(2) : rawEdge;
  if (!cleanEdge) return [];
  if (rootAnchored) return [cleanEdge];

  const nsSegments = enclosingQName.split("::").filter((s) => s.length > 0);
  for (let depth = nsSegments.length; depth >= 0; depth--) {
    const prefix = nsSegments.slice(0, depth).join("::");
    const candidate = prefix ? `${prefix}::${cleanEdge}` : cleanEdge;
    if (index.classesByQualifiedName.has(candidate)) {
      return [candidate];
    }
  }

  return [cleanEdge];
}

function isAncestorOrMixinOf(
  startQNames: readonly string[],
  targetQName: string,
  index: ProjectSymbolIndex
): boolean {
  const visited = new Set<string>();
  const queue = [...startQNames];
  let steps = 0;

  while (queue.length > 0 && steps < 32) {
    steps++;
    const cur = queue.shift()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    if (cur === targetQName) return true;

    const metas = index.classesByQualifiedName.get(cur) ?? [];
    for (const m of metas) {
      if (m.superclass) {
        for (const sup of resolveHierarchyEdgeNames(m.superclass, cur, index)) {
          if (sup === targetQName) return true;
          if (!visited.has(sup)) queue.push(sup);
        }
      }
      for (const mix of [...m.includes, ...m.extends, ...m.prepends]) {
        for (const resolvedMix of resolveHierarchyEdgeNames(mix, cur, index)) {
          if (resolvedMix === targetQName) return true;
          if (!visited.has(resolvedMix)) queue.push(resolvedMix);
        }
      }
    }
  }

  return false;
}

export function isClassRelated(
  hintClass: string,
  targetContainer: string,
  index: ProjectSymbolIndex,
  namespaceContext?: string
): boolean {
  const rootAnchored = hintClass.startsWith("::");
  const cleanHint = rootAnchored ? hintClass.slice(2) : hintClass;
  const cleanTarget = targetContainer.replace(/^::/, "");
  if (!cleanHint || !cleanTarget) return true;
  if (cleanHint === cleanTarget && !namespaceContext) return true;

  // VL2: Resolve relative `receiverHint` lexically within `namespaceContext` first
  // (e.g., `Order.new` inside `module Billing` -> `Billing::Order` even when top-level `Order` exists).
  let hintQNames: string[] | undefined;
  if (!rootAnchored && namespaceContext) {
    const lexCandidates = resolveHierarchyEdgeNames(
      cleanHint,
      namespaceContext,
      index
    );
    const knownLex = lexCandidates.filter((c) =>
      index.classesByQualifiedName.has(c)
    );
    if (knownLex.length > 0) {
      hintQNames = knownLex;
      if (hintQNames.includes(cleanTarget)) return true;
    }
  }

  if (!hintQNames) {
    if (cleanHint === cleanTarget) return true;
    // Resolve exact qualified classes first; only fall back to short-name lookup
    // when `cleanHint` is an unqualified name not present at top-level.
    const exactHintMetas = index.classesByQualifiedName.get(cleanHint);
    if (exactHintMetas && exactHintMetas.length > 0) {
      hintQNames = [cleanHint];
    } else if (!cleanHint.includes("::")) {
      const shortMetas = index.classesByName.get(cleanHint) ?? [];
      if (shortMetas.length === 0) return true; // Unknown external class
      hintQNames = [...new Set(shortMetas.map((m) => m.qualifiedName))];
      if (hintQNames.includes(cleanTarget)) return true;
    } else {
      // Qualified hint not indexed in project -> don't filter aggressively
      return true;
    }
  }

  // Symmetric transitive hierarchy/mixin check (covers subclasses and ActiveSupport::Concerns)
  if (isAncestorOrMixinOf(hintQNames, cleanTarget, index)) {
    return true;
  }
  for (const hq of hintQNames) {
    if (isAncestorOrMixinOf([cleanTarget], hq, index)) {
      return true;
    }
  }

  return false;
}

function isConstantHintCompatible(
  refHint: string | undefined,
  targetQName: string,
  namespaceContext: string | undefined,
  projectIndex: ProjectSymbolIndex
): boolean {
  const cleanTarget = targetQName.replace(/^::/, "");
  if (refHint) {
    const rootAnchored = refHint.startsWith("::");
    const cleanHint = rootAnchored ? refHint.slice(2) : refHint;
    if (rootAnchored) {
      return cleanHint === cleanTarget;
    }
    return (
      cleanHint === cleanTarget ||
      cleanTarget.endsWith(`::${cleanHint}`) ||
      cleanHint.endsWith(`::${cleanTarget}`)
    );
  }

  // Unqualified `ConstantReadNode` inside a lexical namespace (M3):
  // Top-level constants (`User`) are reachable from any namespace, while
  // namespaced constants (`Billing::Invoice`) are only reachable from an
  // enclosing/related lexical namespace—not an unrelated sibling (`Shipping`).
  if (!namespaceContext || !cleanTarget.includes("::")) {
    return true;
  }

  const targetContainer = cleanTarget.slice(0, cleanTarget.lastIndexOf("::"));
  const nsSegs = namespaceContext.split("::").filter((s) => s.length > 0);
  for (let i = nsSegs.length; i >= 1; i--) {
    const prefix = nsSegs.slice(0, i).join("::");
    if (prefix === targetContainer) {
      return true;
    }
  }

  return isClassRelated(namespaceContext, targetContainer, projectIndex);
}

export interface FindReferencesOptions {
  includeDeclaration: boolean;
  getOpenDocumentText?: (uri: string, filePath: string) => string | undefined;
  targetRubyVersion?: number;
  maxResults?: number;
}

/**
 * Resolves LSP `textDocument/references` (`Location[]`) strictly scoped to
 * `projectRoot`:
 * - Exact lexical single-file fast path for local variables & parameters.
 * - Class/module-scoped scan for instance variables (`@foo`).
 * - O(1) `refsByName` project-wide lookup with false-positive filtering for
 *   methods, constants, classes, modules, scopes, attrs, and associations.
 */
export async function findSymbolReferences(
  parsed: ParsedRubyDocument,
  filePath: string,
  projectRoot: string,
  position: Position,
  projectIndex: ProjectSymbolIndex,
  options: FindReferencesOptions
): Promise<Location[]> {
  const offset = parsed.mapper.positionToByteOffsetStrict(position);
  if (offset === null) return [];

  const canonicalFile = canonicalizePath(filePath);
  const currentUri = filePathToUri(canonicalFile);

  // 1. Local variable / parameter / instance variable fast path
  const localOrIvar = findLocalOrIvarAtOffset(
    parsed.result.value,
    parsed.mapper,
    offset
  );

  if (localOrIvar) {
    if (localOrIvar.kind !== "ivar") {
      const ranges = collectLocalScopeRanges(
        localOrIvar.ownerScope,
        localOrIvar.name,
        parsed.mapper,
        options.includeDeclaration
      );
      return ranges.map((range) => ({ uri: currentUri, range }));
    }

    // Instance variable (`@foo`): scan enclosing class/module in current file
    // plus any reopened sibling files of the same class/module in projectRoot.
    const results: Array<{
      relativePath: string;
      uri: string;
      range: Range;
    }> = [];
    const currentRel =
      normalizePosixPath(computeRelativePath(projectRoot, canonicalFile)) ||
      canonicalFile;
    const localRanges = collectIvarRangesInNode(
      localOrIvar.enclosingClassNode,
      localOrIvar.name,
      parsed.mapper
    );
    for (const range of localRanges) {
      results.push({ relativePath: currentRel, uri: currentUri, range });
    }

    if (localOrIvar.enclosingClassQName) {
      const classMetas =
        projectIndex.classesByQualifiedName.get(
          localOrIvar.enclosingClassQName
        ) ?? [];
      const scannedKeys = new Set<string>([normalizePathKey(canonicalFile)]);
      for (const meta of classMetas) {
        const siblingPath = canonicalizePath(meta.filePath);
        const siblingKey = normalizePathKey(siblingPath);
        if (scannedKeys.has(siblingKey)) continue;
        if (!isPathInside(siblingPath, projectRoot)) continue;
        scannedKeys.add(siblingKey);

        const siblingUri = filePathToUri(siblingPath);
        let siblingSource = options.getOpenDocumentText?.(
          siblingUri,
          siblingPath
        );
        if (typeof siblingSource !== "string") {
          try {
            siblingSource = await readFile(siblingPath, "utf8");
          } catch {
            continue;
          }
        }
        try {
          const siblingParsed = await parseRuby(siblingSource, {
            targetRubyVersion: options.targetRubyVersion ?? 3.3,
            filepath: siblingPath,
          });
          const siblingRanges = collectIvarRangesForQualifiedClass(
            siblingParsed.result.value,
            localOrIvar.enclosingClassQName,
            localOrIvar.name,
            siblingParsed.mapper
          );
          const siblingRel =
            normalizePosixPath(computeRelativePath(projectRoot, siblingPath)) ||
            siblingPath;
          for (const range of siblingRanges) {
            results.push({ relativePath: siblingRel, uri: siblingUri, range });
          }
        } catch {
          // Ignore unreadable/unparseable sibling file
        }
      }
    }

    return finalizeLocations(results, options.maxResults);
  }

  // 2. Project-wide symbol references via `resolver.ts` + `refsByName`
  const resolved = resolveSymbolAtPosition(
    parsed,
    canonicalFile,
    projectRoot,
    position,
    projectIndex,
    { includeViewTargets: false, followDelegates: false }
  );
  if (!resolved || resolved.matches.length === 0) return [];

  const target = resolved.matches[0]!;

  // Rails route helper references: find both `<helperBase>_path` and `<helperBase>_url`
  if (target.routeMeta) {
    const helperBase = target.routeMeta.helperBase;
    const collected: Array<{
      relativePath: string;
      uri: string;
      range: Range;
    }> = [];

    if (options.includeDeclaration) {
      for (const decl of resolved.matches) {
        if (!isPathInside(decl.filePath, projectRoot)) continue;
        collected.push({
          relativePath: decl.relativePath,
          uri: decl.uri,
          range: decl.selectionRange,
        });
      }
    }

    for (const helperName of [`${helperBase}_path`, `${helperBase}_url`]) {
      const refEntries = projectIndex.refsByName.get(helperName) ?? [];
      for (const entry of refEntries) {
        if (!isPathInside(entry.filePath, projectRoot)) continue;
        if (entry.ref.kind === "constant") continue;
        collected.push({
          relativePath: entry.relativePath,
          uri: entry.uri,
          range: {
            start: { line: entry.ref.line, character: entry.ref.character },
            end: {
              line: entry.ref.line,
              character: entry.ref.character + entry.ref.length,
            },
          },
        });
      }
    }

    return finalizeLocations(collected, options.maxResults);
  }

  // Do not run project-wide call search for synthetic schema/view targets
  if (
    target.relativePath === "db/schema.rb" ||
    target.relativePath.startsWith("app/views/")
  ) {
    return [];
  }

  return collectProjectSymbolReferenceLocations(
    target,
    resolved.matches,
    projectRoot,
    projectIndex,
    options.includeDeclaration,
    options.maxResults
  );
}

/**
 * Queries `projectIndex.refsByName` for a resolved `IndexedSymbol`, filtering
 * false positives by reference kind, visibility, and receiver/namespace hints.
 */
export function collectProjectSymbolReferenceLocations(
  target: IndexedSymbol,
  allMatchedDecls: readonly IndexedSymbol[],
  projectRoot: string,
  projectIndex: ProjectSymbolIndex,
  includeDeclaration: boolean,
  maxResults: number = MAX_REFERENCE_RESULTS
): Location[] {
  const isConstant = CONSTANT_KINDS.has(target.kind);
  const isCallable = CALLABLE_KINDS.has(target.kind);
  const isPrivate = target.visibility === "private";
  const isProtected = target.visibility === "protected";

  const collected: Array<{
    relativePath: string;
    uri: string;
    range: Range;
  }> = [];

  if (includeDeclaration) {
    const decls =
      projectIndex.byQualifiedName.get(target.qualifiedName) ?? allMatchedDecls;
    for (const decl of decls) {
      if (!isPathInside(decl.filePath, projectRoot)) continue;
      if (decl.name !== target.name) continue;
      collected.push({
        relativePath: decl.relativePath,
        uri: decl.uri,
        range: decl.selectionRange,
      });
    }
  }

  const refEntries = projectIndex.refsByName.get(target.name) ?? [];
  for (const entry of refEntries) {
    if (!isPathInside(entry.filePath, projectRoot)) continue;
    const { ref } = entry;

    if (isConstant) {
      if (ref.kind !== "constant") continue;
      if (
        !isConstantHintCompatible(
          ref.receiverHint,
          target.qualifiedName,
          ref.namespaceContext,
          projectIndex
        )
      ) {
        continue;
      }
    } else if (isCallable) {
      if (ref.kind === "constant") continue;

      if (isPrivate && target.containerName) {
        // Private methods are only callable on self within their enclosing class/hierarchy
        if (
          !ref.receiverHint ||
          ref.receiverHint === "self" ||
          !isClassRelated(
            ref.receiverHint,
            target.containerName,
            projectIndex,
            ref.namespaceContext
          )
        ) {
          if (
            !(
              ref.receiverHint === "self" &&
              normalizePathKey(entry.filePath) === normalizePathKey(target.filePath)
            )
          ) {
            continue;
          }
        }
      } else if (isProtected && target.containerName) {
        // Protected methods allow both self calls and explicit peer-receiver calls
        // (`other.tier_rank`) originating inside the same class/hierarchy (H2).
        if (ref.receiverHint && ref.receiverHint !== "self") {
          if (
            !isClassRelated(
              ref.receiverHint,
              target.containerName,
              projectIndex,
              ref.namespaceContext
            )
          ) {
            continue;
          }
        } else if (ref.receiverHint === "self") {
          if (
            normalizePathKey(entry.filePath) !== normalizePathKey(target.filePath)
          ) {
            continue;
          }
        } else {
          // Untyped explicit receiver (`other.tier_rank`): match when inside related class
          if (
            !ref.namespaceContext ||
            !isClassRelated(
              ref.namespaceContext,
              target.containerName,
              projectIndex
            )
          ) {
            continue;
          }
        }
      } else if (
        ref.receiverHint &&
        ref.receiverHint !== "self" &&
        target.containerName &&
        !isClassRelated(
          ref.receiverHint,
          target.containerName,
          projectIndex,
          ref.namespaceContext
        )
      ) {
        continue;
      }
    }

    collected.push({
      relativePath: entry.relativePath,
      uri: entry.uri,
      range: {
        start: { line: ref.line, character: ref.character },
        end: { line: ref.line, character: ref.character + ref.length },
      },
    });
  }

  return finalizeLocations(collected, maxResults);
}

function finalizeLocations(
  items: readonly { relativePath: string; uri: string; range: Range }[],
  maxResults: number = MAX_REFERENCE_RESULTS
): Location[] {
  const seen = new Set<string>();
  const deduped: Array<{ relativePath: string; uri: string; range: Range }> = [];

  for (const item of items) {
    const key = `${item.uri}:${item.range.start.line}:${item.range.start.character}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }

  deduped.sort((a, b) => {
    const pCmp = a.relativePath.localeCompare(b.relativePath);
    if (pCmp !== 0) return pCmp;
    if (a.range.start.line !== b.range.start.line) {
      return a.range.start.line - b.range.start.line;
    }
    return a.range.start.character - b.range.start.character;
  });

  const limited = Number.isFinite(maxResults)
    ? deduped.slice(0, maxResults)
    : deduped;
  return limited.map(({ uri, range }) => ({ uri, range }));
}
