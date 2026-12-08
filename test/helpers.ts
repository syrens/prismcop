import { DiagnosticSeverity } from "vscode-languageserver/node";
import { DEFAULT_TARGET_RUBY_VERSION } from "../server/src/config.js";
import { LintEngine, type LintResult } from "../server/src/engine.js";
import { applyFixes } from "../server/src/fixer.js";
import { ALL_RULES } from "../server/src/rules/index.js";
import type { FixEdit, LintRule, WorkspaceConfig } from "../server/src/types.js";

export interface LintSnippetOptions {
  rubyVersion?: number;
  railsVersion?: number;
  filePath?: string;
  workspaceRoot?: string;
  rules?: readonly LintRule[];
  config?: Partial<WorkspaceConfig>;
  safeOnly?: boolean;
}

/**
 * Convenience helper for running PrismCop rules against an inline Ruby snippet
 * in Vitest unit tests. Defaults to ALL_RULES when `rules` is omitted.
 */
export async function lintSnippet(
  code: string,
  options: LintSnippetOptions = {}
): Promise<LintResult> {
  const config: WorkspaceConfig = {
    targetRubyVersion:
      options.rubyVersion ??
      options.config?.targetRubyVersion ??
      DEFAULT_TARGET_RUBY_VERSION,
    targetRailsVersion:
      options.railsVersion ?? options.config?.targetRailsVersion,
    excludePatterns: options.config?.excludePatterns ?? [],
    excludeRegexps: options.config?.excludeRegexps,
    disabledRules: options.config?.disabledRules ?? new Set<string>(),
    enabledRules: options.config?.enabledRules,
    severityOverrides:
      options.config?.severityOverrides ?? new Map<string, DiagnosticSeverity>(),
    copExcludePatterns: options.config?.copExcludePatterns,
    copIncludePatterns: options.config?.copIncludePatterns,
    copOptions: options.config?.copOptions,
    configDir: options.config?.configDir,
  };

  const engine = new LintEngine(options.rules ?? ALL_RULES);
  return engine.lint(
    code,
    options.filePath ?? "app/models/example.rb",
    config,
    options.workspaceRoot
  );
}

/**
 * Runs `lintSnippet` and applies emitted quick-fixes (all fixes by default for
 * individual rule quick-fix tests, or only `safe: true` fixes when `safeOnly: true`).
 */
export async function autoFixSnippet(
  code: string,
  options: LintSnippetOptions = {}
): Promise<{ fixed: string; result: LintResult }> {
  const result = await lintSnippet(code, options);
  const fixes = result.offenses
    .map((o) => o.fix)
    .filter(
      (f): f is FixEdit =>
        f !== undefined && (!options.safeOnly || f.safe === true)
    );
  return {
    fixed: applyFixes(code, fixes),
    result,
  };
}

/**
 * Runs `lintSnippet` and applies only `safe: true` fixes (matching default `SourceFixAll`).
 */
export async function autoFixSafeSnippet(
  code: string,
  options: Omit<LintSnippetOptions, "safeOnly"> = {}
): Promise<{ fixed: string; result: LintResult }> {
  return autoFixSnippet(code, { ...options, safeOnly: true });
}
