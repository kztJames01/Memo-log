import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { AstExtract } from "../types/scan.js";
import { categorizeFile, CATEGORY_PRIORITY, type Category } from "../types/categories.js";
import type { MemorySnapshot } from "./anti-hallucination.js";

export const STATE_DIR = ".memo-log";

export type ChangeType = "ADDED" | "MODIFIED" | "REMOVED" | "UNTOUCHED";

export interface StoredExportState {
  kind: string;
  line?: number | undefined;
  signature?: string | undefined;
}

export interface FileState {
  hash: string;
  fingerprint: string;
  normalizedContentHash?: string | undefined;
  changedAt: number;
  /**
   * Structural export data captured at scan time. Optional for backwards
   * compatibility with older state files.
   */
  exports?: Record<string, StoredExportState> | undefined;
}

export type BreakingChangeKind =
  | "EXPORT_REMOVED"
  | "EXPORT_KIND_CHANGED"
  | "SIGNATURE_CHANGED"
  | "FILE_REMOVED";

export interface BreakingChange {
  path: string;
  kind: BreakingChangeKind;
  exportName?: string | undefined;
  previous?: string | undefined;
  current?: string | undefined;
  line?: number | undefined;
}

export interface StateV2 {
  version: 2;
  lastRun: string;
  files: Record<string, FileState>;
}

export interface FileDiff {
  path: string;
  changeType: ChangeType;
  category: Category;
  previousState: FileState | undefined;
  currentState: FileState | undefined;
}

export interface DiffResult {
  changes: FileDiff[];
  added: FileDiff[];
  modified: FileDiff[];
  removed: FileDiff[];
  untouched: FileDiff[];
  byCategory: Map<Category, FileDiff[]>;
}

export interface HistoryChange {
  path: string;
  changeType: Exclude<ChangeType, "UNTOUCHED">;
  category: Category;
}

export interface HistoryEvent {
  id: string;
  generatedAt: string;
  summary: string;
  changes: HistoryChange[];
}

export interface HistoryLogV1 {
  version: 1;
  events: HistoryEvent[];
}

// Normalize path to POSIX separators only — preserves case to avoid
// collisions on case-sensitive filesystems (Linux, macOS APFS case-sensitive).
// Previously used .toLowerCase() which caused Foo.ts and foo.ts to collide.
function normalizePathForState(p: string): string {
  return p.replace(/\\/g, "/");
}

function computeContentHash(content: string): string {
  return createHash("sha256").update(content.replace(/\r\n/g, "\n")).digest("hex");
}
// fingerprint captures structure changes even when file size stays similar.
function computeFingerprint(extract: AstExtract): string {
  const exportNames = extract.exports.map((e) => e.name).sort().join(",");
  const importPaths = extract.imports.slice().sort().join(",");
  const signatureCount = extract.signatures.length;
  return createHash("sha256")
    .update(`${exportNames}|${importPaths}|${signatureCount}`)
    .digest("hex")
    .substring(0, 16);
}

