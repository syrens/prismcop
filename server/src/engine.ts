import path from "node:path";
import type { Node } from "@ruby/prism";
import { DiagnosticSeverity } from "vscode-languageserver/node";
import {
  compareRailsVersions,
  compareRubyVersions,
  computeRelativePath,
  DEFAULT_TARGET_RUBY_VERSION_PARTS,
  isNonRubyTemplateFile,
  isRuleExcludedForFile,
  isWindowsDrivePath,
  normalizePosixPath,
  parseRailsVersion,
  parseRubyVersionParts,
} from "./config.js";
import { parseDirectives } from "./directives.js";
import {
  parseRuby,
  parseRubySync,
  type ParsedRubyDocument,
} from "./parser.js";
import type {
  LintContext,
  LintOffense,
  LintRule,
  WorkspaceConfig,
} from "./types.js";

export interface LintResult {
  offenses: LintOffense[];
  parsed: ParsedRubyDocument;
}

export interface LintEngineOptions {
  onRuleError?: (ruleCode: string, error: unknown) => void;
  /**
   * Cop codes or department names explicitly forced via CLI `--only`,
   * bypassing `minRubyVersion`, `maxRubyVersion`, and `minRailsVersion` gates.
   */
  forcedRules?: ReadonlySet<string>;
}

function getDepartment(code: string): string {
  const slashIdx = code.indexOf("/");
  return slashIdx >= 0 ? code.slice(0, slashIdx) : code;
}

/**
 * Checks whether a rule is active for a given target Ruby/Rails version and config
 * (including department-level `Enabled: false`, `lintMode`, and explicit `--only` overrides).
 */
export function isRuleActive(
  rule: LintRule,
  config: WorkspaceConfig,
  forcedRules?: ReadonlySet<string>
): boolean {
  const department = getDepartment(rule.code);
  const isForced =
    forcedRules !== undefined &&
    (forcedRules.has(rule.code) || forcedRules.has(department));

  if (config.lintMode && department !== "Lint" && department !== "Security") {
    return false;
  }
  if (config.disabledRules.has(rule.code)) {
    return false;
  }
  if (
    config.disabledRules.has(department) &&
    !config.enabledRules?.has(rule.code)
  ) {
    return false;
  }
  if (!isForced) {
    const effectiveRubyVersion =
      config.targetRubyVersionParts !== undefined
        ? config.targetRubyVersionParts
        : parseRubyVersionParts(config.targetRubyVersion);
    if (rule.minRubyVersion !== undefined && effectiveRubyVersion !== null) {
      const minRuby = parseRubyVersionParts(rule.minRubyVersion);
      if (minRuby && compareRubyVersions(effectiveRubyVersion, minRuby) < 0) {
        return false;
      }
    }
    if (rule.maxRubyVersion !== undefined) {
      const maxRuby = parseRubyVersionParts(rule.maxRubyVersion);
      const rubyForMax = effectiveRubyVersion ?? DEFAULT_TARGET_RUBY_VERSION_PARTS;
      if (maxRuby && compareRubyVersions(rubyForMax, maxRuby) > 0) {
        return false;
      }
    }
    const effectiveRailsVersion =
      config.targetRailsVersionParts !== undefined
        ? config.targetRailsVersionParts
        : parseRailsVersion(config.targetRailsVersion);
    if (effectiveRailsVersion !== null) {
      if (rule.minRailsVersion !== undefined) {
        const minVer = parseRailsVersion(rule.minRailsVersion);
        if (minVer && compareRailsVersions(effectiveRailsVersion, minVer) < 0) {
          return false;
        }
      }
      if (rule.maxRailsVersion !== undefined) {
        const maxVer = parseRailsVersion(rule.maxRailsVersion);
        if (maxVer && compareRailsVersions(effectiveRailsVersion, maxVer) > 0) {
          return false;
        }
      }
    }
  }
  return true;
}

