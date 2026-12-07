import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isEnvConstant(receiver: any): boolean {
  if (!receiver) return false;
  const type = receiver.constructor?.name;
  if (type === "ConstantReadNode" && receiver.name === "ENV") return true;
  if (
    type === "ConstantPathNode" &&
    receiver.parent === null &&
    receiver.name === "ENV"
  ) {
    return true;
  }
  return false;
}

export const environmentVariableAccessRule: LintRule = {
  code: "Rails/EnvironmentVariableAccess",
  description:
    "Flags direct `ENV['KEY']` and `ENV.fetch(...)` access inside application runtime layers.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "rails/environment_variable_access",
  defaultInclude: [
    "app/models/**/*.rb",
    "app/controllers/**/*.rb",
    "app/services/**/*.rb",
    "app/jobs/**/*.rb",
  ],
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (node.name !== "[]" && node.name !== "fetch") return;
    if (!isEnvConstant(node.receiver)) return;

    ctx.report({
      code: this.code,
      message:
        "Avoid reading `ENV` directly in app code; centralize configuration in `Rails.application.credentials` or `config/initializers/`.",
      severity: this.defaultSeverity,
      startOffset: node.location.startOffset,
      length: node.location.length,
    });
  },
};
