import type { Node } from "@ruby/prism";
import {
  type DocumentSymbol,
  type Range,
  SymbolKind,
} from "vscode-languageserver/node";
import type { ParsedRubyDocument, SourceMapper } from "./parser.js";

const RAILS_CALLBACK_DSL = new Set([
  "before_action",
  "after_action",
  "around_action",
]);

const RAILS_PROPERTY_DSL = new Set([
  "scope",
  "has_many",
  "has_one",
  "belongs_to",
  "validates",
  "validate",
]);

const VISIBILITY_WRAPPER_CALLS = new Set([
  "private",
  "protected",
  "public",
  "private_class_method",
  "public_class_method",
  "module_function",
]);

function locationToRange(
  mapper: SourceMapper,
  loc: { startOffset: number; length: number }
): Range {
  return mapper.byteRangeToLspRange(loc.startOffset, loc.length);
}

function isRangeInside(inner: Range, outer: Range): boolean {
  const startOk =
    inner.start.line > outer.start.line ||
    (inner.start.line === outer.start.line &&
      inner.start.character >= outer.start.character);
  const endOk =
    inner.end.line < outer.end.line ||
    (inner.end.line === outer.end.line &&
      inner.end.character <= outer.end.character);
  return startOk && endOk;
}

function safeSelectionRange(
  mapper: SourceMapper,
  fullRange: Range,
  selectionLoc?: { startOffset: number; length: number } | null
): Range {
  if (!selectionLoc) return fullRange;
  const candidate = locationToRange(mapper, selectionLoc);
  return isRangeInside(candidate, fullRange) ? candidate : fullRange;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatDefParameters(defNode: any, mapper: SourceMapper): string | undefined {
  if (defNode.lparenLoc && defNode.rparenLoc) {
    const start = defNode.lparenLoc.startOffset;
    const end = defNode.rparenLoc.startOffset + defNode.rparenLoc.length;
    return mapper.sliceBytes(start, end - start).replace(/\s+/g, " ").trim();
  }
  if (defNode.parameters?.location) {
    const text = mapper
      .sliceBytes(
        defNode.parameters.location.startOffset,
        defNode.parameters.location.length
      )
      .replace(/\s+/g, " ")
      .trim();
    return text.length > 0 ? `(${text})` : undefined;
  }
  return undefined;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatRailsDslName(callNode: any, mapper: SourceMapper): {
  name: string;
  detail?: string;
} {
  const dslMethod: string = callNode.name;
  const args = callNode.arguments_?.arguments_;
  if (!Array.isArray(args) || args.length === 0) {
    return { name: dslMethod };
  }

  const firstArg = args[0];
  if (!firstArg?.location) {
    return { name: dslMethod };
  }

  const firstText = mapper
    .sliceBytes(firstArg.location.startOffset, firstArg.location.length)
    .split(/\r?\n/)[0]!
    .trim();

  if (firstText.length === 0) {
    return { name: dslMethod };
  }

  const restArgs = args
    .slice(1)
    .filter((a: { location?: { startOffset: number; length: number } }) => Boolean(a?.location))
    .map((a: { location: { startOffset: number; length: number } }) =>
      mapper
        .sliceBytes(a.location.startOffset, a.location.length)
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter((t: string) => t.length > 0);

  return {
    name: `${dslMethod} ${firstText}`,
    ...(restArgs.length > 0 ? { detail: restArgs.join(", ") } : {}),
  };
}

interface BuildContext {
  mapper: SourceMapper;
  inSingletonClass: boolean;
  insideClassOrModule: boolean;
}

function collectSymbols(
  node: Node,
  ctx: BuildContext,
  target: DocumentSymbol[]
): void {
  const type = node.constructor.name;

  if (type === "ModuleNode") {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mod = node as any;
    const range = locationToRange(ctx.mapper, mod.location);
    const name = mod.constantPath?.location
      ? ctx.mapper
          .sliceBytes(
            mod.constantPath.location.startOffset,
            mod.constantPath.location.length
          )
          .trim()
      : String(mod.name ?? "module");
    const selectionRange = safeSelectionRange(
      ctx.mapper,
      range,
      mod.constantPath?.location ?? mod.moduleKeywordLoc
    );

    const children: DocumentSymbol[] = [];
    if (mod.body) {
      collectSymbols(
        mod.body,
        { mapper: ctx.mapper, inSingletonClass: false, insideClassOrModule: true },
        children
      );
    }

    target.push({
      name: name || "module",
      kind: SymbolKind.Module,
      range,
      selectionRange,
      children,
    });
    return;
  }

  if (type === "ClassNode") {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cls = node as any;
    const range = locationToRange(ctx.mapper, cls.location);
    const name = cls.constantPath?.location
      ? ctx.mapper
          .sliceBytes(
            cls.constantPath.location.startOffset,
            cls.constantPath.location.length
          )
          .trim()
      : String(cls.name ?? "class");
    let detail: string | undefined;
    if (
      cls.superclass?.location &&
      cls.superclass.constructor?.name !== "MissingNode" &&
      cls.superclass.constructor?.name !== "DefNode"
    ) {
      const firstLine = ctx.mapper
        .sliceBytes(
          cls.superclass.location.startOffset,
          cls.superclass.location.length
        )
        .split(/\r?\n/)[0]
        ?.trim();
      if (firstLine && firstLine.length > 0) {
        detail = firstLine;
      }
    }
    const selectionRange = safeSelectionRange(
      ctx.mapper,
      range,
      cls.constantPath?.location ?? cls.classKeywordLoc
    );

    const children: DocumentSymbol[] = [];
    if (cls.body) {
      collectSymbols(
        cls.body,
        { mapper: ctx.mapper, inSingletonClass: false, insideClassOrModule: true },
        children
      );
    }

    target.push({
      name: name || "class",
      ...(detail ? { detail } : {}),
      kind: SymbolKind.Class,
      range,
      selectionRange,
      children,
    });
    return;
  }

  if (type === "SingletonClassNode") {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const scls = node as any;
    if (scls.body) {
      collectSymbols(
        scls.body,
        {
          mapper: ctx.mapper,
          inSingletonClass: true,
          insideClassOrModule: true,
        },
        target
      );
    }
    return;
  }

  if (type === "DefNode") {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const def = node as any;
    const range = locationToRange(ctx.mapper, def.location);
    const rawName =
      typeof def.name === "string" && def.name.trim().length > 0
        ? def.name
        : "method";

    let prefix = "";
    if (def.receiver?.location) {
      const recvText = ctx.mapper
        .sliceBytes(def.receiver.location.startOffset, def.receiver.location.length)
        .trim();
      prefix = recvText ? `${recvText}.` : "self.";
    } else if (ctx.inSingletonClass) {
      prefix = "self.";
    }

    const detail = formatDefParameters(def, ctx.mapper);
    const selectionRange = safeSelectionRange(
      ctx.mapper,
      range,
      def.nameLoc ?? def.defKeywordLoc
    );

    target.push({
      name: `${prefix}${rawName}`,
      ...(detail ? { detail } : {}),
      kind: SymbolKind.Method,
      range,
      selectionRange,
      children: [],
    });
    return;
  }

  if (type === "CallNode") {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const call = node as any;
    if (call.receiver === null && typeof call.name === "string") {
      if (ctx.insideClassOrModule) {
        const isCallback = RAILS_CALLBACK_DSL.has(call.name);
        const isProperty = RAILS_PROPERTY_DSL.has(call.name);
        if (isCallback || isProperty) {
          const range = locationToRange(ctx.mapper, call.location);
          const selectionRange = safeSelectionRange(
            ctx.mapper,
            range,
            call.messageLoc
          );
          const { name, detail } = formatRailsDslName(call, ctx.mapper);
          target.push({
            name,
            ...(detail ? { detail } : {}),
            kind: isCallback ? SymbolKind.Event : SymbolKind.Property,
            range,
            selectionRange,
            children: [],
          });
          return;
        }
      }

      // Descend into visibility modifier calls wrapping a `def` (`private def helper; end`)
      if (VISIBILITY_WRAPPER_CALLS.has(call.name)) {
        for (const child of node.compactChildNodes()) {
          if (child) collectSymbols(child, ctx, target);
        }
        return;
      }
    }
    return;
  }

  // Descend through transparent container nodes (`ProgramNode`, `StatementsNode`, `BeginNode`, etc.)
  for (const child of node.compactChildNodes()) {
    if (child) {
      collectSymbols(child, ctx, target);
    }
  }
}

/**
 * Builds a hierarchical LSP `DocumentSymbol[]` tree from a parsed Prism AST
 * covering modules, classes (with superclass), methods (with `self.` prefix and
 * parameter signature), and Rails DSL declarations (`scope`, callbacks, associations, validations).
 */
export function buildDocumentSymbols(
  parsed: ParsedRubyDocument
): DocumentSymbol[] {
  const symbols: DocumentSymbol[] = [];
  collectSymbols(
    parsed.result.value,
    {
      mapper: parsed.mapper,
      inSingletonClass: false,
      insideClassOrModule: false,
    },
    symbols
  );
  return symbols;
}
