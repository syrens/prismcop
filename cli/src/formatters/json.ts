import type { CliRunReport } from "../types.js";

export function formatJson(report: CliRunReport): string {
  let offenseCount = 0;
  const files = report.files.map((file) => {
    const offenses = file.offenses.map((o) => {
      if (!o.corrected) offenseCount++;
      return {
        severity: o.severity,
        message: o.message,
        cop_name: o.cop_name,
        corrected: o.corrected,
        correctable: o.correctable,
        location: o.location,
      };
    });
    return {
      path: file.path,
      offenses,
    };
  });

  const payload = {
    metadata: {
      prismcop_version: report.prismcopVersion,
      target_ruby_version: report.targetRubyVersion,
    },
    files,
    summary: {
      offense_count: offenseCount,
      corrected_count: report.correctedCount,
      target_file_count: report.files.length,
      inspected_file_count: report.files.length,
    },
  };

  return JSON.stringify(payload, null, 2) + "\n";
}
