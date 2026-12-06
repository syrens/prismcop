import type { CliOffense, CliRunReport, CliSeverity } from "../types.js";

const ANSI = {
  reset: "\x1b[0m",
  cyan: "\x1b[36m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  dim: "\x1b[2m",
};

function colorize(text: string, code: string, enabled: boolean): string {
  return enabled ? `${code}${text}${ANSI.reset}` : text;
}

function severityLetter(severity: CliSeverity): "E" | "W" | "C" {
  switch (severity) {
    case "error":
      return "E";
    case "warning":
      return "W";
    case "convention":
      return "C";
  }
}

function severityColor(severity: CliSeverity): string {
  switch (severity) {
    case "error":
      return ANSI.red;
    case "warning":
      return ANSI.yellow;
    case "convention":
      return ANSI.cyan;
  }
}

function buildCaretLine(offense: CliOffense, useColor: boolean): string {
  const startCol = Math.max(1, offense.location.start_column);
  const lineLen = offense.sourceLine.length;

  let caretLen: number;
  if (offense.location.last_line > offense.location.start_line) {
    caretLen = Math.max(1, lineLen - (startCol - 1));
  } else {
    caretLen = Math.max(1, offense.location.last_column - startCol);
    if (lineLen > 0) {
      caretLen = Math.min(caretLen, Math.max(1, lineLen - (startCol - 1)));
    }
  }

  const padding = offense.sourceLine
    .slice(0, startCol - 1)
    .replace(/[^\t]/g, " ");
  const carets = "^".repeat(caretLen);
  return `${padding}${colorize(carets, severityColor(offense.severity), useColor)}`;
}

function fileProgressChar(offenses: readonly CliOffense[], useColor: boolean): string {
  const active = offenses.filter((o) => !o.corrected);
  if (active.length === 0) {
    return colorize(".", ANSI.green, useColor);
  }
  if (active.some((o) => o.severity === "error")) {
    return colorize("E", ANSI.red, useColor);
  }
  if (active.some((o) => o.severity === "warning")) {
    return colorize("W", ANSI.yellow, useColor);
  }
  return colorize("C", ANSI.cyan, useColor);
}

export function formatText(report: CliRunReport, useColor: boolean): string {
  const lines: string[] = [];
  const fileCount = report.files.length;
  lines.push(`Inspecting ${fileCount} ${fileCount === 1 ? "file" : "files"}`);

  const progress = report.files
    .map((f) => fileProgressChar(f.offenses, useColor))
    .join("");
  lines.push(progress);
  lines.push("");

  const allUnfixed: Array<{ path: string; offense: CliOffense }> = [];
  for (const file of report.files) {
    for (const offense of file.offenses) {
      if (!offense.corrected) {
        allUnfixed.push({ path: file.path, offense });
      }
    }
  }

  if (allUnfixed.length > 0) {
    lines.push("Offenses:");
    lines.push("");

    for (const { path: filePath, offense } of allUnfixed) {
      const badge = colorize(
        severityLetter(offense.severity),
        severityColor(offense.severity),
        useColor
      );
      const pathStr = colorize(filePath, ANSI.cyan, useColor);
      const locStr = `${offense.location.start_line}:${offense.location.start_column}`;
      const correctableTag = offense.correctable ? "[Correctable] " : "";
      lines.push(
        `${pathStr}:${locStr}: ${badge}: ${correctableTag}${offense.cop_name}: ${offense.message}`
      );
      lines.push(offense.sourceLine);
      lines.push(buildCaretLine(offense, useColor));
      lines.push("");
    }
  }

  const totalOffenses = allUnfixed.length;
  const correctableCount = allUnfixed.filter((x) => x.offense.correctable).length;
  const summaryParts = [
    `${fileCount} ${fileCount === 1 ? "file" : "files"} inspected`,
    `${totalOffenses} ${totalOffenses === 1 ? "offense" : "offenses"} detected`,
  ];
  if (report.correctedCount > 0) {
    summaryParts.push(
      `${report.correctedCount} ${report.correctedCount === 1 ? "offense" : "offenses"} corrected`
    );
  }
  if (correctableCount > 0) {
    summaryParts.push(
      `${correctableCount} ${correctableCount === 1 ? "offense" : "offenses"} autocorrectable`
    );
  }
  lines.push(summaryParts.join(", "));
  return lines.join("\n") + "\n";
}
