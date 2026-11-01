// Conflict rules for the local index (spec section 5).
//
// Everything here is derived from rows in the index database: sessions, reads,
// the monotonic `log`, symbols, edges, and files. Nothing reads the clock, and
// every returned list is sorted by a stable key. Conflicts are reported, never
// merged or resolved.
//
// Hash granularity: `symbols.content_hash` is the hash of the file the symbol
// was parsed from, so a "stale read" means "the file containing this symbol
// changed after you read it". That is coarser than a per-symbol body hash but
// it is exact and verifiable from disk.
import type { Card } from "../types/cards.js";
import { CliError, ExitCode } from "./errors.js";
import type { IndexConflict } from "./indexEngine.js";
import type { SqliteDatabase } from "./indexSchema.js";

export interface IndexSession {
  id: string;
  started_seq: number;
}

export type SymbolWriteResult =
  | { ok: true; seq: number }
  | { ok: false; conflict: IndexConflict };

export interface DetectConflictsOptions {
  /** Restrict session rules to one session. Default: every open session. */
  sessionId?: string | undefined;
  /** Current HEAD sha, enabling the branch-drift rule. */
  headSha?: string | undefined;
  /** Ancestry check; required together with `headSha`. */
  isAncestor?: ((ancestor: string, descendant: string) => Promise<boolean>) | undefined;
  /** Cards to check for drift (rule 5). */
  cards?: readonly Card[] | undefined;
}

interface SymbolInfo {
  id: string;
  path: string;
  name: string;
  hash: string;
  updatedSeq: number;
}

function str(value: unknown): string {
  return String(value);
}

function maxSeq(db: SqliteDatabase): number {
  const row = db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM log").get();
  return Number(row?.["seq"] ?? 0);
}

