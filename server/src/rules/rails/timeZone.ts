import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractTopLevelConstant(receiver: any): string | null {
  if (!receiver) return null;
  const type = receiver.constructor?.name;
  if (type === "ConstantReadNode" && typeof receiver.name === "string") {
    return receiver.name;
  }
  if (
    type === "ConstantPathNode" &&
    receiver.parent === null &&
    typeof receiver.name === "string"
  ) {
    return receiver.name;
  }
  return null;
}

export const timeZoneRule: LintRule = {
  code: "Rails/TimeZone",
  description:
    "Flags `Time.now`, `Date.today`, and `Time.parse(...)` in favor of `Time.current`, `Date.current`, and `Time.zone.parse(...)`.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "rails/time_zone",
  defaultExclude: [
    "Gemfile",
    "*.gemspec",
    "Rakefile",
    "bin/**/*",
    "db/migrate/**/*",
  ],
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (!node.messageLoc) return;
    const constName = extractTopLevelConstant(node.receiver);
    if (!constName) return;

    if (
      constName === "Time" &&
      node.name === "now" &&
      node.arguments_ === null &&
      node.block === null
    ) {
      ctx.report({
        code: this.code,
        message:
          "Use `Time.current` instead of `Time.now` so timestamps respect `Time.zone` instead of the server's local clock.",
        severity: this.defaultSeverity,
        startOffset: node.location.startOffset,
        length: node.location.length,
        fix: {
          startOffset: node.messageLoc.startOffset,
          endOffset: node.messageLoc.startOffset + node.messageLoc.length,
          newText: "current",
          safe: true,
        },
      });
      return;
    }

    if (
      constName === "Date" &&
      node.name === "today" &&
      node.arguments_ === null &&
      node.block === null
    ) {
      ctx.report({
        code: this.code,
        message:
          "Use `Date.current` instead of `Date.today` so timestamps respect `Time.zone` instead of the server's local clock.",
        severity: this.defaultSeverity,
        startOffset: node.location.startOffset,
        length: node.location.length,
        fix: {
          startOffset: node.messageLoc.startOffset,
          endOffset: node.messageLoc.startOffset + node.messageLoc.length,
          newText: "current",
          safe: true,
        },
      });
      return;
    }

    if (
      constName === "Time" &&
      node.name === "parse" &&
      node.arguments_ !== null &&
      node.block === null
    ) {
      ctx.report({
        code: this.code,
        message:
          "Use `Time.zone.parse` instead of `Time.parse` so timestamps respect `Time.zone` instead of the server's local clock.",
        severity: this.defaultSeverity,
        startOffset: node.location.startOffset,
        length: node.location.length,
        fix: {
          startOffset: node.messageLoc.startOffset,
          endOffset: node.messageLoc.startOffset + node.messageLoc.length,
          newText: "zone.parse",
          safe: true,
        },
      });
    }
  },
};
