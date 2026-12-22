import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { MigrationRisk } from "./define-migration";

export type MigrationResultRow = {
  migrationId: string;
  phase: string;
  risk: MigrationRisk;
  mode: "dry-run" | "apply" | "skipped";
  status: string;
  statsSummary: string;
};

export type MigrationRunArtifact = {
  title: string;
  environmentSlug: string;
  phase?: string;
  mode?: string;
  risk?: string;
  generatedAt: string;
  exitCode: number;
  rows: MigrationResultRow[];
  notes?: string[];
};

export function formatStatsSummary(
  stats: Record<string, unknown> | undefined,
): string {
  if (!stats || Object.keys(stats).length === 0) {
    return "—";
  }
  return Object.entries(stats)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(", ");
}

export function buildMigrationSummaryMarkdown(options: {
  title: string;
  environmentSlug: string;
  phase?: string;
  rows: MigrationResultRow[];
  notes?: string[];
}): string {
  const lines: string[] = [
    `## ${options.title}`,
    "",
    `Environment: \`${options.environmentSlug}\`${options.phase ? ` · phase: \`${options.phase}\`` : ""}`,
    "",
    "| Migration | Phase | Risk | Mode | Status | Stats |",
    "| --- | --- | --- | --- | --- | --- |",
  ];

  for (const row of options.rows) {
    lines.push(
      `| \`${row.migrationId}\` | ${row.phase} | ${row.risk} | ${row.mode} | ${row.status} | ${row.statsSummary} |`,
    );
  }

  if (options.notes && options.notes.length > 0) {
    lines.push("", "### Notes", "");
    for (const note of options.notes) {
      lines.push(`- ${note}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function appendGithubStepSummary(markdown: string): void {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) {
    return;
  }
  let separator = "";
  if (existsSync(summaryPath)) {
    const existing = readFileSync(summaryPath, "utf8");
    if (existing.length > 0) {
      separator = existing.endsWith("\n") ? "\n" : "\n\n";
    }
  }
  appendFileSync(summaryPath, `${separator}${markdown}`);
}

export function writeMigrationArtifacts(options: {
  artifactsDir: string | undefined;
  artifact: MigrationRunArtifact;
  markdown: string;
}): void {
  if (!options.artifactsDir) {
    return;
  }
  mkdirSync(options.artifactsDir, { recursive: true });
  const stamp = options.artifact.generatedAt.replace(/[:.]/g, "-");
  const phasePart = options.artifact.phase ?? "run";
  const base = `migration-${phasePart}-${stamp}`;
  writeFileSync(
    path.join(options.artifactsDir, `${base}.json`),
    `${JSON.stringify(options.artifact, null, 2)}\n`,
  );
  writeFileSync(
    path.join(options.artifactsDir, `${base}.md`),
    options.markdown,
  );
}