function appendLog(
  db: SqliteDatabase,
  sessionId: string | null,
  op: string,
  targetId: string | null,
  oldHash: string | null,
  newHash: string | null,
  atCommit: string | null,
): number {
  db.prepare(
    "INSERT INTO log (session_id, op, target_id, old_hash, new_hash, at_commit) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(sessionId, op, targetId, oldHash, newHash, atCommit);
  return maxSeq(db);
}

function inTransaction<T>(db: SqliteDatabase, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** `Symbol:<path>:<line>:<name>` -> parts, or null when the id is not a symbol id. */
function parseSymbolId(id: string): { path: string; name: string } | null {
  const match = /^Symbol:(.+):(\d+):([^:]+)$/.exec(id);
  if (match === null || match[1] === undefined || match[3] === undefined) {
    return null;
  }
  return { path: match[1], name: match[3] };
}

/**
 * Resolve a symbol by id. If the id is gone because the symbol moved to a
 * different line, fall back to the same path + name so a pure line shift is
 * not reported as a removal.
 */
function resolveSymbol(db: SqliteDatabase, symbolId: string): SymbolInfo | null {
  const toInfo = (row: Record<string, unknown>): SymbolInfo => ({
    id: str(row["id"]),
    path: str(row["path"]),
    name: str(row["name"]),
    hash: str(row["content_hash"]),
    updatedSeq: Number(row["updated_seq"]),
  });
  const exact = db
    .prepare("SELECT id, path, name, content_hash, updated_seq FROM symbols WHERE id = ?")
    .get(symbolId);
  if (exact) {
    return toInfo(exact);
  }
  const parts = parseSymbolId(symbolId);
  if (parts === null) {
    return null;
  }
  const moved = db
    .prepare(
      "SELECT id, path, name, content_hash, updated_seq FROM symbols WHERE path = ? AND name = ? ORDER BY line LIMIT 1",
    )
    .get(parts.path, parts.name);
  return moved ? toInfo(moved) : null;
}

/**
 * The hash a writer must expect right now. A `symbol_write` that was accepted
 * after the last index run is newer than the indexed hash, so it wins.
 */
function effectiveHash(db: SqliteDatabase, symbol: SymbolInfo): string {
  const pending = db
    .prepare(
      "SELECT new_hash FROM log WHERE op = 'symbol_write' AND target_id = ? AND seq > ? ORDER BY seq DESC LIMIT 1",
    )
    .get(symbol.id, symbol.updatedSeq);
  return pending?.["new_hash"] != null ? str(pending["new_hash"]) : symbol.hash;
}

/** Who last changed the symbol or its file after `afterSeq`, for conflict details. */
function describeChanger(
  db: SqliteDatabase,
  symbolId: string,
  filePath: string,
  afterSeq: number,
): string {
  const row = db
    .prepare(
      "SELECT seq, session_id, op FROM log WHERE target_id IN (?, ?) AND seq > ? " +
        "AND op IN ('file_added', 'file_modified', 'file_removed', 'symbol_write') ORDER BY seq DESC LIMIT 1",
    )
    .get(symbolId, filePath, afterSeq);
  if (!row) {
    return "an unlogged change";
  }
  const seq = str(row["seq"]);
  return row["session_id"] != null
    ? `session ${str(row["session_id"])} at seq ${seq}`
    : `an index run (${str(row["op"])}) at seq ${seq}`;
}

export function startSession(
  db: SqliteDatabase,
  input: { agent?: string | undefined; baseCommit?: string | undefined } = {},
): IndexSession {
  return inTransaction(db, () => {
    const seq = appendLog(db, null, "session_start", null, null, null, input.baseCommit ?? null);
    const id = `S-${String(seq)}`;
    db.prepare("UPDATE log SET session_id = ?, target_id = ? WHERE seq = ?").run(id, id, seq);
    db.prepare(
      "INSERT INTO sessions (id, agent, started_seq, ended_seq, base_commit) VALUES (?, ?, ?, NULL, ?)",
    ).run(id, input.agent ?? null, seq, input.baseCommit ?? null);
    return { id, started_seq: seq };
  });
}

function requireOpenSession(db: SqliteDatabase, sessionId: string): void {
  const row = db.prepare("SELECT ended_seq FROM sessions WHERE id = ?").get(sessionId);
  if (!row) {
    throw new CliError(`Unknown index session: ${sessionId}`, ExitCode.ConfigError);
  }
  if (row["ended_seq"] != null) {
    throw new CliError(`Index session already ended: ${sessionId}`, ExitCode.ConfigError);
  }
}

export function endSession(db: SqliteDatabase, sessionId: string): number {
  return inTransaction(db, () => {
    requireOpenSession(db, sessionId);
    const seq = appendLog(db, sessionId, "session_end", sessionId, null, null, null);
    db.prepare("UPDATE sessions SET ended_seq = ? WHERE id = ?").run(seq, sessionId);
    return seq;
  });
}

/** Record that `sessionId` has seen the symbol at its current effective hash. */
export function recordRead(
  db: SqliteDatabase,
  sessionId: string,
  symbolId: string,
): { seen_hash: string; seen_seq: number } {
  return inTransaction(db, () => {
    requireOpenSession(db, sessionId);
    const symbol = resolveSymbol(db, symbolId);
    if (symbol === null) {
      throw new CliError(`Unknown symbol: ${symbolId}`, ExitCode.ConfigError);
    }
    const seenHash = effectiveHash(db, symbol);
    const seenSeq = maxSeq(db);
    db.prepare(
      "INSERT INTO reads (session_id, symbol_id, seen_hash, seen_seq) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(session_id, symbol_id) DO UPDATE SET seen_hash = excluded.seen_hash, seen_seq = excluded.seen_seq",
    ).run(sessionId, symbol.id, seenHash, seenSeq);
    return { seen_hash: seenHash, seen_seq: seenSeq };
  });
}

/**
 * Rule 6: compare-and-swap. The write is accepted only when `expectedHash`
 * equals the symbol's current effective hash; otherwise it is rejected with a
 * conflict record and nothing is written. An accepted write is logged as
 * `symbol_write`; the symbols table is only ever updated by an index run, so
 * `verify` can still rebuild it from disk.
 */
export function compareAndSwapSymbol(
  db: SqliteDatabase,
  input: { sessionId: string; symbolId: string; expectedHash: string; newHash: string },
): SymbolWriteResult {
  return inTransaction(db, () => {
    requireOpenSession(db, input.sessionId);
    const symbol = resolveSymbol(db, input.symbolId);
    if (symbol === null) {
      const parts = parseSymbolId(input.symbolId);
      return {
        ok: false,
        conflict: {
          kind: "stale_read",
          ...(parts !== null ? { path: parts.path, symbol: parts.name } : {}),
          sessions: [input.sessionId],
          detail: `Write rejected: ${input.symbolId} no longer exists in the index (expected ${input.expectedHash})`,
        },
      } as const;
    }
    const current = effectiveHash(db, symbol);
    if (current !== input.expectedHash) {
      const sinceSeq = Number(
        db
          .prepare("SELECT seen_seq FROM reads WHERE session_id = ? AND symbol_id = ?")
          .get(input.sessionId, symbol.id)?.["seen_seq"] ?? 0,
      );
      return {
        ok: false,
        conflict: {
          kind: "stale_read",
          path: symbol.path,
          symbol: symbol.name,
          sessions: [input.sessionId],
          detail:
            `Write rejected: ${symbol.path}#${symbol.name} expected ${input.expectedHash} but is ${current}; ` +
            `changed by ${describeChanger(db, symbol.id, symbol.path, sinceSeq)}`,
        },
      } as const;
    }
    const seq = appendLog(db, input.sessionId, "symbol_write", symbol.id, current, input.newHash, null);
    // The writer now holds the newest version, so its own write is not a stale read.
    db.prepare(
      "INSERT INTO reads (session_id, symbol_id, seen_hash, seen_seq) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(session_id, symbol_id) DO UPDATE SET seen_hash = excluded.seen_hash, seen_seq = excluded.seen_seq",
    ).run(input.sessionId, symbol.id, input.newHash, seq);
    return { ok: true, seq } as const;
  });
}

function compareConflicts(a: IndexConflict, b: IndexConflict): number {
  return (
    a.kind.localeCompare(b.kind) ||
    (a.path ?? "").localeCompare(b.path ?? "") ||
    (a.symbol ?? "").localeCompare(b.symbol ?? "") ||
    (a.sessions ?? []).join(",").localeCompare((b.sessions ?? []).join(",")) ||
    a.detail.localeCompare(b.detail)
  );
}

export function sortConflicts(conflicts: readonly IndexConflict[]): IndexConflict[] {
  return [...conflicts].sort(compareConflicts);
}

interface SessionRow {
  id: string;
  startedSeq: number;
  endedSeq: number | null;
  baseCommit: string | null;
}

function loadSessions(db: SqliteDatabase, sessionId: string | undefined): SessionRow[] {
  const rows =
    sessionId === undefined
      ? db
          .prepare(
            "SELECT id, started_seq, ended_seq, base_commit FROM sessions WHERE ended_seq IS NULL ORDER BY id",
          )
          .all()
      : db
          .prepare("SELECT id, started_seq, ended_seq, base_commit FROM sessions WHERE id = ?")
          .all(sessionId);
  return rows.map((row) => ({
    id: str(row["id"]),
    startedSeq: Number(row["started_seq"]),
    endedSeq: row["ended_seq"] == null ? null : Number(row["ended_seq"]),
    baseCommit: row["base_commit"] == null ? null : str(row["base_commit"]),
  }));
}

/** Rule 1: a session read a symbol and its hash has since changed. */
function staleReadConflicts(db: SqliteDatabase, sessions: readonly SessionRow[]): IndexConflict[] {
  const conflicts: IndexConflict[] = [];
  for (const session of sessions) {
    const reads = db
      .prepare("SELECT symbol_id, seen_hash, seen_seq FROM reads WHERE session_id = ? ORDER BY symbol_id")
      .all(session.id);
    for (const read of reads) {
      const symbolId = str(read["symbol_id"]);
      const seenHash = str(read["seen_hash"]);
      const seenSeq = Number(read["seen_seq"]);
      const symbol = resolveSymbol(db, symbolId);
      const parts = parseSymbolId(symbolId);
      if (symbol === null) {
        conflicts.push({
          kind: "stale_read",
          ...(parts !== null ? { path: parts.path, symbol: parts.name } : {}),
          sessions: [session.id],
          detail: `${session.id} read ${symbolId} at ${seenHash}; it no longer exists`,
        });
        continue;
      }
      const current = effectiveHash(db, symbol);
      if (current !== seenHash) {
        conflicts.push({
          kind: "stale_read",
          path: symbol.path,
          symbol: symbol.name,
          sessions: [session.id],
          detail:
            `${session.id} read ${symbol.path}#${symbol.name} at ${seenHash}; now ${current}, ` +
            `changed by ${describeChanger(db, symbol.id, symbol.path, seenSeq)}`,
        });
      }
    }
  }
  return conflicts;
}

/** Rule 2: two overlapping sessions both wrote the same symbol. Flag both, never merge. */
function concurrentEditConflicts(db: SqliteDatabase): IndexConflict[] {
  const writes = db
    .prepare(
      "SELECT l.target_id AS target, l.session_id AS session, s.started_seq AS started, s.ended_seq AS ended " +
        "FROM log l JOIN sessions s ON s.id = l.session_id WHERE l.op = 'symbol_write' ORDER BY l.target_id, l.session_id",
    )
    .all();

  const byTarget = new Map<string, Map<string, { started: number; ended: number | null }>>();
  for (const row of writes) {
    const target = str(row["target"]);
    const sessionsForTarget = byTarget.get(target) ?? new Map();
    sessionsForTarget.set(str(row["session"]), {
      started: Number(row["started"]),
      ended: row["ended"] == null ? null : Number(row["ended"]),
    });
    byTarget.set(target, sessionsForTarget);
  }

  const conflicts: IndexConflict[] = [];
  for (const [target, sessionMap] of [...byTarget.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const ids = [...sessionMap.keys()].sort((a, b) => a.localeCompare(b));
    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) {
        const a = sessionMap.get(ids[i] as string);
        const b = sessionMap.get(ids[j] as string);
        if (a === undefined || b === undefined) {
          continue;
        }
        const overlap =
          a.started <= (b.ended ?? Number.POSITIVE_INFINITY) &&
          b.started <= (a.ended ?? Number.POSITIVE_INFINITY);
        if (!overlap) {
          continue;
        }
        const parts = parseSymbolId(target);
        conflicts.push({
          kind: "concurrent_edit",
          ...(parts !== null ? { path: parts.path, symbol: parts.name } : {}),
          sessions: [ids[i] as string, ids[j] as string],
          detail: `${ids[i] as string} and ${ids[j] as string} both edited ${target} in overlapping sessions`,
        });
      }
    }
  }
  return conflicts;
}

/** Rule 4: a session's base commit is not an ancestor of HEAD. */
async function branchDriftConflicts(
  db: SqliteDatabase,
  sessions: readonly SessionRow[],
  headSha: string,
  isAncestor: (ancestor: string, descendant: string) => Promise<boolean>,
): Promise<IndexConflict[]> {
  const conflicts: IndexConflict[] = [];
  for (const session of sessions) {
    if (session.baseCommit === null) {
      continue;
    }
    const readCount = Number(
      db.prepare("SELECT COUNT(*) AS count FROM reads WHERE session_id = ?").get(session.id)?.["count"] ?? 0,
    );
    if (readCount === 0 || (await isAncestor(session.baseCommit, headSha))) {
      continue;
    }
    conflicts.push({
      kind: "branch_drift",
      sessions: [session.id],
      detail:
        `${session.id} base commit ${session.baseCommit} is not an ancestor of HEAD ${headSha}; ` +
        `${String(readCount)} read(s) unverified`,
    });
  }
  return conflicts;
}

/**
 * Rule 5: a card references something that no longer exists. `[file:line]`
 * refs drift when the file left the index; `sha256:` refs drift when no
 * indexed file or symbol carries that hash any more. The card is flagged,
 * never deleted or edited.
 */
export function cardDriftConflicts(db: SqliteDatabase, cards: readonly Card[]): IndexConflict[] {
  const conflicts: IndexConflict[] = [];
  const fileExists = db.prepare("SELECT 1 AS one FROM files WHERE path = ?");
  const hashExists = db.prepare(
    "SELECT 1 AS one FROM files WHERE content_hash = ?1 OR raw_hash = ?1 " +
      "UNION SELECT 1 FROM symbols WHERE content_hash = ?1 LIMIT 1",
  );

  for (const card of [...cards].sort((a, b) => a.id.localeCompare(b.id))) {
    if (card.replacedBy !== undefined) {
      continue;
    }
    for (const ref of card.refs) {
      const fileRef = /^\[(.+?):(\d+)(?::\d+)?\]$/.exec(ref);
      if (fileRef !== null && fileRef[1] !== undefined) {
        const filePath = fileRef[1].replace(/\\/g, "/");
        if (!fileExists.get(filePath)) {
          conflicts.push({
            kind: "card_drift",
            path: filePath,
            detail: `Card ${card.id} is stale: ${ref} points at a file that is not in the index`,
          });
        }
        continue;
      }
      if (ref.startsWith("sha256:") && !hashExists.get(ref.slice("sha256:".length))) {
        conflicts.push({
          kind: "card_drift",
          detail: `Card ${card.id} is stale: ${ref} matches no indexed file or symbol hash`,
        });
      }
    }
  }
  return conflicts;
}

const MAX_BREAKING_CHANGE_CALLERS = 10;

function formatCallerList(callers: readonly string[]): string {
  if (callers.length <= MAX_BREAKING_CHANGE_CALLERS) {
    return callers.join(", ");
  }
  const shown = callers.slice(0, MAX_BREAKING_CHANGE_CALLERS).join(", ");
  const remaining = callers.length - MAX_BREAKING_CHANGE_CALLERS;
  return `${shown} (+${String(remaining)} more)`;
}

/**
 * Rule 3: an export's signature changed (or it was removed) while other files
 * import its file. Lists importing files; import edges carry no line number
 * yet, so callers are reported at file granularity.
 */
export function breakingChangeConflicts(
  db: SqliteDatabase,
  changes: ReadonlyArray<{ path: string; name: string; change: "changed" | "removed" }>,
): IndexConflict[] {
  const dependentsStmt = db.prepare(
    "SELECT DISTINCT src_id FROM edges WHERE dst_id = ? AND kind = 'imports' ORDER BY src_id",
  );
  const cache = new Map<string, string[]>();
  const conflicts: IndexConflict[] = [];

  for (const item of changes) {
    let callers = cache.get(item.path);
    if (callers === undefined) {
      callers = dependentsStmt
        .all(`File:${item.path}`)
        .map((row) => str(row["src_id"]).replace(/^File:/, ""))
        .filter((caller) => caller !== item.path);
      cache.set(item.path, callers);
    }
    if (callers.length === 0) {
      continue;
    }
    conflicts.push({
      kind: "breaking_change",
      path: item.path,
      symbol: item.name,
      detail: `Export ${item.name} in ${item.path} was ${item.change}; imported by ${formatCallerList(callers)}`,
    });
  }
  return conflicts;
}

/** Run the session-, git-, and card-based rules (1, 2, 4, 5) against the index. */
export async function detectIndexConflicts(
  db: SqliteDatabase,
  options: DetectConflictsOptions = {},
): Promise<IndexConflict[]> {
  const sessions = loadSessions(db, options.sessionId);
  const conflicts: IndexConflict[] = [
    ...staleReadConflicts(db, sessions),
    ...concurrentEditConflicts(db).filter(
      (conflict) =>
        options.sessionId === undefined || (conflict.sessions ?? []).includes(options.sessionId),
    ),
  ];
  if (options.headSha !== undefined && options.isAncestor !== undefined) {
    conflicts.push(
      ...(await branchDriftConflicts(db, sessions, options.headSha, options.isAncestor)),
    );
  }
  if (options.cards !== undefined) {
    conflicts.push(...cardDriftConflicts(db, options.cards));
  }
  return sortConflicts(conflicts);
}
