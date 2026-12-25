import { DiagnosticSeverity } from "vscode-languageserver/node";

export type CliSeverity = "error" | "warning" | "convention";

export type CliFormat = "text" | "json" | "github" | "sarif" | "compact";

export interface CliOffenseLocation {
  start_line: number; // 1-based
  start_column: number; // 1-based
  last_line: number; // 1-based
  last_column: number; // 1-based
}

export interface CliOffense {
  severity: CliSeverity;
  message: string;
  cop_name: string;
  corrected: boolean;
  correctable: boolean;
  location: CliOffenseLocation;
  sourceLine: string;
}

export interface CliFileReport {
  path: string;
  offenses: CliOffense[];
}

export interface CliRunReport {
  prismcopVersion: string;
  targetRubyVersion: number;
  files: CliFileReport[];
  correctedCount: number;
}

export function diagnosticSeverityToCli(
  severity: DiagnosticSeverity
): CliSeverity {
  switch (severity) {
    case DiagnosticSeverity.Error:
      return "error";
    case DiagnosticSeverity.Warning:
      return "warning";
    default:
      return "convention";
  }
}

export function severityRank(severity: CliSeverity): number {
  switch (severity) {
    case "error":
      return 3;
    case "warning":
      return 2;
    case "convention":
      return 1;
  }
}
