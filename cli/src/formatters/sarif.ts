import { normalizePosixPath } from "../../../server/src/config.js";
import { ALL_RULES, getRuleDocUrl } from "../../../server/src/rules/index.js";
import type { CliRunReport, CliSeverity } from "../types.js";

export type SarifLevel = "error" | "warning" | "note";

interface SarifRuleDescriptor {
  id: string;
  shortDescription: { text: string };
  helpUri?: string;
  defaultConfiguration: { level: SarifLevel };
}

interface SarifResult {
  ruleId: string;
  level: SarifLevel;
  message: { text: string };
  locations: Array<{
    physicalLocation: {
      artifactLocation: { uri: string };
      region: {
        startLine: number;
        startColumn: number;
        endLine: number;
        endColumn: number;
      };
    };
  }>;
}

const RULE_MAP = new Map(ALL_RULES.map((r) => [r.code, r]));

function severityToSarifLevel(severity: CliSeverity): SarifLevel {
  switch (severity) {
    case "error":
      return "error";
    case "warning":
      return "warning";
    default:
      return "note";
  }
}

function diagnosticSeverityToSarifLevel(severity: number | undefined): SarifLevel {
  // LSP DiagnosticSeverity: 1 = Error, 2 = Warning, 3 = Information, 4 = Hint
  if (severity === 1) return "error";
  if (severity === 2) return "warning";
  return "note";
}

function encodeSarifArtifactUri(filePath: string): string {
  const posix = normalizePosixPath(filePath).replace(/^\.\//, "");
  return posix
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Formats a PrismCop CLI run report as deterministic SARIF 2.1.0 JSON suitable
 * for GitHub Code Scanning and automated PR annotations.
 */
export function formatSarif(report: CliRunReport): string {
  const triggeredRuleIds = new Set<string>();
  const results: SarifResult[] = [];

  for (const file of report.files) {
    const uri = encodeSarifArtifactUri(file.path);
    for (const offense of file.offenses) {
      if (offense.corrected) continue;
      triggeredRuleIds.add(offense.cop_name);

      const startLine = Math.max(1, offense.location.start_line);
      const startColumn = Math.max(1, offense.location.start_column);
      const endLine = Math.max(startLine, offense.location.last_line);
      const endColumn =
        endLine === startLine
          ? Math.max(startColumn, offense.location.last_column)
          : Math.max(1, offense.location.last_column);

      results.push({
        ruleId: offense.cop_name,
        level: severityToSarifLevel(offense.severity),
        message: { text: offense.message },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri },
              region: {
                startLine,
                startColumn,
                endLine,
                endColumn,
              },
            },
          },
        ],
      });
    }
  }

  results.sort((a, b) => {
    const locA = a.locations[0]!.physicalLocation;
    const locB = b.locations[0]!.physicalLocation;
    const uriCmp = locA.artifactLocation.uri.localeCompare(
      locB.artifactLocation.uri
    );
    if (uriCmp !== 0) return uriCmp;
    if (locA.region.startLine !== locB.region.startLine) {
      return locA.region.startLine - locB.region.startLine;
    }
    if (locA.region.startColumn !== locB.region.startColumn) {
      return locA.region.startColumn - locB.region.startColumn;
    }
    return a.ruleId.localeCompare(b.ruleId);
  });

  const sortedRuleIds = [...triggeredRuleIds].sort((a, b) =>
    a.localeCompare(b)
  );
  const rules: SarifRuleDescriptor[] = sortedRuleIds.map((ruleId) => {
    if (ruleId === "Lint/Syntax") {
      return {
        id: "Lint/Syntax",
        shortDescription: {
          text: "Ruby syntax error reported by @ruby/prism.",
        },
        defaultConfiguration: { level: "error" },
      };
    }
    const meta = RULE_MAP.get(ruleId);
    const helpUri = getRuleDocUrl(ruleId);
    const descriptor: SarifRuleDescriptor = {
      id: ruleId,
      shortDescription: {
        text: meta?.description ?? `PrismCop rule ${ruleId}.`,
      },
      defaultConfiguration: {
        level: diagnosticSeverityToSarifLevel(meta?.defaultSeverity),
      },
    };
    if (helpUri) {
      descriptor.helpUri = helpUri;
    }
    return descriptor;
  });

  const payload = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "PrismCop",
            version: report.prismcopVersion,
            informationUri: "https://github.com/syrens/prismcop",
            rules,
          },
        },
        results,
      },
    ],
  };

  return JSON.stringify(payload, null, 2) + "\n";
}
