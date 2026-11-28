// Read-only snapshot loaders: the baseline (from its immutable blobs) and the live
// workspace, both analyzed with the same structural parsers.
import {
  isStructurallySupported,
  type AnalyzeFileOptions,
  type StructuralFileAnalysis,
} from "../parsers/structural.js";
import { sha256Hex } from "../parsers/structuralUtil.js";
import { normalizeRelativePath, walkDirectory } from "../security/index.js";
import { buildManifestSizeMap, safeReadFile } from "../security/safeRead.js";
import { readBaselineBlob, type LoadedBaseline } from "./baseline.js";
import { compareStrings } from "./context/util.js";
import { analyzeFileStructureCached, type StructuralCache } from "./structuralCache.js";

export interface SnapshotFile {
  path: string;
  content: string;
  analysis: StructuralFileAnalysis;
}

export interface SkippedSnapshotFile {
  path: string;
  reason: string;
}

export interface AnalyzedSnapshot {
  /** Files with a structural analyzer, keyed by POSIX relative path, inserted in sorted order. */
  files: Map<string, SnapshotFile>;
  /** Files that were not analyzed (unsupported language, binary, unreadable, oversize ...). */
  skipped: SkippedSnapshotFile[];
  warnings: string[];
  /** Deterministic digest of every analyzed file hash and skipped path. */
  digest: string;
}

export interface WorkspaceScope {
  excludes: string[];
  maxDepth: number;
  maxFileSizeBytes: number;
  timeoutMs: number;
}

function computeDigest(files: Map<string, SnapshotFile>, skipped: SkippedSnapshotFile[]): string {
  const lines: string[] = [];
  for (const file of files.values()) {
    lines.push(`file\u0000${file.path}\u0000${file.analysis.contentHash}`);
  }
  for (const item of skipped) {
    lines.push(`skip\u0000${item.path}\u0000${item.reason}`);
  }
  return sha256Hex(lines.sort(compareStrings).join("\n"));
}

function readFailureReason(error: unknown): string {
  const message = error instanceof Error ? (error.message.split("\n")[0] ?? "") : "";
  const code = /^([A-Z_]+):/.exec(message)?.[1];
  return code ?? "READ_ERROR";
}

/**
 * Walks and analyzes the current workspace. Never writes. Files that cannot be read
 * safely are reported as skipped rather than aborting the review.
 */
export async function loadCurrentSnapshot(
  rootDir: string,
  scope: WorkspaceScope,
  analyze: AnalyzeFileOptions = {},
  cache?: StructuralCache,
): Promise<AnalyzedSnapshot> {
  const manifest = await walkDirectory({
    rootPath: rootDir,
    excludes: scope.excludes,
    maxDepth: scope.maxDepth,
    timeoutMs: scope.timeoutMs,
    maxFileSizeBytes: scope.maxFileSizeBytes,
  });
  const sizeMap = buildManifestSizeMap(manifest.entries);
  const entries = [...manifest.entries].sort((a, b) => compareStrings(a.relativePath, b.relativePath));

  const files = new Map<string, SnapshotFile>();
  const skipped: SkippedSnapshotFile[] = [];
  const warnings: string[] = [...manifest.warnings];

  for (const warning of manifest.structuredWarnings) {
    if (warning.relativePath !== undefined && warning.relativePath.length > 0) {
      skipped.push({ path: normalizeRelativePath(warning.relativePath), reason: warning.code });
    }
  }

  for (const entry of entries) {
    const relPath = normalizeRelativePath(entry.relativePath);
    if (!isStructurallySupported(relPath)) {
      skipped.push({ path: relPath, reason: "UNSUPPORTED_LANGUAGE" });
      continue;
    }
    let content: string;
    try {
      const read = await safeReadFile(entry.absolutePath, {
        rootPath: rootDir,
        expectedSize: sizeMap.get(entry.absolutePath),
      });
      content = read.content;
    } catch (error) {
      skipped.push({ path: relPath, reason: readFailureReason(error) });
      warnings.push(`READ_SKIPPED: ${relPath} could not be read safely and was not analyzed.`);
      continue;
    }
    if (content.includes("\u0000")) {
      skipped.push({ path: relPath, reason: "BINARY" });
      continue;
    }
    files.set(relPath, { path: relPath, content, analysis: analyzeFileStructureCached(relPath, content, analyze, cache) });
  }

  skipped.sort((a, b) => compareStrings(a.path, b.path) || compareStrings(a.reason, b.reason));
  return { files, skipped, warnings, digest: computeDigest(files, skipped) };
}

/**
 * Analyzes the baseline from its verified blobs. Does not touch the workspace and
 * never writes to the baseline directory.
 */
export async function loadBaselineSnapshot(
  loaded: LoadedBaseline,
  analyze: AnalyzeFileOptions = {},
  cache?: StructuralCache,
): Promise<AnalyzedSnapshot> {
  const records = [...loaded.manifest.files].sort((a, b) => compareStrings(a.path, b.path));
  const files = new Map<string, SnapshotFile>();
  const skipped: SkippedSnapshotFile[] = [];

  for (const record of records) {
    if (!isStructurallySupported(record.path)) {
      skipped.push({ path: record.path, reason: "UNSUPPORTED_LANGUAGE" });
      continue;
    }
    const content = await readBaselineBlob(loaded, record.path);
    files.set(record.path, {
      path: record.path,
      content,
      analysis: analyzeFileStructureCached(record.path, content, analyze, cache),
    });
  }
  for (const item of loaded.manifest.skipped) {
    skipped.push({ path: item.path, reason: item.reason });
  }
  skipped.sort((a, b) => compareStrings(a.path, b.path) || compareStrings(a.reason, b.reason));

  return { files, skipped, warnings: [], digest: loaded.manifest.manifestDigest };
}

export interface UnparsedFile {
  path: string;
  reason: string;
}

export function describeUnparsed(analysis: StructuralFileAnalysis): string | null {
  if (analysis.parseStatus === "parse_error") {
    const first = analysis.parseErrors[0];
    return first === undefined
      ? "parse_error: syntax error"
      : `parse_error: ${first.message} (line ${first.line})`;
  }
  if (analysis.parseStatus === "fallback") {
    return "python-regex-fallback: structural parser unavailable; top-level inventory only, no change claims";
  }
  return null;
}

/** Files that have a structural analyzer but did not parse cleanly. */
export function collectUnparsedFiles(snapshot: AnalyzedSnapshot, labelPrefix = ""): UnparsedFile[] {
  const out: UnparsedFile[] = [];
  for (const file of snapshot.files.values()) {
    const reason = describeUnparsed(file.analysis);
    if (reason !== null) {
      out.push({ path: file.path, reason: `${labelPrefix}${reason}` });
    }
  }
  return out;
}