function resolveDocumentRelativePath(
  filePath: string,
  workspaceRoot: string | undefined,
  config: WorkspaceConfig
): string {
  const isAbs = path.isAbsolute(filePath) || isWindowsDrivePath(filePath);
  if (!isAbs) {
    return normalizePosixPath(filePath).replace(/^\.\//, "");
  }
  const baseRoot = config.configDir ?? workspaceRoot;
  if (baseRoot) {
    return computeRelativePath(baseRoot, filePath);
  }

  // When an absolute path is passed directly in tests without workspaceRoot,
  // detect standard Rails `app/<subdir>/...` layouts while avoiding treating a
  // root `/app/lib/...` container mount as Rails `app/`.
  const normalized = normalizePosixPath(filePath);
  const railsAppMatch = normalized.match(
    /(?:^|\/)(app\/(?:models|controllers|views|helpers|mailers|jobs|channels|services|serializers|presenters|decorators|validators|workers|graphql|policies|queries|forms|operations|components|assets|javascript)\/.*)$/
  );
  if (railsAppMatch?.[1]) {
    return railsAppMatch[1];
  }
  return path.posix.basename(normalized);
}

type WalkFrame =
  | { readonly enter: true; readonly node: Node }
  | { readonly enter: false };

/**
 * Single-pass AST linting engine.
 * Indexes rules by Prism node constructor name and walks `result.value` once
 * per document validation using an explicit heap stack (immune to stack overflow).
 */
export class LintEngine {
  private readonly rules: readonly LintRule[];
  private readonly onRuleError?: (ruleCode: string, error: unknown) => void;
  private readonly forcedRules?: ReadonlySet<string>;
  private readonly reportedRuleErrors = new Set<string>();

  constructor(rules: readonly LintRule[], options?: LintEngineOptions) {
    this.rules = rules;
    this.onRuleError = options?.onRuleError;
    this.forcedRules = options?.forcedRules;
  }

  /**
   * Parses and lints a Ruby source document in a single AST pass.
   */
  async lint(
    source: string,
    filePath: string,
    config: WorkspaceConfig,
    workspaceRoot?: string
  ): Promise<LintResult> {
    const parsed = await parseRuby(source, {
      targetRubyVersion: config.targetRubyVersion,
      filepath: filePath,
    });
    const offenses = this.lintParsed(parsed, filePath, config, workspaceRoot);
    return { offenses, parsed };
  }

  /**
   * Synchronously parses and lints a Ruby source document when WASM is already
   * initialized, returning null if WASM has not finished loading yet.
   */
  lintSync(
    source: string,
    filePath: string,
    config: WorkspaceConfig,
    workspaceRoot?: string
  ): LintResult | null {
    const parsed = parseRubySync(source, {
      targetRubyVersion: config.targetRubyVersion,
      filepath: filePath,
    });
    if (!parsed) return null;
    const offenses = this.lintParsed(parsed, filePath, config, workspaceRoot);
    return { offenses, parsed };
  }

  /**
   * Lints an already-parsed Ruby document in a single iterative AST pass.
   */
  lintParsed(
    parsed: ParsedRubyDocument,
    filePath: string,
    config: WorkspaceConfig,
    workspaceRoot?: string
  ): LintOffense[] {
    if (isNonRubyTemplateFile(filePath)) {
      return [];
    }

    const relativePath = resolveDocumentRelativePath(
      filePath,
      workspaceRoot,
      config
    );
    const rulesByNodeType = new Map<string, LintRule[]>();

    const activeRules: LintRule[] = [];
    for (const rule of this.rules) {
      if (!isRuleActive(rule, config, this.forcedRules)) continue;
      if (
        isRuleExcludedForFile(rule.code, relativePath, config, {
          defaultInclude: rule.defaultInclude,
          defaultExclude: rule.defaultExclude,
        })
      ) {
        continue;
      }
      activeRules.push(rule);

      for (const nodeType of rule.nodeTypes) {
        let list = rulesByNodeType.get(nodeType);
        if (!list) {
          list = [];
          rulesByNodeType.set(nodeType, list);
        }
        list.push(rule);
      }
    }

    const syntaxOffenses: LintOffense[] = parsed.result.errors.map((error) => ({
      code: "Lint/Syntax",
      message: error.message,
      severity: DiagnosticSeverity.Error,
      startOffset: error.location.startOffset,
      length: error.location.length,
    }));

    const redundantRule = activeRules.find(
      (r) => r.code === "Lint/RedundantCopDisableDirective"
    );

    if (rulesByNodeType.size === 0 && !redundantRule) {
      return syntaxOffenses;
    }

    const directives = parseDirectives(parsed.result.comments, parsed.mapper);
    const rawOffenses: LintOffense[] = [];
    const ancestors: Node[] = [];

    const effectiveRubyVersion =
      config.targetRubyVersionParts !== undefined
        ? config.targetRubyVersionParts
        : parseRubyVersionParts(config.targetRubyVersion);

    const effectiveRailsVersion =
      config.targetRailsVersionParts !== undefined
        ? config.targetRailsVersionParts
        : parseRailsVersion(config.targetRailsVersion);

    const context: LintContext = {
      source: parsed.source,
      buffer: parsed.buffer,
      comments: parsed.result.comments,
      filePath,
      relativePath,
      workspaceRoot,
      targetRubyVersion: config.targetRubyVersion,
      targetRubyVersionParts: effectiveRubyVersion,
      targetRailsVersion: config.targetRailsVersion,
      targetRailsVersionParts: effectiveRailsVersion,
      ancestors,
      report: (offense: LintOffense) => {
        const department = getDepartment(offense.code);
        const overrideSeverity =
          config.severityOverrides.get(offense.code) ??
          config.severityOverrides.get(department);

        let fix = offense.fix;
        if (fix && !fix.nodeRange) {
          const offenseEnd = offense.startOffset + offense.length;
          fix = {
            ...fix,
            nodeRange: {
              startOffset: Math.min(offense.startOffset, fix.startOffset),
              endOffset: Math.max(offenseEnd, fix.endOffset),
            },
          };
        }

        rawOffenses.push({
          ...offense,
          severity: overrideSeverity ?? offense.severity,
          ...(fix ? { fix } : {}),
        });
      },
      nodeText: (node) =>
        parsed.mapper.sliceBytes(node.location.startOffset, node.location.length),
      copOptions: (code) => config.copOptions?.get(code),
    };

    // Single-pass iterative pre-order walk over the Prism AST with ancestor tracking
    const stack: WalkFrame[] = [{ enter: true, node: parsed.result.value }];

    while (stack.length > 0) {
      const frame = stack.pop()!;
      if (!frame.enter) {
        ancestors.pop();
        continue;
      }

      const node = frame.node;
      const nodeType = node.constructor.name;
      const subscribed = rulesByNodeType.get(nodeType);
      if (subscribed) {
        for (const rule of subscribed) {
          try {
            rule.check(node, context);
          } catch (err) {
            if (!this.reportedRuleErrors.has(rule.code)) {
              this.reportedRuleErrors.add(rule.code);
              this.onRuleError?.(rule.code, err);
            }
          }
        }
      }

      const children = node.compactChildNodes();
      if (children.length > 0) {
        ancestors.push(node);
        stack.push({ enter: false });
        for (let i = children.length - 1; i >= 0; i--) {
          const child = children[i];
          if (child) {
            stack.push({ enter: true, node: child });
          }
        }
      }
    }

    // Filter out offenses suppressed by inline `# rubocop:disable` / `# prismcop:disable` directives
    const ruleOffenses = rawOffenses.filter((offense) => {
      const startLine = parsed.mapper.byteOffsetToPosition(
        offense.startOffset
      ).line;
      return !directives.isDisabled(offense.code, startLine);
    });

    // Post-walk check for `Lint/RedundantCopDisableDirective` (strictly after all other rules)
    if (redundantRule) {
      const knownCops = new Set<string>(this.rules.map((r) => r.code));
      knownCops.add("Lint/Syntax");
      const knownDepts = new Set<string>(
        [...knownCops].map((c) => getDepartment(c))
      );

      const activeCops = new Set<string>();
      const activeDepts = new Set<string>();
      for (const r of activeRules) {
        if (r.code === "Lint/RedundantCopDisableDirective") continue;
        activeCops.add(r.code);
        activeDepts.add(getDepartment(r.code));
      }
      activeCops.add("Lint/Syntax");
      activeDepts.add("Lint");

      const redundantSeverity =
        config.severityOverrides.get(redundantRule.code) ??
        config.severityOverrides.get("Lint") ??
        redundantRule.defaultSeverity;

      for (const entry of directives.disableDirectives) {
        if (directives.isRedundantDirectiveDisabled(entry.line)) continue;
        for (const token of entry.cops) {
          if (token === "Lint/RedundantCopDisableDirective") {
            // Never self-report or loop on explicit disables of this cop
            continue;
          }

          let shouldCheck = false;
          if (token === "all") {
            shouldCheck = activeCops.size > 0;
          } else if (token.includes("/")) {
            shouldCheck = knownCops.has(token) && activeCops.has(token);
          } else {
            shouldCheck = knownDepts.has(token) && activeDepts.has(token);
          }

          if (!shouldCheck) continue;

          const wasUsed =
            token === "all"
              ? entry.usedTokens.size > 0
              : entry.usedTokens.has(token);
          if (!wasUsed) {
            ruleOffenses.push({
              code: redundantRule.code,
              message: `Unnecessary disabling of \`${token}\` — no matching offense was suppressed; remove the redundant directive.`,
              severity: redundantSeverity,
              startOffset: entry.startOffset,
              length: entry.length,
            });
          }
        }
      }
    }

    return [...syntaxOffenses, ...ruleOffenses];
  }
}
