// TypeScript implementation of the shared index engine.
//
// It walks the repository with the existing security walker, reads each file
// through the TOCTOU-hardened reader, reuses the parse cache by content hash,
// and writes a deterministic SQLite index. No network, no shell, no model.
import { createHash } from "node:crypto";
import path from "node:path";

import { isSafeToParse, parseFile } from "../parsers/index.js";
import { detectLang } from "../parsers/types.js";
import type { ParsedFile, SupportedLang } from "../parsers/types.js";
import { safeReadFile } from "../security/safeRead.js";
import { walkDirectory, type ScanManifest } from "../security/walker.js";
import { normalizeRelativePath } from "../security/pathGuards.js";
import { hashContent, normalizePath } from "./cache.js";
import { CliError, ExitCode } from "./errors.js";
import { GitService } from "./git.js";
import {
  INDEX_PARSER_VERSION,
  INDEX_SCHEMA_VERSION,
  openIndexDatabase,
  type SqliteDatabase,
} from "./indexSchema.js";
import { breakingChangeConflicts, sortConflicts } from "./indexConflicts.js";
import { buildModuleEdges } from "./moduleResolution.js";
import type {
  IndexChanges,
  IndexEngine,
  IndexExportChange,
  IndexFileChange,
  IndexOptions,
} from "./indexEngine.js";
import type { AstExtract, ExportInfo } from "../types/scan.js";

const FILE_BATCH_SIZE = 10;
const INDEX_MAX_DEPTH = 64;
const INDEX_TIMEOUT_MS = 30_000;
const INDEX_MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024;
const INDEX_EXCLUDES = ["MEMO_LOG.*"] as const;

interface DiscoveredFile {
  absolutePath: string;
  relativePath: string;
  sizeBytes: number;
  mtimeMs: number;
}

interface ReadFileResult {
  absolutePath: string;
  relativePath: string;
  content: string;
  size: number;
  mtimeMs: number;
}

interface FileRow {
  path: string;
  content_hash: string;
  raw_hash: string;
  size: number;
  lang: string | null;
  updated_seq: number;
  mtime_ms: number | null;
}

interface SymbolRow {
  id: string;
  path: string;
  name: string;
  kind: string;
  signature: string | null;
  line: number;
}

interface EdgeRow {
  src_id: string;
  dst_id: string;
  kind: string;
  source_path: string;
  source_line: number | null;
}

interface ParseCachePayload {
  lang?: SupportedLang | undefined;
  exports: ExportInfo[];
  imports: string[];
  signatures: string[];
}

