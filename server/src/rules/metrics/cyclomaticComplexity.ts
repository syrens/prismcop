import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const DEFAULT_MAX_COMPLEXITY = 10;

const SCOPE_BOUNDARY_NODES = new Set([
  "DefNode",
  "ClassNode",
  "ModuleNode",
  "SingletonClassNode",
]);

const DECISION_POINT_NODES = new Set([
  "IfNode",
  "UnlessNode",
  "WhileNode",
  "UntilNode",
  "ForNode",
  "WhenNode",
  "InNode",
  "RescueNode",
  "RescueModifierNode",
  "AndNode",
  "OrNode",
]);

function countDecisionPoints(body: Node | null | undefined): number {
  if (!body) return 0;
  let points = 0;
  const stack: Node[] = [body];

  while (stack.length > 0) {
    const cur = stack.pop()!;
    const type = cur.constructor.name;
    if (SCOPE_BOUNDARY_NODES.has(type)) {
      continue;
    }
    if (DECISION_POINT_NODES.has(type)) {
      points++;
    }
    const children = cur.compactChildNodes();
    for (let i = children.length - 1; i >= 0; i--) {
      if (children[i]) stack.push(children[i]!);
    }
  }

  return points;
}

export const cyclomaticComplexityRule: LintRule = {
  code: "Metrics/CyclomaticComplexity",
  description:
    "Flags methods whose cyclomatic complexity (`1 + decision points`) exceeds the configured `Max` (default `10`).",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "metrics/cyclomatic_complexity",
  nodeTypes: ["DefNode"],
  check(node, ctx) {
    if (!node.body) return;

    const rawMax = ctx.copOptions?.(this.code)?.["Max"];
    const max =
      typeof rawMax === "number" && Number.isFinite(rawMax)
        ? rawMax
        : DEFAULT_MAX_COMPLEXITY;

    const complexity = 1 + countDecisionPoints(node.body);
    if (complexity <= max) return;

    const startOffset =
      node.defKeywordLoc?.startOffset ?? node.location.startOffset;
    const endOffset = node.nameLoc
      ? node.nameLoc.startOffset + node.nameLoc.length
      : startOffset + (node.defKeywordLoc?.length ?? node.location.length);

    ctx.report({
      code: this.code,
      message: `Cyclomatic complexity for \`${node.name}\` is too high. [${complexity}/${max}]`,
      severity: this.defaultSeverity,
      startOffset,
      length: Math.max(1, endOffset - startOffset),
    });
  },
};
