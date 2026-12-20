import { DiagnosticSeverity } from "vscode-languageserver/node";
import { isRailsRouteFile } from "../../navigation/routesParser.js";
import type { LintRule } from "../../types.js";

const ROUTE_HTTP_VERBS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "match",
]);

export const multipleRoutePathsRule: LintRule = {
  code: "Rails/MultipleRoutePaths",
  description:
    "Flags Rails route declarations passing multiple paths in a single routing DSL call.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "rails/multiple_route_paths",
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (!isRailsRouteFile(ctx.relativePath)) return;
    if (node.receiver !== null) return;
    if (!ROUTE_HTTP_VERBS.has(node.name)) return;

    const args = node.arguments_?.arguments_;
    if (!Array.isArray(args) || args.length === 0) return;

    // Positional path arguments exclude trailing keyword/hash options and splats
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const positionalArgs = args.filter((arg: any) => {
      const t = arg?.constructor?.name;
      return (
        t !== "KeywordHashNode" &&
        t !== "HashNode" &&
        t !== "SplatNode" &&
        t !== "BlockArgumentNode" &&
        t !== "ForwardingArgumentsNode"
      );
    });

    if (positionalArgs.length === 0) return;

    const hasMultiplePositionalPaths = positionalArgs.length >= 2;
    const firstArg = positionalArgs[0];
    const hasArrayWithMultiplePaths =
      firstArg?.constructor?.name === "ArrayNode" &&
      Array.isArray(firstArg.elements) &&
      firstArg.elements.length >= 2;

    if (!hasMultiplePositionalPaths && !hasArrayWithMultiplePaths) return;

    ctx.report({
      code: this.code,
      message:
        "Avoid passing multiple paths to a single route call — define each route path on its own line for clearer helpers and routing.",
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