interface DesiredEdge {
  src_id: string;
  dst_id: string;
  kind: string;
  source_path: string;
  source_line: number | null;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function fileNodeId(filePath: string): string {
  return `File:${filePath}`;
}

function symbolNodeId(filePath: string, line: number, name: string): string {
  return `Symbol:${filePath}:${String(line)}:${name}`;
}

function edgeKey(edge: { src_id: string; dst_id: string; kind: string }): string {
  return `${edge.src_id}\u0000${edge.dst_id}\u0000${edge.kind}`;
}

function sortByPathThenName(
  changes: readonly IndexExportChange[],
): IndexExportChange[] {
  return [...changes].sort((a, b) => {
    const byPath = a.path.localeCompare(b.path);
    if (byPath !== 0) {
      return byPath;
    }
    return a.name.localeCompare(b.name);
  });
}

function mapParsedExports(parsed: ParsedFile): ExportInfo[] {
  const signatureByName = new Map<string, string>();
  for (const signature of parsed.signatures) {
    if (!signatureByName.has(signature.name)) {
      signatureByName.set(signature.name, signature.signature);
    }
  }

  return parsed.exports.map((exp) => {
    const doc = exp.jsdoc?.trim();
    const signature = signatureByName.get(exp.name);
    return {
      name: exp.name,
      line: exp.line,
      column: exp.column,
      kind: exp.kind,
      ...(doc ? { doc } : {}),
      ...(signature ? { signature } : {}),
    };
  });
}

function toExtract(
  filePath: string,
  contentHash: string,
  payload: ParseCachePayload,
): AstExtract {
  return {
    file: filePath,
    ...(payload.lang !== undefined ? { lang: payload.lang } : {}),
    contentHash,
    exports: payload.exports,
    imports: payload.imports,
    signatures: payload.signatures,
  };
}

function parserVersionFor(filePath: string): string {
  return `${INDEX_PARSER_VERSION}:${detectLang(filePath) ?? "unknown"}`;
}

function readCachePayload(
  db: SqliteDatabase,
  contentHash: string,
  parserVersion: string,
): ParseCachePayload | null {
  const row = db
    .prepare("SELECT exports_json FROM parse_cache WHERE content_hash = ? AND parser_version = ?")
    .get(contentHash, parserVersion);
  if (!row) {
    return null;
  }
  try {
    return JSON.parse(String(row["exports_json"])) as ParseCachePayload;
  } catch {
    return null;
  }
}

function writeCachePayload(
  db: SqliteDatabase,
  contentHash: string,
  parserVersion: string,
  payload: ParseCachePayload,
): void {
  db.prepare(
    "INSERT INTO parse_cache (content_hash, parser_version, exports_json) VALUES (?, ?, ?) " +
      "ON CONFLICT(content_hash) DO UPDATE SET parser_version = excluded.parser_version, exports_json = excluded.exports_json",
  ).run(contentHash, parserVersion, JSON.stringify(payload));
}

function nextSeq(
  db: SqliteDatabase,
  op: string,
  targetId: string,
  oldHash: string | null,
  newHash: string | null,
  atCommit: string | null,
): number {
  db.prepare(
    "INSERT INTO log (session_id, op, target_id, old_hash, new_hash, at_commit) VALUES (NULL, ?, ?, ?, ?, ?)",
  ).run(op, targetId, oldHash, newHash, atCommit);
  const row = db.prepare("SELECT last_insert_rowid() AS seq").get();
  const seq = row?.["seq"];
  return typeof seq === "number" ? seq : Number(seq ?? 0);
}

function readFileRows(db: SqliteDatabase): Map<string, FileRow> {
  const rows = db
    .prepare(
      "SELECT path, content_hash, raw_hash, size, lang, updated_seq, mtime_ms FROM files",
    )
    .all();
  const result = new Map<string, FileRow>();
  for (const row of rows) {
    const file: FileRow = {
      path: String(row["path"]),
      content_hash: String(row["content_hash"]),
      raw_hash: String(row["raw_hash"]),
      size: Number(row["size"]),
      lang: row["lang"] === null ? null : String(row["lang"]),
      updated_seq: Number(row["updated_seq"]),
      mtime_ms: row["mtime_ms"] === null ? null : Number(row["mtime_ms"]),
    };
    result.set(file.path, file);
  }
  return result;
}

function readSymbolsForPath(db: SqliteDatabase, filePath: string): SymbolRow[] {
  return db
    .prepare("SELECT id, path, name, kind, signature, line FROM symbols WHERE path = ?")
    .all(filePath)
    .map((row) => ({
      id: String(row["id"]),
      path: String(row["path"]),
      name: String(row["name"]),
      kind: String(row["kind"]),
      signature: row["signature"] === null ? null : String(row["signature"]),
      line: Number(row["line"]),
    }));
}

function readEdges(db: SqliteDatabase): EdgeRow[] {
  return db
    .prepare("SELECT src_id, dst_id, kind, source_path, source_line FROM edges")
    .all()
    .map((row) => ({
      src_id: String(row["src_id"]),
      dst_id: String(row["dst_id"]),
      kind: String(row["kind"]),
      source_path: String(row["source_path"]),
      source_line: row["source_line"] === null ? null : Number(row["source_line"]),
    }));
}

function desiredEdges(extracts: readonly AstExtract[]): DesiredEdge[] {
  const edges: DesiredEdge[] = [];
  const seen = new Set<string>();

  const push = (edge: DesiredEdge): void => {
    const key = edgeKey(edge);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    edges.push(edge);
  };

  for (const extract of [...extracts].sort((a, b) => a.file.localeCompare(b.file))) {
    const fileId = fileNodeId(extract.file);
    const exports = [...extract.exports].sort((a, b) => {
      const byName = a.name.localeCompare(b.name);
      if (byName !== 0) {
        return byName;
      }
      return a.line - b.line;
    });

    for (const exp of exports) {
      push({
        src_id: fileId,
        dst_id: symbolNodeId(extract.file, exp.line, exp.name),
        kind: "defines",
        source_path: extract.file,
        source_line: exp.line,
      });
    }
  }

  for (const edge of buildModuleEdges(extracts)) {
    push({
      src_id: fileNodeId(edge.from),
      dst_id: fileNodeId(edge.to),
      kind: "imports",
      source_path: edge.from,
      source_line: null,
    });
  }

  return edges.sort((a, b) => {
    const bySrc = a.src_id.localeCompare(b.src_id);
    if (bySrc !== 0) {
      return bySrc;
    }
    const byDst = a.dst_id.localeCompare(b.dst_id);
    if (byDst !== 0) {
      return byDst;
    }
    return a.kind.localeCompare(b.kind);
  });
}

function validateSince(rev: string): string {
  const trimmed = rev.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("-") ||
    !/^[A-Za-z0-9._~^@{}\/-]+$/.test(trimmed)
  ) {
    throw new CliError(`Invalid --since revision: "${rev}"`, ExitCode.ConfigError);
  }
  return trimmed;
}

