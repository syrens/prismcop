import { normalizePosixPath } from "../../../server/src/config.js";
import type { CliRunReport } from "../types.js";

function sanitizeSingleLine(value: string): string {
  return value.replace(/\r\n|\r|\n/g, " ").trim();
}

/**
 * Formats a PrismCop CLI run report as zero-ANSI single-line-per-offense output
 * optimized for coding-agent loops and editor problem matchers:
 * `<relativePath>:<line>:<col>: <severity>: [<ruleId>] <message>`
 * Emits 0 bytes when no uncorrected offenses remain.
 */
export function formatCompact(report: CliRunReport): string {
  const entries: Array<{
    path: string;
    line: number;
    col: number;
    ruleId: string;
    severity: string;
    message: string;
  }> = [];

  for (const file of report.files) {
    const cleanPath = normalizePosixPath(file.path).replace(/^\.\//, "");
    for (const offense of file.offenses) {
      if (offense.corrected) continue;
      entries.push({
        path: cleanPath,
        line: Math.max(1, offense.location.start_line),
        col: Math.max(1, offense.location.start_column),
        ruleId: offense.cop_name,
        severity: offense.severity,
        message: sanitizeSingleLine(offense.message),
      });
    }
  }

  if (entries.length === 0) {
    return "";
  }

  entries.sort((a, b) => {
    const pathCmp = a.path.localeCompare(b.path);
    if (pathCmp !== 0) return pathCmp;
    if (a.line !== b.line) return a.line - b.line;
    if (a.col !== b.col) return a.col - b.col;
    return a.ruleId.localeCompare(b.ruleId);
  });

  return (
    entries
      .map(
        (e) =>
          `${e.path}:${e.line}:${e.col}: ${e.severity}: [${e.ruleId}] ${e.message}`
      )
      .join("\n") + "\n"
  );
}
