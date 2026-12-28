import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

const AMBIGUOUS_RHS_BYTES = new Map<number, string>([
  [0x2d, "-"], // -
  [0x2b, "+"], // +
  [0x2a, "*"], // *
  [0x21, "!"], // !
]);

const COMPARISON_METHODS = new Set([
  "==",
  "!=",
  "===",
  "<=",
  ">=",
  "<=>",
  "=~",
  "!~",
]);

export const ambiguousAssignmentRule: LintRule = {
  code: "Lint/AmbiguousAssignment",
  description:
    "Flags ambiguous assignments (`=-`, `=+`, `=*`, `=!`) with zero whitespace after `=`.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/ambiguous_assignment",
  nodeTypes: [
    "LocalVariableWriteNode",
    "InstanceVariableWriteNode",
    "ClassVariableWriteNode",
    "GlobalVariableWriteNode",
    "ConstantWriteNode",
    "ConstantPathWriteNode",
    "CallNode",
  ],
  check(node, ctx) {
    const type = node.constructor.name;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let eqLoc: any = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let rhs: any = null;

    if (type === "CallNode") {
      const name = typeof node.name === "string" ? node.name : "";
      if (!name.endsWith("=") || COMPARISON_METHODS.has(name)) return;
      if (!node.equalLoc) return;
      const args = node.arguments_?.arguments_;
      if (!Array.isArray(args)) return;
      if (name === "[]=") {
        if (args.length < 2) return;
        eqLoc = node.equalLoc;
        rhs = args[args.length - 1];
      } else {
        if (args.length !== 1 || node.openingLoc) return;
        eqLoc = node.equalLoc;
        rhs = args[0];
      }
    } else {
      eqLoc = node.operatorLoc;
      rhs = node.value;
    }

    if (!eqLoc || !rhs?.location) return;
    if (ctx.nodeText({ location: eqLoc }) !== "=") return;

    const eqEnd = eqLoc.startOffset + eqLoc.length;
    const rhsStart = rhs.location.startOffset;
    // Skip symmetric compact assignments with no space on either side (`x=-1`, `a.b=-1`, `a[:k]=-1`)
    const prevByte =
      eqLoc.startOffset > 0 ? ctx.buffer[eqLoc.startOffset - 1] : undefined;
    const hasSpaceBefore = prevByte === 0x20 || prevByte === 0x09;
    if (!hasSpaceBefore) return;
    // Require zero whitespace immediately after `=`
    if (eqEnd !== rhsStart) return;
    // Skip stabby lambda literals (`x =-> { 1 }`, `a.b =->(x) { x }`)
    if (rhs.constructor?.name === "LambdaNode") return;

    const op = AMBIGUOUS_RHS_BYTES.get(ctx.buffer[rhsStart] ?? -1);
    if (!op) return;

    ctx.report({
      code: this.code,
      message: `Ambiguous assignment \`=${op}\` — add a space after \`=\` (e.g., \`= ${op}...\`) or use compound assignment (\`${op}=\`).`,
      severity: this.defaultSeverity,
      startOffset: eqLoc.startOffset,
      length: eqLoc.length + 1,
    });
  },
};
