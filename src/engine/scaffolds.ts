// Diff-aware CHANGELOG / MIGRATION scaffolds.
//
// The scaffolds contain only facts already present in the persisted structural
// state. Human work is represented by explicit `TODO(human)` placeholders, not
// invented prose. A marker hash makes re-running the same diff idempotent.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { BreakingChange } from "./diff.js";
import { writeFileAtomicSync } from "./atomicWrite.js";

export const CHANGELOG_SCAFFOLD_FILE = "CHANGELOG.md";
export const MIGRATION_SCAFFOLD_FILE = "MIGRATION_GUIDE.md";

const CHANGELOG_HEADER = [
  "# Changelog",
  "",
  "All notable changes to this project are documented here.",
  "",
  "The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).",
  "",
].join("\n");

const MIGRATION_HEADER = [
  "# Migration Guide",
  "",
  "Human-reviewed migration steps for structural breaking changes.",
  "",
].join("\n");

function stableChangeKey(change: BreakingChange): string {
  return [
    change.path,
    change.kind,
    change.exportName ?? "",
    change.previous ?? "",
    change.current ?? "",
  ].join("\u0000");
}

export function breakingChangesFingerprint(changes: readonly BreakingChange[]): string {
  const normalized = [...changes].map(stableChangeKey).sort((a, b) => a.localeCompare(b));
  return createHash("sha256").update(normalized.join("\n")).digest("hex").slice(0, 12);
}

function markerStart(fingerprint: string): string {
  return `<!-- memo-log:breaking:${fingerprint} -->`;
}

function markerEnd(fingerprint: string): string {
  return `<!-- /memo-log:breaking:${fingerprint} -->`;
}

function describeChange(change: BreakingChange): string {
  switch (change.kind) {
    case "FILE_REMOVED":
      return `file \`${change.path}\` was removed${
        change.previous ? ` (previously ${change.previous})` : ""
      }`;
    case "EXPORT_REMOVED":
      return `export \`${change.exportName ?? "unknown"}\` was removed from \`${change.path}\`${
        change.previous ? ` (was: \`${change.previous}\`)` : ""
      }`;
    case "SIGNATURE_CHANGED":
      return `signature of \`${change.exportName ?? "unknown"}\` changed in \`${change.path}\`${
        change.previous ? ` (was: \`${change.previous}\`; now: \`${change.current ?? ""}\`)` : ""
      }`;
    case "EXPORT_KIND_CHANGED":
      return `export \`${change.exportName ?? "unknown"}\` changed kind in \`${change.path}\` (was: \`${
        change.previous ?? ""
      }\`; now: \`${change.current ?? ""}\`)`;
    default:
      return `structural change in \`${change.path}\``;
  }
}

export function renderChangelogBlock(changes: readonly BreakingChange[]): string {
  const fingerprint = breakingChangesFingerprint(changes);
  const lines: string[] = [
    markerStart(fingerprint),
    "## Unreleased (structural diff scaffold)",
    "",
    "> Generated deterministically from persisted structural state. Only verified facts are listed; complete the TODO items manually.",
    "",
    "### Breaking changes",
    "",
  ];

  for (const change of changes) {
    lines.push(`- [ ] ${describeChange(change)} — TODO(human): describe the migration and user impact.`);
  }

  lines.push("", markerEnd(fingerprint));
  return lines.join("\n");
}

export function renderMigrationBlock(changes: readonly BreakingChange[]): string {
  const fingerprint = breakingChangesFingerprint(changes);
  const lines: string[] = [
    markerStart(fingerprint),
    `## Pending migration (${fingerprint})`,
    "",
    "> Generated from structural changes. Each item requires human confirmation.",
    "",
  ];

  for (const change of changes) {
    lines.push(`- [ ] ${describeChange(change)}`);
    lines.push(`  - TODO(human): document the replacement or removal steps.`);
  }

  lines.push("", markerEnd(fingerprint));
  return lines.join("\n");
}

/**
 * Append a marker-delimited block exactly once. Existing content (including
 * human edits) is preserved. A different fingerprint appends a new block.
 */
export function upsertScaffoldBlock(
  existing: string,
  block: string,
  fingerprint: string,
  header: string,
): string {
  const start = markerStart(fingerprint);
  if (existing.includes(start)) {
    return existing;
  }

  const base = existing.trim().length > 0 ? existing.trimEnd() : header.trimEnd();
  return `${base}\n\n${block}\n`;
}

export interface ScaffoldWriteResult {
  changelogPath?: string | undefined;
  migrationPath?: string | undefined;
  written: boolean;
  fingerprint: string;
}

export function writeBreakingChangeScaffolds(
  rootDir: string,
  changes: readonly BreakingChange[],
): ScaffoldWriteResult {
  if (changes.length === 0) {
    return { written: false, fingerprint: breakingChangesFingerprint([]) };
  }

  const fingerprint = breakingChangesFingerprint(changes);
  const changelogPath = join(rootDir, CHANGELOG_SCAFFOLD_FILE);
  const migrationPath = join(rootDir, MIGRATION_SCAFFOLD_FILE);

  const existingChangelog = existsSync(changelogPath)
    ? readFileSync(changelogPath, "utf8")
    : "";
  const nextChangelog = upsertScaffoldBlock(
    existingChangelog,
    renderChangelogBlock(changes),
    fingerprint,
    CHANGELOG_HEADER,
  );
  const changelogChanged = nextChangelog !== existingChangelog;
  if (changelogChanged) {
    writeFileAtomicSync(changelogPath, nextChangelog);
  }

  const existingMigration = existsSync(migrationPath)
    ? readFileSync(migrationPath, "utf8")
    : "";
  const nextMigration = upsertScaffoldBlock(
    existingMigration,
    renderMigrationBlock(changes),
    fingerprint,
    MIGRATION_HEADER,
  );
  const migrationChanged = nextMigration !== existingMigration;
  if (migrationChanged) {
    writeFileAtomicSync(migrationPath, nextMigration);
  }

  return {
    changelogPath,
    migrationPath,
    written: changelogChanged || migrationChanged,
    fingerprint,
  };
}
