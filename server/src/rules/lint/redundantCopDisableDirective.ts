import { DiagnosticSeverity } from "vscode-languageserver/node";
import type { LintRule } from "../../types.js";

/**
 * Post-walk metadata rule enforced directly by `LintEngine` in `server/src/engine.ts`
 * using per-directive-instance `usedTokens` tracking in `server/src/directives.ts`.
 */
export const redundantCopDisableDirectiveRule: LintRule = {
  code: "Lint/RedundantCopDisableDirective",
  description:
    "Flags unnecessary `# rubocop:disable` / `# prismcop:disable` (and `todo`) directives that suppressed no active offense.",
  defaultSeverity: DiagnosticSeverity.Warning,
  docSlug: "lint/redundant_cop_disable_directive",
  nodeTypes: [],
  check() {
    // Executed strictly post-walk in `LintEngine.lintWithAst`.
  },
};
