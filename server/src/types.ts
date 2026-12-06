import type { Node } from "@ruby/prism";
import type { DiagnosticSeverity } from "vscode-languageserver/node";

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

export interface LintContext {
  source: string;
  buffer: Buffer;
  filePath: string;
  relativePath: string;
  workspaceRoot?: string;
  targetRubyVersion: number; // e.g., 2.1, 2.6, 3.0, 3.2, 3.4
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
  minRubyVersion?: number;
  maxRubyVersion?: number;
  nodeTypes: string[]; // Prism AST node names, e.g., ["CallNode"]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  check: (node: any, context: LintContext) => void;
}

export interface WorkspaceConfig {
  targetRubyVersion: number;
  excludePatterns: string[];
  excludeRegexps?: RegExp[];
  disabledRules: Set<string>;
  enabledRules?: Set<string>;
  severityOverrides: Map<string, DiagnosticSeverity>;
  copExcludePatterns?: Map<string, string[]>;
  copIncludePatterns?: Map<string, string[]>;
  copOptions?: Map<string, Record<string, unknown>>;
  configDir?: string;
}
