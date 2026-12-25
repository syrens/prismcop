import { DiagnosticSeverity } from "vscode-languageserver/node";
import { isRailsContext } from "../../config.js";
import type { LintRule } from "../../types.js";

export const strongParametersExpectRule: LintRule = {
  code: "Rails/StrongParametersExpect",
  description:
    "Flags `params.require(:key).permit(...)` in Rails 8+ in favor of type-safe `params.expect(key: [...])`.",
  defaultSeverity: DiagnosticSeverity.Information,
  docSlug: "rails/strong_parameters_expect",
  minRailsVersion: { major: 8, minor: 0 },
  nodeTypes: ["CallNode"],
  check(node, ctx) {
    if (!isRailsContext(ctx)) return;
    if (node.name !== "permit") return;
    if (node.block !== null || !node.receiver) return;

    // Skip `&.permit(...)`
    if (
      node.callOperatorLoc &&
      ctx.nodeText({ location: node.callOperatorLoc }) === "&."
    ) {
      return;
    }

    const permitArgs = node.arguments_?.arguments_;
    if (!Array.isArray(permitArgs) || permitArgs.length === 0) return;

    const req = node.receiver;
    if (req.constructor?.name !== "CallNode" || req.name !== "require") {
      return;
    }

    // Skip `&.require(...)`
    if (
      req.callOperatorLoc &&
      ctx.nodeText({ location: req.callOperatorLoc }) === "&."
    ) {
      return;
    }

    const reqArgs = req.arguments_?.arguments_;
    if (!Array.isArray(reqArgs) || reqArgs.length !== 1) return;

    const keyNode = reqArgs[0];
    const keyType = keyNode?.constructor?.name;
    if (keyType !== "SymbolNode" && keyType !== "StringNode") return;
    const keyName =
      typeof keyNode.unescaped?.value === "string"
        ? keyNode.unescaped.value
        : "";
    if (!keyName) return;

    const paramsCall = req.receiver;
    if (
      !paramsCall ||
      paramsCall.constructor?.name !== "CallNode" ||
      paramsCall.name !== "params"
    ) {
      return;
    }
    if (
      paramsCall.receiver !== null &&
      paramsCall.receiver?.constructor?.name !== "SelfNode"
    ) {
      return;
    }
    if (
      paramsCall.arguments_ !== null ||
      paramsCall.block !== null ||
      (paramsCall.callOperatorLoc &&
        ctx.nodeText({ location: paramsCall.callOperatorLoc }) === "&.")
    ) {
      return;
    }

    const startOffset = paramsCall.location.startOffset;
    const endOffset = node.location.startOffset + node.location.length;

    ctx.report({
      code: this.code,
      message: `Prefer \`params.expect(${keyName}: [...])\` over \`params.require(:${keyName}).permit(...)\` in Rails 8+ for stricter type-safe parameter filtering.`,
      severity: this.defaultSeverity,
      startOffset,
      length: endOffset - startOffset,
    });
  },
};
