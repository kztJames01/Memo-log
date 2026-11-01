// Canonical, engine-independent dump of an index database.
//
// The parity gate compares engines by dumping each one's database through this
// function and diffing the JSON byte-for-byte. Only facts derived from file
// contents are included. Anything that depends on the machine, the clock, or
// run history (`mtime_ms`, `parsed_at_commit`, sequence numbers, log rows,
// parse-cache payloads) is left out on purpose.
import type { SqliteDatabase } from "./indexSchema.js";

export interface IndexDump {
  files: Array<{
    path: string;
    content_hash: string;
    raw_hash: string;
    size: number;
    lang: string | null;
  }>;
  symbols: Array<{
    path: string;
    name: string;
    kind: string;
    signature: string | null;
    line: number;
    content_hash: string;
  }>;
  edges: Array<{
    src_id: string;
    dst_id: string;
    kind: string;
    source_path: string;
    source_line: number | null;
  }>;
}

// Ordering is by plain code-unit comparison in SQLite (BINARY collation), not
// locale rules, so any engine can reproduce it exactly.
export function dumpIndex(db: SqliteDatabase): IndexDump {
  return {
    files: db
      .prepare(
        "SELECT path, content_hash, raw_hash, size, lang FROM files ORDER BY path",
      )
      .all()
      .map((row) => ({
        path: String(row["path"]),
        content_hash: String(row["content_hash"]),
        raw_hash: String(row["raw_hash"]),
        size: Number(row["size"]),
        lang: row["lang"] === null ? null : String(row["lang"]),
      })),
    symbols: db
      .prepare(
        "SELECT path, name, kind, signature, line, content_hash FROM symbols ORDER BY path, line, name, kind",
      )
      .all()
      .map((row) => ({
        path: String(row["path"]),
        name: String(row["name"]),
        kind: String(row["kind"]),
        signature: row["signature"] === null ? null : String(row["signature"]),
        line: Number(row["line"]),
        content_hash: String(row["content_hash"]),
      })),
    edges: db
      .prepare(
        "SELECT src_id, dst_id, kind, source_path, source_line FROM edges ORDER BY src_id, dst_id, kind",
      )
      .all()
      .map((row) => ({
        src_id: String(row["src_id"]),
        dst_id: String(row["dst_id"]),
        kind: String(row["kind"]),
        source_path: String(row["source_path"]),
        source_line: row["source_line"] === null ? null : Number(row["source_line"]),
      })),
  };
}

export function serializeIndexDump(dump: IndexDump): string {
  return `${JSON.stringify(dump, null, 2)}\n`;
}

