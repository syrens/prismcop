import type { Node } from "@ruby/prism";
import type { DiagnosticSeverity } from "vscode-languageserver/node";

export interface RubyVersion {
  major: number;
  minor: number;
}

export interface RailsVersion {
  major: number;
  minor: number;
}

export interface ByteSpan {
  startOffset: number;
  endOffset: number;
}

export interface FixEdit {
  startOffset: number; // UTF-8 byte offset
  endOffset: number; // UTF-8 byte offset
  newText: string;
  safe: boolean;
  /**
   * Optional AST rewrite span owning this edit, used to skip child AST fixes
   * when an ancestor node is also rewritten on the same pass.
   */
  nodeRange?: ByteSpan;
}

export interface LintOffense {
  code: string; // e.g. "Rails/SaveBang"
  message: string;
  severity: DiagnosticSeverity;
  startOffset: number;
  length: number;
  fix?: FixEdit;
}

export interface PrismCommentToken {
  location: { startOffset: number; length: number };
}

export interface LintContext {
  source: string;
  buffer: Buffer;
  comments?: readonly PrismCommentToken[];
  filePath: string;
  relativePath: string;
  workspaceRoot?: string;
  targetRubyVersion: number; // e.g., 2.1, 2.6, 3.0, 3.2, 3.4
  targetRubyVersionParts?: RubyVersion | null;
  targetRailsVersion?: number | null; // e.g., 3.2, 5.2, 7.1, 8.0
  targetRailsVersionParts?: RailsVersion | null;
  ancestors: readonly Node[];
  report: (offense: LintOffense) => void;
  nodeText: (node: {
    location: { startOffset: number; length: number };
  }) => string;
  copOptions?: (code: string) => Record<string, unknown> | undefined;
}

export interface LintRule {
  code: string;
  description: string;
  defaultSeverity: DiagnosticSeverity;
  docSlug?: string;
  minRubyVersion?: number | RubyVersion;
  maxRubyVersion?: number | RubyVersion;
  minRailsVersion?: number | RailsVersion;
  maxRailsVersion?: number | RailsVersion;
  defaultInclude?: readonly string[];
  defaultExclude?: readonly string[];
  nodeTypes: string[]; // Prism AST node names, e.g., ["CallNode"]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  check: (node: any, context: LintContext) => void;
}

export interface WorkspaceConfig {
  targetRubyVersion: number;
  targetRubyVersionParts?: RubyVersion | null;
  targetRubyVersionSource?: string;
  targetRailsVersion?: number | null;
  targetRailsVersionParts?: RailsVersion | null;
  targetRailsVersionSource?: string;
  excludePatterns: string[];
  excludeRegexps?: RegExp[];
  disabledRules: Set<string>;
  enabledRules?: Set<string>;
  severityOverrides: Map<string, DiagnosticSeverity>;
  copExcludePatterns?: Map<string, string[]>;
  copIncludePatterns?: Map<string, string[]>;
  copOptions?: Map<string, Record<string, unknown>>;
  configDir?: string;
  configFile?: string | null;
  loadedConfigFiles?: string[];
  loadedConfigPaths?: ReadonlySet<string>;
  lintMode?: boolean;
}
