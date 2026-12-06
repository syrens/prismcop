import type { CliRunReport, CliSeverity } from "../types.js";

function githubCommand(severity: CliSeverity): "error" | "warning" | "notice" {
  switch (severity) {
    case "error":
      return "error";
    case "warning":
      return "warning";
    case "convention":
      return "notice";
  }
}

function escapeGitHubData(value: string): string {
  return value
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

function escapeGitHubProperty(value: string): string {
  return escapeGitHubData(value)
    .replace(/:/g, "%3A")
    .replace(/,/g, "%2C");
}

export function formatGitHub(report: CliRunReport): string {
  const lines: string[] = [];

  for (const file of report.files) {
    for (const offense of file.offenses) {
      if (offense.corrected) continue;
      const cmd = githubCommand(offense.severity);
      const fileProp = escapeGitHubProperty(file.path);
      const titleProp = escapeGitHubProperty(offense.cop_name);
      const msg = escapeGitHubData(offense.message);
      lines.push(
        `::${cmd} file=${fileProp},line=${offense.location.start_line},col=${offense.location.start_column},title=${titleProp}::${msg}`
      );
    }
  }

  return lines.length > 0 ? lines.join("\n") + "\n" : "";
}
