// SQLite schema and migrations for the local index.
//
// The index lives beside the existing JSON state under `.memo-log/`. It is a
// derived artifact: every row carries the hash it was derived from, and
// `memo-log index` can rebuild it from disk at any time.
//
// `node:sqlite` is loaded dynamically so commands that do not use the index
// still run on older Node versions with a clear error instead of a module-load
// crash. The index itself requires Node >= 22.13.0.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { CliError, ExitCode } from "./errors.js";

export const INDEX_SCHEMA_VERSION = 3;
export const INDEX_DIR = ".memo-log";
export const INDEX_DB_FILE = "index.sqlite";

/** Bump when parser output changes shape, not when file contents change. */
export const INDEX_PARSER_VERSION = "1";

export function indexDbPath(rootDir: string): string {
  return join(rootDir, INDEX_DIR, INDEX_DB_FILE);
}

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  raw_hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  lang TEXT,
  parsed_at_commit TEXT,
  updated_seq INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS parse_cache (
  content_hash TEXT PRIMARY KEY,
  parser_version TEXT NOT NULL,
  exports_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS symbols (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  signature TEXT,
  line INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  updated_seq INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS edges (
  src_id TEXT NOT NULL,
  dst_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  source_path TEXT NOT NULL,
  source_line INTEGER,
  PRIMARY KEY (src_id, dst_id, kind)
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  agent TEXT,
  started_seq INTEGER NOT NULL,
  ended_seq INTEGER,
  base_commit TEXT
);

CREATE TABLE IF NOT EXISTS reads (
  session_id TEXT NOT NULL,
  symbol_id TEXT NOT NULL,
  seen_hash TEXT NOT NULL,
  seen_seq INTEGER NOT NULL,
  PRIMARY KEY (session_id, symbol_id)
);

CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL,
  body_ref TEXT NOT NULL,
  supersedes TEXT,
  content_hash TEXT NOT NULL,
  created_seq INTEGER NOT NULL,
  session_id TEXT
);

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS done_when (
  ticket_id TEXT NOT NULL,
  item TEXT NOT NULL,
  evidence_ref TEXT,
  evidence_hash TEXT
);

CREATE TABLE IF NOT EXISTS log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT,
  op TEXT NOT NULL,
  target_id TEXT,
  old_hash TEXT,
  new_hash TEXT,
  at_commit TEXT
);

CREATE INDEX IF NOT EXISTS symbols_by_path ON symbols(path);
CREATE INDEX IF NOT EXISTS edges_by_source ON edges(source_path);
CREATE INDEX IF NOT EXISTS log_by_target ON log(target_id);
`;

// v2 adds the walk mtime. It is a read hint only: the content hash still
// decides whether a file changed, so a stale mtime cannot change the output.
const MIGRATION_V2 = `
ALTER TABLE files ADD COLUMN mtime_ms INTEGER;
`;

const MIGRATION_V3 = `
CREATE TABLE IF NOT EXISTS attribution_spans (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  captured_start_line INTEGER NOT NULL,
  captured_end_line INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  match_hash TEXT NOT NULL,
  token_hashes_json TEXT NOT NULL,
  session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  model TEXT,
  captured_at_seq INTEGER NOT NULL,
  prev_hash TEXT,
  record_hash TEXT NOT NULL,
  confidence TEXT NOT NULL,
  UNIQUE(session_id, captured_at_seq)
);
CREATE INDEX IF NOT EXISTS attribution_by_path ON attribution_spans(path, start_line, end_line);
CREATE INDEX IF NOT EXISTS attribution_by_session ON attribution_spans(session_id, captured_at_seq);
`;

const MIGRATIONS: readonly { version: number; sql: string }[] = [
  { version: 1, sql: SCHEMA_V1 },
  { version: 2, sql: MIGRATION_V2 },
  { version: 3, sql: MIGRATION_V3 },
];

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Record<string, unknown>[];
  };
  close(): void;
}

export interface OpenIndexOptions {
  /** Override for tests. Defaults to `<rootDir>/.memo-log/index.sqlite`. */
  dbPath?: string | undefined;
}

function readUserVersion(db: SqliteDatabase): number {
  const row = db.prepare("PRAGMA user_version").get();
  const value = row?.["user_version"];
  return typeof value === "number" ? value : 0;
}

function migrate(db: SqliteDatabase): void {
  const current = readUserVersion(db);
  if (current > INDEX_SCHEMA_VERSION) {
    throw new CliError(
      `Index schema ${String(current)} is newer than this memo-log build supports (${String(INDEX_SCHEMA_VERSION)}). Upgrade memo-log.`,
      ExitCode.ConfigError,
    );
  }

  for (const migration of MIGRATIONS) {
    if (current >= migration.version) {
      continue;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migration.sql);
      db.exec(`PRAGMA user_version = ${String(migration.version)}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

/**
 * Open (and migrate) the index database. The caller owns the handle and must
 * close it. WAL allows one writer plus concurrent readers.
 */
export async function openIndexDatabase(
  rootDir: string,
  options: OpenIndexOptions = {},
): Promise<SqliteDatabase> {
  const dbPath = options.dbPath ?? indexDbPath(rootDir);
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  // `process.getBuiltinModule` keeps the bundler from rewriting `node:sqlite`
  // into a package lookup, and lets unsupported Node versions fail clearly.
  const sqlite = process.getBuiltinModule("node:sqlite") as unknown as
    | { DatabaseSync: new (path: string, options?: Record<string, unknown>) => SqliteDatabase }
    | undefined;
  if (sqlite === undefined) {
    throw new CliError(
      "The index requires Node >= 22.13.0 with the built-in node:sqlite module.",
      ExitCode.ConfigError,
    );
  }
  const DatabaseSync = sqlite.DatabaseSync;

  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export type { SqliteDatabase };