function isPreservedByWalkError(filePath: string, manifest: ScanManifest): boolean {
  if (manifest.timedOut) {
    return true;
  }
  for (const warning of manifest.structuredWarnings) {
    if (warning.code !== "PERMISSION_DENIED" && warning.code !== "FS_ERROR") {
      continue;
    }
    if (warning.relativePath === undefined || warning.relativePath.length === 0) {
      return true;
    }
    const prefix = normalizePath(normalizeRelativePath(warning.relativePath));
    if (filePath === prefix || filePath.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

export class TsIndexEngine implements IndexEngine {
  version(): { engine: "ts"; schema: number } {
    return { engine: "ts", schema: INDEX_SCHEMA_VERSION };
  }

  async index(repo: string, opts: IndexOptions = {}): Promise<IndexChanges> {
    const rootDir = path.resolve(repo);
    const db = await openIndexDatabase(rootDir);
    const warnings: string[] = [];

    try {
      const manifest = await walkDirectory({
        rootPath: rootDir,
        excludes: [...INDEX_EXCLUDES],
        maxDepth: INDEX_MAX_DEPTH,
        timeoutMs: INDEX_TIMEOUT_MS,
        maxFileSizeBytes: INDEX_MAX_FILE_SIZE_BYTES,
      });
      warnings.push(...manifest.warnings);
      // The index covers the same parseable set as scan; storing Markdown or
      // JSON rows with no symbols would only add noise.
      const discovered: DiscoveredFile[] = manifest.entries
        .filter((entry) => isSafeToParse(entry.absolutePath))
        .map((entry) => ({
          absolutePath: entry.absolutePath,
          relativePath: normalizePath(normalizeRelativePath(entry.relativePath)),
          sizeBytes: entry.sizeBytes,
          mtimeMs: entry.mtimeMs,
        }))
        .sort((a, b) => a.relativePath.localeCompare(b.relativePath));

      const previousFiles = readFileRows(db);
      const reused: Array<{ file: DiscoveredFile; row: FileRow; payload: ParseCachePayload }> = [];
      const pendingReads: DiscoveredFile[] = [];

      // Size + mtime is a read hint, not a change signal. Reused files still
      // contribute their cached facts to the edge set; only the parse cache and
      // the content hash decide what the index contains.
      for (const file of discovered) {
        const previous = previousFiles.get(file.relativePath);
        if (
          opts.rebuild !== true &&
          previous !== undefined &&
          previous.mtime_ms !== null &&
          previous.size === file.sizeBytes &&
          previous.mtime_ms === file.mtimeMs
        ) {
          const payload = readCachePayload(
            db,
            previous.content_hash,
            parserVersionFor(file.relativePath),
          );
          if (payload !== null) {
            reused.push({ file, row: previous, payload });
            continue;
          }
        }
        pendingReads.push(file);
      }

      const reads = await readAllFiles(manifest.rootPath, pendingReads, warnings);
      const discoveredPaths = new Set(discovered.map((file) => file.relativePath));
      const processedPaths = new Set([
        ...reused.map((item) => item.file.relativePath),
        ...reads.map((read) => read.relativePath),
      ]);
      const atCommit = (await new GitService(rootDir).getHeadSha()) ?? null;

      const fileChanges: IndexFileChange[] = [];
      const exportsAdded: IndexExportChange[] = [];
      const exportsRemoved: IndexExportChange[] = [];
      const exportsChanged: IndexExportChange[] = [];
      const extracts: AstExtract[] = reused.map((item) =>
        toExtract(item.file.relativePath, item.row.content_hash, item.payload),
      );

      db.exec("BEGIN IMMEDIATE");
      try {
        for (const read of reads) {
          const contentHash = hashContent(read.content);
          const rawHash = sha256(read.content);
          const previous = previousFiles.get(read.relativePath);

          const payload = await this.payloadForFile(
            db,
            read,
            contentHash,
            previous?.content_hash === contentHash,
            warnings,
          );
          if (payload === null) {
            if (previous !== undefined) {
              const oldPayload = readCachePayload(
                db,
                previous.content_hash,
                parserVersionFor(read.relativePath),
              );
              if (oldPayload !== null) {
                extracts.push(toExtract(read.relativePath, previous.content_hash, oldPayload));
              }
            }
            continue;
          }

          const extract = toExtract(read.relativePath, contentHash, payload);
          extracts.push(extract);

          if (previous !== undefined && previous.content_hash === contentHash) {
            // Metadata refresh only: the structural facts did not change, so
            // updated_seq stays stable and no log row is written.
            db.prepare(
              "UPDATE files SET raw_hash = ?, size = ?, lang = ?, mtime_ms = ? WHERE path = ?",
            ).run(rawHash, read.size, payload.lang ?? null, read.mtimeMs, read.relativePath);
            continue;
          }

          const oldSymbols = previous === undefined ? [] : readSymbolsForPath(db, read.relativePath);
          const changeType = previous === undefined ? "ADDED" : "MODIFIED";
          fileChanges.push({ path: read.relativePath, changeType });
          collectExportChanges(
            read.relativePath,
            oldSymbols,
            extract.exports,
            exportsAdded,
            exportsRemoved,
            exportsChanged,
          );

          const seq = nextSeq(
            db,
            previous === undefined ? "file_added" : "file_modified",
            read.relativePath,
            previous?.content_hash ?? null,
            contentHash,
            atCommit,
          );

          db.prepare(
            "INSERT INTO files (path, content_hash, raw_hash, size, lang, parsed_at_commit, updated_seq, mtime_ms) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
              "ON CONFLICT(path) DO UPDATE SET content_hash = excluded.content_hash, raw_hash = excluded.raw_hash, " +
              "size = excluded.size, lang = excluded.lang, parsed_at_commit = excluded.parsed_at_commit, " +
              "updated_seq = excluded.updated_seq, mtime_ms = excluded.mtime_ms",
          ).run(
            read.relativePath,
            contentHash,
            rawHash,
            read.size,
            payload.lang ?? null,
            atCommit,
            seq,
            read.mtimeMs,
          );

          db.prepare("DELETE FROM symbols WHERE path = ?").run(read.relativePath);
          const insertSymbol = db.prepare(
            "INSERT INTO symbols (id, path, name, kind, signature, line, content_hash, updated_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          );
          for (const exp of [...extract.exports].sort(compareExports)) {
            insertSymbol.run(
              symbolNodeId(read.relativePath, exp.line, exp.name),
              read.relativePath,
              exp.name,
              exp.kind,
              exp.signature ?? null,
              exp.line,
              contentHash,
              seq,
            );
          }
        }

        // Keep facts for files that were discovered but could not be read
        // (transient permission or TOCTOU failure), or files whose parent
        // directory could not be walked (permission denied, FS error, or
        // walk timeout). Only paths that genuinely vanished from the walk
        // are treated as removals.
        for (const [filePath, previous] of [...previousFiles.entries()].sort((a, b) =>
          a[0].localeCompare(b[0]),
        )) {
          const unreadDiscovered = discoveredPaths.has(filePath) && !processedPaths.has(filePath);
          const unwalkedByError = !discoveredPaths.has(filePath) && isPreservedByWalkError(filePath, manifest);
          if (!unreadDiscovered && !unwalkedByError) {
            continue;
          }
          const payload = readCachePayload(
            db,
            previous.content_hash,
            parserVersionFor(filePath),
          );
          if (payload !== null) {
            extracts.push(toExtract(filePath, previous.content_hash, payload));
          }
        }

        for (const [filePath, previous] of [...previousFiles.entries()].sort((a, b) =>
          a[0].localeCompare(b[0]),
        )) {
          if (discoveredPaths.has(filePath) || isPreservedByWalkError(filePath, manifest)) {
            continue;
          }
          fileChanges.push({ path: filePath, changeType: "REMOVED" });
          for (const symbol of readSymbolsForPath(db, filePath)) {
            exportsRemoved.push({ path: filePath, name: symbol.name });
          }
          nextSeq(db, "file_removed", filePath, previous.content_hash, null, atCommit);
          db.prepare("DELETE FROM files WHERE path = ?").run(filePath);
          db.prepare("DELETE FROM symbols WHERE path = ?").run(filePath);
        }

        syncEdges(db, desiredEdges(extracts));
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }

      // Rule 3 needs the final import graph, so it runs after the commit.
      // Removed files are skipped: their importers are reported as plain
      // REMOVED file changes rather than as export breakage.
      const livePaths = new Set(discovered.map((file) => file.relativePath));
      const breaking = breakingChangeConflicts(db, [
        ...exportsChanged.map((item) => ({ ...item, change: "changed" as const })),
        ...exportsRemoved
          .filter((item) => livePaths.has(item.path))
          .map((item) => ({ ...item, change: "removed" as const })),
      ]);

      const changes: IndexChanges = {
        files: fileChanges.sort((a, b) => a.path.localeCompare(b.path)),
        exports_added: sortByPathThenName(exportsAdded),
        exports_removed: sortByPathThenName(exportsRemoved),
        exports_changed: sortByPathThenName(exportsChanged),
        conflicts: sortConflicts(breaking),
        warnings: [...warnings].sort((a, b) => a.localeCompare(b)),
      };

      if (opts.since !== undefined) {
        return filterChangesSince(changes, await changedPathsSince(rootDir, opts.since));
      }
      return changes;
    } finally {
      db.close();
    }
  }

  private async payloadForFile(
    db: SqliteDatabase,
    read: ReadFileResult,
    contentHash: string,
    unchanged: boolean,
    warnings: string[],
  ): Promise<ParseCachePayload | null> {
    const parserVersion = parserVersionFor(read.relativePath);
    const cached = readCachePayload(db, contentHash, parserVersion);
    if (cached !== null) {
      return cached;
    }

    try {
      const parsed = await parseFile(
        read.absolutePath,
        read.content,
        read.size,
      );
      for (const warning of parsed.warnings) {
        warnings.push(warning);
      }
      const payload: ParseCachePayload = {
        ...(parsed.lang !== undefined ? { lang: parsed.lang } : {}),
        exports: mapParsedExports(parsed),
        imports: parsed.imports.map((item) => item.path),
        signatures: parsed.signatures.map((item) => item.signature),
      };
      writeCachePayload(db, contentHash, parserVersion, payload);
      return payload;
    } catch (error) {
      if (unchanged) {
        // Keep the previous row and symbols rather than dropping facts because
        // a single file became unreadable between walk and parse.
        warnings.push(
          `WARN: Failed to reparse unchanged ${read.relativePath}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return null;
      }
      warnings.push(
        `WARN: Failed to parse ${read.relativePath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }
}

async function readAllFiles(
  rootPath: string,
  files: readonly DiscoveredFile[],
  warnings: string[],
): Promise<ReadFileResult[]> {
  const results: ReadFileResult[] = [];

  for (let index = 0; index < files.length; index += FILE_BATCH_SIZE) {
    const batch = files.slice(index, index + FILE_BATCH_SIZE);
    const settled = await Promise.allSettled(
      batch.map(async (file) => {
        const { content, size } = await safeReadFile(file.absolutePath, {
          expectedSize: file.sizeBytes,
          rootPath,
        });
        return {
          absolutePath: file.absolutePath,
          relativePath: file.relativePath,
          content,
          size,
          mtimeMs: file.mtimeMs,
        } satisfies ReadFileResult;
      }),
    );

    for (let offset = 0; offset < settled.length; offset += 1) {
      const result = settled[offset];
      const file = batch[offset];
      if (result === undefined || file === undefined) {
        continue;
      }
      if (result.status === "fulfilled") {
        results.push(result.value);
      } else {
        warnings.push(
          `WARN: Failed to read ${file.relativePath}: ${
            result.reason instanceof Error ? result.reason.message : String(result.reason)
          }`,
        );
      }
    }
  }

  return results.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

function compareExports(a: ExportInfo, b: ExportInfo): number {
  const byName = a.name.localeCompare(b.name);
  if (byName !== 0) {
    return byName;
  }
  return a.line - b.line;
}

function collectExportChanges(
  filePath: string,
  oldSymbols: readonly SymbolRow[],
  currentExports: readonly ExportInfo[],
  added: IndexExportChange[],
  removed: IndexExportChange[],
  changed: IndexExportChange[],
): void {
  const oldByName = new Map(oldSymbols.map((symbol) => [symbol.name, symbol]));
  const currentByName = new Map(currentExports.map((exp) => [exp.name, exp]));

  for (const exp of currentExports) {
    const previous = oldByName.get(exp.name);
    if (previous === undefined) {
      added.push({ path: filePath, name: exp.name });
      continue;
    }
    const previousSignature = previous.signature ?? undefined;
    if (previous.kind !== exp.kind || previousSignature !== exp.signature) {
      changed.push({ path: filePath, name: exp.name });
    }
  }

  for (const symbol of oldSymbols) {
    if (!currentByName.has(symbol.name)) {
      removed.push({ path: filePath, name: symbol.name });
    }
  }
}

function syncEdges(db: SqliteDatabase, desired: readonly DesiredEdge[]): void {
  const existing = readEdges(db);
  const desiredByKey = new Map(desired.map((edge) => [edgeKey(edge), edge]));
  const existingByKey = new Map(existing.map((edge) => [edgeKey(edge), edge]));

  for (const edge of existing) {
    if (!desiredByKey.has(edgeKey(edge))) {
      db.prepare("DELETE FROM edges WHERE src_id = ? AND dst_id = ? AND kind = ?").run(
        edge.src_id,
        edge.dst_id,
        edge.kind,
      );
    }
  }

  const upsert = db.prepare(
    "INSERT INTO edges (src_id, dst_id, kind, source_path, source_line) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(src_id, dst_id, kind) DO UPDATE SET source_path = excluded.source_path, source_line = excluded.source_line",
  );
  for (const edge of desired) {
    const previous = existingByKey.get(edgeKey(edge));
    if (
      previous !== undefined &&
      previous.source_path === edge.source_path &&
      previous.source_line === edge.source_line
    ) {
      continue;
    }
    upsert.run(edge.src_id, edge.dst_id, edge.kind, edge.source_path, edge.source_line);
  }
}

async function changedPathsSince(rootDir: string, rev: string): Promise<Set<string>> {
  const since = validateSince(rev);
  const git = new GitService(rootDir);
  const paths = await git.getChangedPathsSince(since);
  return new Set(paths);
}

function filterChangesSince(changes: IndexChanges, changedPaths: Set<string>): IndexChanges {
  const keep = (filePath: string): boolean => changedPaths.has(filePath);
  return {
    files: changes.files.filter((change) => keep(change.path)),
    exports_added: changes.exports_added.filter((change) => keep(change.path)),
    exports_removed: changes.exports_removed.filter((change) => keep(change.path)),
    exports_changed: changes.exports_changed.filter((change) => keep(change.path)),
    conflicts: changes.conflicts.filter((conflict) => conflict.path === undefined || keep(conflict.path)),
    warnings: changes.warnings,
  };
}
