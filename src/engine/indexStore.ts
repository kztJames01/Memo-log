// Long-lived read handle for the local index.
//
// The MCP server opens this once at startup and holds it for the process
// lifetime. WAL mode lets a separate `memo-log index` process keep writing
// while this handle reads. Every method is read-only.
import { existsSync } from "node:fs";

import {
  INDEX_SCHEMA_VERSION,
  indexDbPath,
  openIndexDatabase,
  type SqliteDatabase,
} from "./indexSchema.js";

export interface IndexStatus {
  schema: number;
  files: number;
  symbols: number;
  edges: number;
  last_seq: number;
}

export interface IndexedFile {
  path: string;
  content_hash: string;
  raw_hash: string;
  size: number;
  lang: string | null;
  updated_seq: number;
}

export interface IndexedSymbol {
  id: string;
  path: string;
  name: string;
  kind: string;
  signature: string | null;
  line: number;
}

function fileNodeId(filePath: string): string {
  return `File:${filePath}`;
}

export class IndexStore {
  private constructor(
    private readonly db: SqliteDatabase,
    readonly dbPath: string,
  ) {}

  /** Open an existing index, or return null when it has not been built yet. */
  static async open(rootDir: string): Promise<IndexStore | null> {
    const dbPath = indexDbPath(rootDir);
    if (!existsSync(dbPath)) {
      return null;
    }
    const db = await openIndexDatabase(rootDir);
    return new IndexStore(db, dbPath);
  }

  status(): IndexStatus {
    return {
      schema: INDEX_SCHEMA_VERSION,
      files: this.count("files"),
      symbols: this.count("symbols"),
      edges: this.count("edges"),
      last_seq: this.lastSeq(),
    };
  }

  file(filePath: string): IndexedFile | null {
    const row = this.db
      .prepare(
        "SELECT path, content_hash, raw_hash, size, lang, updated_seq FROM files WHERE path = ?",
      )
      .get(filePath);
    if (!row) {
      return null;
    }
    return {
      path: String(row["path"]),
      content_hash: String(row["content_hash"]),
      raw_hash: String(row["raw_hash"]),
      size: Number(row["size"]),
      lang: row["lang"] === null ? null : String(row["lang"]),
      updated_seq: Number(row["updated_seq"]),
    };
  }

  symbols(filePath: string): IndexedSymbol[] {
    return this.db
      .prepare(
        "SELECT id, path, name, kind, signature, line FROM symbols WHERE path = ? ORDER BY line, name",
      )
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

  /** Files that import `filePath`, sorted by path. */
  dependents(filePath: string): string[] {
    return this.edgeNeighbors("src_id", "dst_id", fileNodeId(filePath));
  }

  /** Files that `filePath` imports, sorted by path. */
  dependencies(filePath: string): string[] {
    return this.edgeNeighbors("dst_id", "src_id", fileNodeId(filePath));
  }

  close(): void {
    this.db.close();
  }

  private count(table: "files" | "symbols" | "edges"): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get();
    return Number(row?.["count"] ?? 0);
  }

  private lastSeq(): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM log").get();
    return Number(row?.["seq"] ?? 0);
  }

  private edgeNeighbors(
    select: "src_id" | "dst_id",
    match: "src_id" | "dst_id",
    nodeId: string,
  ): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT ${select} AS id FROM edges WHERE ${match} = ? AND kind = 'imports' ORDER BY id`,
      )
      .all(nodeId);
    return rows.map((row) => String(row["id"]).replace(/^File:/, ""));
  }
}

export interface OpenedIndex {
  store: IndexStore | null;
  warning: string | null;
}

/**
 * Open the index for a server process. A missing index is normal; a broken or
 * newer index must not take down read-only JSON tools.
 */
export async function openIndexStoreSafely(rootDir: string): Promise<OpenedIndex> {
  try {
    return { store: await IndexStore.open(rootDir), warning: null };
  } catch (error) {
    return {
      store: null,
      warning: `Index unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
