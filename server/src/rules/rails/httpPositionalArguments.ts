import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { FixEdit, LintContext, LintRule } from "../../types.js";

const HTTP_TEST_HELPERS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
]);

const RAILS_5_KEYWORD_ARGS = new Set([
  "params",
  "headers",
  "env",
  "body",
  "flash",
  "as",
  "xhr",
  "session",
  "method",
]);

const ROUTING_DSL_KEYS = new Set([
  "to",
  "via",
  "constraints",
  "defaults",
  "controller",
  "action",
  "on",
  "module",
  "path",
  "shallow",
]);

const HEREDOC_NODE_TYPES = new Set([
  "StringNode",
  "InterpolatedStringNode",
  "XStringNode",
  "InterpolatedXStringNode",
]);

const REQUEST_OR_INTEGRATION_PATH_RE =
  /^(?:spec|test)\/(?:requests|integration|api)\//;
const ROUTING_TEST_PATH_RE = /^(?:spec|test)\/routing\//;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isHashLikeNode(node: any): boolean {
  const type = node?.constructor?.name;
  return type === "HashNode" || type === "KeywordHashNode";
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function inspectHashKeys(hashNode: any): {
  keys: string[];
  hasSplat: boolean;
  hasDynamicKey: boolean;
  elementCount: number;
} {
  const keys: string[] = [];
  let hasSplat = false;
  let hasDynamicKey = false;
  const elements = hashNode?.elements;
  if (!Array.isArray(elements)) {
    return { keys, hasSplat, hasDynamicKey, elementCount: 0 };
  }

  for (const el of elements) {
    const type = el?.constructor?.name;
    if (type !== "AssocNode") {
      hasSplat = true;
      continue;
    }
    const keyNode = el.key;
    const keyType = keyNode?.constructor?.name;
    if (keyType === "SymbolNode" || keyType === "StringNode") {
      const value = keyNode.unescaped?.value;
      if (typeof value === "string") {
        keys.push(value);
        continue;
      }
    }
    hasDynamicKey = true;
  }

  return { keys, hasSplat, hasDynamicKey, elementCount: elements.length };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isRoutingContext(ancestors: readonly any[], relativePath: string): boolean {
  const inRoutingSpec = ROUTING_TEST_PATH_RE.test(relativePath);
  for (const anc of ancestors) {
    if (anc?.constructor?.name !== "CallNode") continue;
    if (anc.name === "with_routing") return true;
    if (anc.name !== "draw") continue;
    if (inRoutingSpec) return true;
    const recv = anc.receiver;
    if (!recv) return true;
    const recvType = recv.constructor?.name;
    if (
      (recvType === "CallNode" || recvType === "LocalVariableReadNode") &&
      recv.name === "routes"
    ) {
      return true;
    }
    if (recvType === "InstanceVariableReadNode" && recv.name === "@routes") {
      return true;
    }
  }
  return false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function containsHeredoc(rootNode: any, ctx: LintContext): boolean {
  if (!rootNode) return false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const stack: any[] = [rootNode];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) continue;
    const type = cur.constructor?.name;
    if (HEREDOC_NODE_TYPES.has(type) && cur.openingLoc) {
      const opening = ctx.nodeText({ location: cur.openingLoc });
      if (opening.startsWith("<<")) {
        return true;
      }
    }
    if (typeof cur.compactChildNodes === "function") {
      const children = cur.compactChildNodes();
      for (let i = children.length - 1; i >= 0; i--) {
        if (children[i]) {
          stack.push(children[i]);
        }
      }
    }
  }
  return false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatHashAsValue(hashNode: any, rawText: string): string {
  const trimmed = rawText.trim();
  if (hashNode.constructor?.name === "KeywordHashNode") {
    return `{ ${trimmed} }`;
  }
  return trimmed;
}

export const httpPositionalArgumentsRule: LintRule = {
  code: "Rails/HttpPositionalArguments",
  docSlug: "rails/http_positional_arguments",
  description:
    "Flags Rails 4-style positional hash arguments in controller/request test HTTP helpers (`get`, `post`, etc.) on Rails 5.0+.",
  defaultSeverity: DiagnosticSeverity.Warning,
  minRailsVersion: 5.0,
  defaultInclude: ["spec/**/*", "test/**/*"],
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.receiver !== null) return;
    if (!HTTP_TEST_HELPERS.has(node.name)) return;
    if (node.block?.constructor?.name === "BlockNode") return;

    const args = node.arguments_?.arguments_;
    if (!Array.isArray(args) || args.length < 2) return;

    if (isRoutingContext(ctx.ancestors, ctx.relativePath)) return;

    const secondArg = args[1];
    if (!isHashLikeNode(secondArg)) return;

    const secondInfo = inspectHashKeys(secondArg);

    // Already using Rails 5+ keyword arguments only when EVERY key is a valid Rails 5 kwarg
    const allRails5Kwargs =
      secondInfo.elementCount > 0 &&
      !secondInfo.hasSplat &&
      !secondInfo.hasDynamicKey &&
      secondInfo.keys.every((k) => RAILS_5_KEYWORD_ARGS.has(k));
    if (allRails5Kwargs) {
      return;
    }

    // Routing DSL calls (`get '/test', to: 'admin#test'`, `post :activate, on: :member`)
    if (secondInfo.keys.some((k) => ROUTING_DSL_KEYS.has(k))) {
      return;
    }

    const hasArgSplat = args.some(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (arg: any) =>
        arg?.constructor?.name === "SplatNode" ||
        arg?.constructor?.name === "BlockArgumentNode"
    );

    const secondHasSomeRails5Kwargs = secondInfo.keys.some((k) =>
      RAILS_5_KEYWORD_ARGS.has(k)
    );
    const isMixedKeywordHash =
      secondArg.constructor?.name === "KeywordHashNode" &&
      secondHasSomeRails5Kwargs;

    let fix: FixEdit | undefined;

    if (
      !hasArgSplat &&
      !secondInfo.hasSplat &&
      !isMixedKeywordHash &&
      !containsHeredoc(secondArg, ctx)
    ) {
      if (args.length === 2) {
        const paramsText = formatHashAsValue(secondArg, ctx.nodeText(secondArg));
        fix = {
          startOffset: secondArg.location.startOffset,
          endOffset:
            secondArg.location.startOffset + secondArg.location.length,
          newText: `params: ${paramsText}`,
          safe: true,
        };
      } else if (
        args.length === 3 &&
        REQUEST_OR_INTEGRATION_PATH_RE.test(ctx.relativePath) &&
        args[0]?.constructor?.name !== "SymbolNode"
      ) {
        // Only auto-rewrite 3rd positional arg to `headers:` in request/integration specs
        // (in controller/functional tests, the 3rd arg was `session`, NOT `headers`).
        const thirdArg = args[2];
        if (isHashLikeNode(thirdArg) && !containsHeredoc(thirdArg, ctx)) {
          const thirdInfo = inspectHashKeys(thirdArg);
          const thirdHasRails5Kwarg = thirdInfo.keys.some((k) =>
            RAILS_5_KEYWORD_ARGS.has(k)
          );
          if (!thirdInfo.hasSplat && !thirdHasRails5Kwarg) {
            const betweenStart =
              secondArg.location.startOffset + secondArg.location.length;
            const betweenLen = Math.max(
              0,
              thirdArg.location.startOffset - betweenStart
            );
            const betweenText = ctx.nodeText({
              location: { startOffset: betweenStart, length: betweenLen },
            });
            if (/^\s*,\s*$/.test(betweenText)) {
              const paramsText = formatHashAsValue(
                secondArg,
                ctx.nodeText(secondArg)
              );
              const headersText = formatHashAsValue(
                thirdArg,
                ctx.nodeText(thirdArg)
              );
              fix = {
                startOffset: secondArg.location.startOffset,
                endOffset:
                  thirdArg.location.startOffset + thirdArg.location.length,
                newText: `params: ${paramsText}, headers: ${headersText}`,
                safe: true,
              };
            }
          }
        }
      }
    }

    ctx.report({
      code: this.code,
      message: `Use keyword arguments instead of positional arguments for HTTP test helper \`${node.name}\` on Rails 5.0+ (e.g., \`${node.name} :action, params: { ... }\`).`,
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
      fix,
    });
  },
};