export function loadState(rootDir: string): StateV2 | null {
  const stateFile = join(rootDir, STATE_DIR, "state.json");
  if (!existsSync(stateFile)) {
    return null;
  }
  try {
    const raw = readFileSync(stateFile, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed.version === 2 && typeof parsed.lastRun === "string" && typeof parsed.files === "object") {
      return parsed as StateV2;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveState(state: StateV2, rootDir: string): void {
  atomicWriteJsonSync(join(rootDir, STATE_DIR), "state.json", state);
}

function buildExportState(extract: AstExtract): Record<string, StoredExportState> {
  const exports: Record<string, StoredExportState> = {};
  const ordered = [...extract.exports].sort((a, b) => {
    const byName = a.name.localeCompare(b.name);
    if (byName !== 0) return byName;
    return a.line - b.line;
  });

  for (const exp of ordered) {
    exports[exp.name] = {
      kind: exp.kind,
      line: exp.line,
      ...(exp.signature !== undefined ? { signature: exp.signature } : {}),
    };
  }
  return exports;
}

export function computeFileState(extract: AstExtract): FileState {
  const hashInput =
    extract.contentHash ??
    JSON.stringify({
      exports: extract.exports,
      imports: extract.imports,
      signatures: extract.signatures,
    });
  return {
    hash: computeContentHash(hashInput),
    fingerprint: computeFingerprint(extract),
    ...(extract.normalizedContentHash !== undefined
      ? { normalizedContentHash: extract.normalizedContentHash }
      : {}),
    changedAt: Date.now(),
    exports: buildExportState(extract),
  };
}

/**
 * Compare persisted structural state against the current scan and report
 * changes that can break consumers. Only facts already stored in state are
 * used; files written by older versions without export data are skipped
 * rather than guessed at.
 */
export function detectBreakingChanges(
  previousState: StateV2 | null,
  currentExtracts: readonly AstExtract[],
): BreakingChange[] {
  if (previousState === null) {
    return [];
  }

  const currentMap = new Map<string, AstExtract>();
  for (const extract of currentExtracts) {
    currentMap.set(normalizePathForState(extract.file), extract);
  }

  const changes: BreakingChange[] = [];
  const previousPaths = Object.keys(previousState.files).sort((a, b) => a.localeCompare(b));

  for (const prevPath of previousPaths) {
    const prev = previousState.files[prevPath];
    if (!prev) {
      continue;
    }
    const current = currentMap.get(prevPath);

    if (!current) {
      changes.push({
        path: prevPath,
        kind: "FILE_REMOVED",
        ...(prev.exports !== undefined
          ? { previous: `${Object.keys(prev.exports).length} export(s)` }
          : {}),
        line: 1,
      });
      continue;
    }

    if (!prev.exports) {
      continue;
    }

    const currentExports = buildExportState(current);
    const previousNames = Object.keys(prev.exports).sort((a, b) => a.localeCompare(b));

    for (const name of previousNames) {
      const prevExport = prev.exports[name];
      if (!prevExport) {
        continue;
      }
      const currentExport = currentExports[name];

      if (!currentExport) {
        changes.push({
          path: prevPath,
          kind: "EXPORT_REMOVED",
          exportName: name,
          previous: formatStoredExport(prevExport),
          line: prevExport.line ?? 1,
        });
        continue;
      }

      if (
        prevExport.signature !== undefined &&
        currentExport.signature !== undefined &&
        prevExport.signature !== currentExport.signature
      ) {
        changes.push({
          path: prevPath,
          kind: "SIGNATURE_CHANGED",
          exportName: name,
          previous: prevExport.signature,
          current: currentExport.signature,
          line: currentExport.line ?? 1,
        });
        continue;
      }

      if (prevExport.kind !== currentExport.kind) {
        changes.push({
          path: prevPath,
          kind: "EXPORT_KIND_CHANGED",
          exportName: name,
          previous: prevExport.kind,
          current: currentExport.kind,
          line: currentExport.line ?? 1,
        });
      }
    }
  }

  changes.sort((a, b) => {
    const byPath = a.path.localeCompare(b.path);
    if (byPath !== 0) return byPath;
    const byKind = a.kind.localeCompare(b.kind);
    if (byKind !== 0) return byKind;
    return (a.exportName ?? "").localeCompare(b.exportName ?? "");
  });

  return changes;
}

function formatStoredExport(state: StoredExportState): string {
  if (state.signature) {
    return state.signature;
  }
  return state.kind;
}

export function diffStates(
  currentExtracts: AstExtract[],
  previousState: StateV2 | null
): DiffResult {
  const currentMap = new Map<string, AstExtract>();
  for (const extract of currentExtracts) {
    const normalized = normalizePathForState(extract.file);
    currentMap.set(normalized, extract);
  }

  const previousFiles = previousState?.files ?? {};
  const previousPaths = new Set(Object.keys(previousFiles));

  const changes: FileDiff[] = [];
  const added: FileDiff[] = [];
  const modified: FileDiff[] = [];
  const removed: FileDiff[] = [];
  const untouched: FileDiff[] = [];

  for (const [path, extract] of currentMap) {
    const category = categorizeFile(path) as Category;
    const currentState = computeFileState(extract);

    if (!previousPaths.has(path)) {
      const diff: FileDiff = { path, changeType: "ADDED", category, previousState: undefined, currentState };
      changes.push(diff);
      added.push(diff);
      } else {
        const prev = previousFiles[path];
        if (!prev || prev.hash !== currentState.hash || prev.fingerprint !== currentState.fingerprint) {
          const diff: FileDiff = { path, changeType: "MODIFIED", category, previousState: prev, currentState };
          changes.push(diff);
          modified.push(diff);
        } else {
          currentState.changedAt = prev.changedAt;
          const diff: FileDiff = { path, changeType: "UNTOUCHED", category, previousState: prev, currentState };
          changes.push(diff);
          untouched.push(diff);
        }
      }
  }

  for (const prevPath of previousPaths) {
    if (!currentMap.has(prevPath)) {
      const category = categorizeFile(prevPath) as Category;
      const diff: FileDiff = {
        path: prevPath,
        changeType: "REMOVED",
        category,
        previousState: previousFiles[prevPath],
        currentState: undefined,
      };
      changes.push(diff);
      removed.push(diff);
    }
  }

  const byCategory = new Map<Category, FileDiff[]>();
  for (const diff of changes) {
    const existing = byCategory.get(diff.category) ?? [];
    existing.push(diff);
    byCategory.set(diff.category, existing);
  }

  return { changes, added, modified, removed, untouched, byCategory };
}

export function buildCurrentState(extracts: AstExtract[]): StateV2 {
  const files: Record<string, FileState> = {};
  for (const extract of extracts) {
    const normalized = normalizePathForState(extract.file);
    files[normalized] = computeFileState(extract);
  }
  return {
    version: 2,
    lastRun: new Date().toISOString(),
    files,
  };
}

export function renderRecentChanges(diffResult: DiffResult, generatedAt = new Date().toISOString()): string {
  const lines: string[] = [];
  const hasChanges = diffResult.added.length > 0 || diffResult.modified.length > 0 || diffResult.removed.length > 0;

  if (!hasChanges) {
    return "";
  }

  lines.push("## Recent Changes");
  lines.push("");
  lines.push(`_Generated: ${generatedAt}_`);
  lines.push("");

  const sortedCategories = [...diffResult.byCategory.entries()].sort(
    (a, b) => CATEGORY_PRIORITY[b[0]] - CATEGORY_PRIORITY[a[0]]
  );

  for (const [category, diffs] of sortedCategories) {
    const added = diffs.filter((d) => d.changeType === "ADDED");
    const modified = diffs.filter((d) => d.changeType === "MODIFIED");
    const removed = diffs.filter((d) => d.changeType === "REMOVED");

    if (added.length === 0 && modified.length === 0 && removed.length === 0) {
      continue;
    }

    lines.push(`### ${humanizeCategory(category)}`);

    for (const d of added) {
      lines.push(`- Added: \`${d.path}\``);
    }
    for (const d of modified) {
      lines.push(`- Modified: \`${d.path}\``);
    }
    for (const d of removed) {
      lines.push(`- Removed: \`${d.path}\``);
    }

    if (added.length + modified.length > 1) {
      lines.push("");
      lines.push(`- Files impacted: ${added.length + modified.length}`);
    }
    lines.push("");
  }

  lines.push("---");
  lines.push("");

  return lines.join("\n");
}

function humanizeCategory(category: Category): string {
  const nameMap: Record<Category, string> = {
    auth: "Authentication & Security",
    api: "API & Data Layer",
    components: "UI Components",
    utils: "Utilities & Helpers",
    config: "Configuration",
    test: "Testing & Quality",
    styles: "Styling & Design",
    other: "Other Modules",
  };
  return nameMap[category] ?? category;
}

export function loadHistory(rootDir: string): HistoryLogV1 {
  const historyFile = join(rootDir, STATE_DIR, "history.json");
  if (!existsSync(historyFile)) {
    return { version: 1, events: [] };
  }

  try {
    const raw = readFileSync(historyFile, "utf-8");
    const parsed = JSON.parse(raw) as HistoryLogV1;
    if (parsed.version !== 1 || !Array.isArray(parsed.events)) {
      return { version: 1, events: [] };
    }
    return parsed;
  } catch {
    return { version: 1, events: [] };
  }
}

export function saveHistory(rootDir: string, history: HistoryLogV1): void {
  atomicWriteJsonSync(join(rootDir, STATE_DIR), "history.json", history);
}

export function appendHistoryEvent(
  rootDir: string,
  diffResult: DiffResult,
  generatedAt: string,
  maxEvents = 100,
): HistoryLogV1 {
  const changes = diffResult.changes
    .filter((change): change is FileDiff & { changeType: Exclude<ChangeType, "UNTOUCHED"> } => change.changeType !== "UNTOUCHED")
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((change) => ({
      path: change.path,
      changeType: change.changeType,
      category: change.category,
    }));

  if (changes.length === 0) {
    return loadHistory(rootDir);
  }

  const history = loadHistory(rootDir);
  const summary = getDiffSummary(diffResult);
  const event: HistoryEvent = {
    id: createHistoryEventId(generatedAt, summary),
    generatedAt,
    summary,
    changes,
  };

  history.events.push(event);
  history.events = history.events.slice(-maxEvents);
  saveHistory(rootDir, history);
  return history;
}

export function renderChangeHistory(history: HistoryLogV1): string {
  if (history.events.length === 0) {
    return "";
  }

  const lines: string[] = [];
  lines.push("## Change History");
  lines.push("");

  const latest = history.events[history.events.length - 1];
  if (latest) {
    lines.push("### Latest Change");
    lines.push(`- Timestamp: ${latest.generatedAt}`);
    lines.push(`- Summary: ${latest.summary}`);
    lines.push(`- Entries: ${latest.changes.length}`);
    lines.push("");
  }

  lines.push("### Timeline");
  const timeline = [...history.events].reverse();
  for (const event of timeline) {
    lines.push(`- ${event.generatedAt} | ${event.summary} | ${event.changes.length} entries`);
  }
  lines.push("");
  return lines.join("\n");
}

export function appendRecentChanges(
  markdown: string,
  diffResult: DiffResult,
  _targetDir: string,
  generatedAt?: string,
): string {
  const recentChanges = generatedAt === undefined
    ? renderRecentChanges(diffResult)
    : renderRecentChanges(diffResult, generatedAt);
  if (!recentChanges) {
    return markdown;
  }

  const lines = markdown.split("\n");
  const insertIndex = findInsertIndex(lines);

  if (insertIndex === -1) {
    return markdown.trimEnd() + "\n\n" + recentChanges;
  }

  const before = lines.slice(0, insertIndex);
  const after = lines.slice(insertIndex);
  return [...before, recentChanges, ...after].join("\n");
}

function findInsertIndex(lines: string[]): number {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim() ?? "";
    if (line === "---" || line.startsWith("*Generated deterministically")) {
      return i;
    }
  }
  return -1;
}

export function validateNoStaleReferences(
  snapshot: MemorySnapshot,
  diffResult: DiffResult
): string[] {
  const violations: string[] = [];
  const removedPaths = new Set(diffResult.removed.map((d) => normalizePathForState(d.path)));

  for (const entry of snapshot.entries) {
    const refMatch = entry.ref.match(/^\[(.+?):\d+/);
    if (refMatch && refMatch[1] !== undefined) {
      const filePath = normalizePathForState(refMatch[1]);
      if (removedPaths.has(filePath)) {
        violations.push(`STALE_REF: Entry "${entry.id}" references removed file ${filePath}`);
      }
    }
  }

  return violations;
}

// Atomic file write using temp file + rename with collision-safe UUID names.
// Removed the non-atomic fallback that could corrupt state on crash.
export function writeStateAtomic(state: StateV2, rootDir: string): void {
  atomicWriteJsonSync(join(rootDir, STATE_DIR), "state.json", state);
}

export function clearState(rootDir: string): void {
  const stateFile = join(rootDir, STATE_DIR, "state.json");
  if (existsSync(stateFile)) {
    try {
      unlinkSync(stateFile);
    } catch {
      // ignore
    }
  }

  const historyFile = join(rootDir, STATE_DIR, "history.json");
  if (existsSync(historyFile)) {
    try {
      unlinkSync(historyFile);
    } catch {
      // ignore
    }
  }
}

export function getDiffSummary(diffResult: DiffResult): string {
  const parts: string[] = [];
  if (diffResult.added.length > 0) parts.push(`+${diffResult.added.length}`);
  if (diffResult.modified.length > 0) parts.push(`~${diffResult.modified.length}`);
  if (diffResult.removed.length > 0) parts.push(`-${diffResult.removed.length}`);
  return parts.length > 0 ? parts.join(" ") : "no changes";
}

// Shared atomic JSON write: writes to a UUID-named temp file, then renames.
// If rename fails (e.g. cross-device), throws rather than falling back to
// a non-atomic direct write that could corrupt on crash.
function atomicWriteJsonSync(dir: string, fileName: string, data: unknown): void {
  mkdirSync(dir, { recursive: true });
  const targetFile = join(dir, fileName);
  const tempPath = join(dir, `.tmp-${randomUUID()}.json`);
  const serialized = JSON.stringify(data, null, 2);
  writeFileSync(tempPath, serialized, "utf8");
  try {
    renameSync(tempPath, targetFile);
  } catch {
    // Clean up temp file on rename failure, then throw
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore cleanup failure
    }
    throw new Error(`Atomic write failed: could not rename temp file to ${targetFile}`);
  }
}

function createHistoryEventId(generatedAt: string, summary: string): string {
  return createHash("sha256")
    .update(`${generatedAt}|${summary}`)
    .digest("hex")
    .substring(0, 16);
}
