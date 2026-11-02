// Explicit, reference-only attribution checkpoints stored in the local index.
// The append-only checkpoint records form a per-session SHA-256 hash chain;
// resolved line ranges may move when unchanged content is reformatted.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import { safeReadFile } from "../security/safeRead.js";
import { normalizeRelativePath, resolveSecureRoot } from "../security/pathGuards.js";
import { CliError, ExitCode } from "./errors.js";
import { indexDbPath, openIndexDatabase, type SqliteDatabase } from "./indexSchema.js";
import { loadCurrentSession, loadSession } from "./sessions.js";

export const AttributionCheckpointInputSchema = z.object({
  sessionId: z.string().min(1).max(120),
  agentId: z.string().min(1).max(120),
  model: z.string().min(1).max(120).optional(),
  path: z.string().min(1).max(500),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  prevHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  seq: z.number().int().min(1).optional(),
}).strict().refine((value) => value.endLine >= value.startLine, {
  message: "endLine must be greater than or equal to startLine",
  path: ["endLine"],
});

export type AttributionCheckpointInput = z.infer<typeof AttributionCheckpointInputSchema>;
export type AttributionConfidence = "captured" | "survived_rewrite" | "partial" | "unattributed";

export interface AttributionSpan {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  capturedStartLine: number;
  capturedEndLine: number;
  contentHash: string;
  sessionId: string;
  agentId: string;
  model?: string;
  seq: number;
  prevHash?: string;
  recordHash: string;
  confidence: AttributionConfidence;
}

export interface AttributionCheckpointResult {
  kind: "memo-log-attribution-checkpoint";
  schema: 1;
  span: AttributionSpan;
  chainValid: true;
}

export interface AttributionStatus {
  kind: "memo-log-attribution-status";
  schema: 1;
  sessionId?: string;
  spanCount: number;
  counts: Record<AttributionConfidence, number>;
  chainValid: boolean;
  spans: AttributionSpan[];
}

export interface AttributionRebindResult {
  examined: number;
  rebound: number;
  unattributed: number;
}

interface AttributionRow extends Record<string, unknown> {
  id: string;
  path: string;
  start_line: number;
  end_line: number;
  captured_start_line: number;
  captured_end_line: number;
  content_hash: string;
  match_hash: string;
  token_hashes_json: string;
  session_id: string;
  agent_id: string;
  model: string | null;
  captured_at_seq: number;
  prev_hash: string | null;
  record_hash: string;
  confidence: AttributionConfidence;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function normalizeLf(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

// Keep only hashes of lexical tokens, never source text. This makes a span
// rebindable after whitespace/comment-only rewrites without retaining content.
function tokenHashes(source: string): string[] {
  const tokens = normalizeLf(source).match(/(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|===|!==|=>|\.\.\.|==|!=|<=|>=|&&|\|\||\?\?|\+\+|--|\+=|-=|[^\s])/g) ?? [];
  return tokens
    .filter((token) => !token.startsWith("//") && !token.startsWith("/*"))
    .map((token) => sha256(token));
}

function lexWithLines(source: string): Array<{ hash: string; line: number }> {
  const text = normalizeLf(source);
  const pattern = /(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|===|!==|=>|\.\.\.|==|!=|<=|>=|&&|\|\||\?\?|\+\+|--|\+=|-=|[^\s])/g;
  const result: Array<{ hash: string; line: number }> = [];
  let line = 1;
  let previous = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    line += (text.slice(previous, index).match(/\n/g) ?? []).length;
    const token = match[0];
    if (!token.startsWith("//") && !token.startsWith("/*")) result.push({ hash: sha256(token), line });
    previous = index + token.length;
  }
  return result;
}

function findTokenMatches(tokens: readonly { hash: string }[], needle: readonly string[]): number[] {
  if (needle.length === 0 || tokens.length < needle.length) return [];
  const prefix = new Array<number>(needle.length).fill(0);
  for (let i = 1, matched = 0; i < needle.length; i++) {
    while (matched > 0 && needle[i] !== needle[matched]) matched = prefix[matched - 1]!;
    if (needle[i] === needle[matched]) matched++;
    prefix[i] = matched;
  }
  const matches: number[] = [];
  for (let i = 0, matched = 0; i < tokens.length; i++) {
    while (matched > 0 && tokens[i]!.hash !== needle[matched]) matched = prefix[matched - 1]!;
    if (tokens[i]!.hash === needle[matched]) matched++;
    if (matched === needle.length) {
      matches.push(i - needle.length + 1);
      matched = prefix[matched - 1]!;
    }
  }
  return matches;
}

function recordHash(record: {
  sessionId: string;
  agentId: string;
  model?: string;
  path: string;
  startLine: number;
  endLine: number;
  contentHash: string;
  matchHash: string;
  seq: number;
  prevHash?: string;
}): string {
  // Explicitly ordered properties keep canonical bytes stable across runtimes.
  return sha256(JSON.stringify({
    sessionId: record.sessionId,
    agentId: record.agentId,
    ...(record.model !== undefined ? { model: record.model } : {}),
    path: record.path,
    startLine: record.startLine,
    endLine: record.endLine,
    contentHash: record.contentHash,
    matchHash: record.matchHash,
    seq: record.seq,
    ...(record.prevHash !== undefined ? { prevHash: record.prevHash } : {}),
  }));
}

function spanFromRow(row: AttributionRow): AttributionSpan {
  return {
    id: row.id,
    path: row.path,
    startLine: Number(row.start_line),
    endLine: Number(row.end_line),
    capturedStartLine: Number(row.captured_start_line),
    capturedEndLine: Number(row.captured_end_line),
    contentHash: row.content_hash,
    sessionId: row.session_id,
    agentId: row.agent_id,
    ...(row.model !== null ? { model: row.model } : {}),
    seq: Number(row.captured_at_seq),
    ...(row.prev_hash !== null ? { prevHash: row.prev_hash } : {}),
    recordHash: row.record_hash,
    confidence: row.confidence,
  };
}

function rowsFor(db: SqliteDatabase, sessionId?: string, filePath?: string): AttributionRow[] {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (sessionId !== undefined) {
    conditions.push("session_id = ?");
    params.push(sessionId);
  }
  if (filePath !== undefined) {
    conditions.push("path = ?");
    params.push(filePath);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  return db.prepare(
    `SELECT id, path, start_line, end_line, captured_start_line, captured_end_line,
      content_hash, match_hash, token_hashes_json, session_id, agent_id, model, captured_at_seq,
      prev_hash, record_hash, confidence
     FROM attribution_spans ${where}
     ORDER BY session_id, captured_at_seq, path, start_line, id`,
  ).all(...params) as AttributionRow[];
}

function chainIsValid(rows: readonly AttributionRow[]): boolean {
  const tails = new Map<string, { seq: number; hash: string }>();
  for (const row of rows) {
    const prior = tails.get(row.session_id);
    const expectedSeq = (prior?.seq ?? 0) + 1;
    const previousHash = prior?.hash;
    const captured = {
      sessionId: row.session_id,
      agentId: row.agent_id,
      ...(row.model !== null ? { model: row.model } : {}),
      path: row.path,
      startLine: Number(row.captured_start_line),
      endLine: Number(row.captured_end_line),
      contentHash: row.content_hash,
      matchHash: row.match_hash,
      seq: Number(row.captured_at_seq),
      ...(row.prev_hash !== null ? { prevHash: row.prev_hash } : {}),
    };
    if (
      Number(row.captured_at_seq) !== expectedSeq ||
      row.prev_hash !== (previousHash ?? null) ||
      recordHash(captured) !== row.record_hash
    ) return false;
    tails.set(row.session_id, { seq: expectedSeq, hash: row.record_hash });
  }
  return true;
}

async function readWholeFile(rootDir: string, relativePath: string): Promise<{ source: string; lines: string[] }> {
  if (path.isAbsolute(relativePath) || relativePath.replace(/\\/g, "/").split("/").includes("..")) {
    throw new CliError("Attribution path must be a repository-relative path without traversal.", ExitCode.SecurityError);
  }
  const normalizedPath = normalizeRelativePath(relativePath);
  if (normalizedPath.length === 0) {
    throw new CliError("Attribution path must name a file inside the repository.", ExitCode.SecurityError);
  }
  const secureRoot = await resolveSecureRoot(rootDir);
  const absolutePath = path.resolve(secureRoot, normalizedPath);
  const read = await safeReadFile(absolutePath, { rootPath: secureRoot });
  const source = normalizeLf(read.content);
  const lines = source.split("\n");
  return { source, lines };
}

async function readSpanContent(rootDir: string, relativePath: string, startLine: number, endLine: number): Promise<{ source: string; lines: string[]; text: string }> {
  const read = await readWholeFile(rootDir, relativePath);
  if (endLine > read.lines.length) {
    throw new CliError(`Attribution line range ${startLine}-${endLine} exceeds ${normalizeRelativePath(relativePath)} (${read.lines.length} lines).`, ExitCode.ConfigError);
  }
  return { ...read, text: read.lines.slice(startLine - 1, endLine).join("\n") };
}

export async function checkpointAttribution(
  rootDir: string,
  inputValue: unknown,
): Promise<AttributionCheckpointResult> {
  const input = AttributionCheckpointInputSchema.parse(inputValue);
  if (!loadSession(rootDir, input.sessionId) && loadCurrentSession(rootDir)?.id !== input.sessionId) {
    throw new CliError(`Session not found: ${input.sessionId}`, ExitCode.ConfigError);
  }
  const { text } = await readSpanContent(rootDir, input.path, input.startLine, input.endLine);
  const contentHash = sha256(text);
  const hashes = tokenHashes(text);
  if (hashes.length === 0 || hashes.length > 100_000) {
    throw new CliError("Attribution span must contain between 1 and 100,000 lexical tokens.", ExitCode.ConfigError);
  }
  if (input.contentHash !== undefined && input.contentHash !== contentHash) {
    throw new CliError("Attribution contentHash does not match the current file range.", ExitCode.ConfigError);
  }
  const normalizedPath = normalizeRelativePath(input.path);
  const db = await openIndexDatabase(rootDir);
  try {
    db.exec("BEGIN IMMEDIATE");
    const tail = db.prepare(
      "SELECT captured_at_seq, record_hash FROM attribution_spans WHERE session_id = ? ORDER BY captured_at_seq DESC LIMIT 1",
    ).get(input.sessionId);
    const seq = Number(tail?.["captured_at_seq"] ?? 0) + 1;
    const prevHash = tail?.["record_hash"] === undefined ? undefined : String(tail["record_hash"]);
    if (input.seq !== undefined && input.seq !== seq) {
      throw new CliError(`Attribution sequence mismatch: expected ${seq}, received ${input.seq}.`, ExitCode.ConfigError);
    }
    if (input.prevHash !== undefined && input.prevHash !== prevHash) {
      throw new CliError("Attribution prevHash does not match the current session chain head.", ExitCode.ConfigError);
    }
    const record = {
      sessionId: input.sessionId,
      agentId: input.agentId,
      ...(input.model !== undefined ? { model: input.model } : {}),
      path: normalizedPath,
      startLine: input.startLine,
      endLine: input.endLine,
      contentHash,
      matchHash: sha256(JSON.stringify(hashes)),
      seq,
      ...(prevHash !== undefined ? { prevHash } : {}),
    };
    const hash = recordHash(record);
    const id = `A:${hash.slice(0, 16)}`;
    db.prepare(
      `INSERT INTO attribution_spans
       (id, path, start_line, end_line, captured_start_line, captured_end_line,
        content_hash, match_hash, token_hashes_json, session_id, agent_id, model, captured_at_seq,
        prev_hash, record_hash, confidence)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'captured')`,
    ).run(
      id, normalizedPath, input.startLine, input.endLine, input.startLine, input.endLine,
      contentHash, sha256(JSON.stringify(hashes)), JSON.stringify(hashes), input.sessionId, input.agentId, input.model ?? null,
      seq, prevHash ?? null, hash,
    );
    db.exec("COMMIT");
    return {
      kind: "memo-log-attribution-checkpoint",
      schema: 1,
      span: {
        id,
        path: normalizedPath,
        startLine: input.startLine,
        endLine: input.endLine,
        capturedStartLine: input.startLine,
        capturedEndLine: input.endLine,
        contentHash,
        sessionId: input.sessionId,
        agentId: input.agentId,
        ...(input.model !== undefined ? { model: input.model } : {}),
        seq,
        ...(prevHash !== undefined ? { prevHash } : {}),
        recordHash: hash,
        confidence: "captured",
      },
      chainValid: true,
    };
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
    throw error;
  } finally {
    db.close();
  }
}

export async function listAttributionSpans(
  rootDir: string,
  options: { sessionId?: string | undefined; path?: string | undefined } = {},
): Promise<AttributionSpan[]> {
  const file = indexDbPath(rootDir);
  if (!existsSync(file)) return [];
  const db = await openIndexDatabase(rootDir);
  try {
    const normalized = options.path !== undefined ? normalizeRelativePath(options.path) : undefined;
    return rowsFor(db, options.sessionId, normalized).map(spanFromRow);
  } finally {
    db.close();
  }
}

export async function attributionStatus(
  rootDir: string,
  sessionId?: string,
): Promise<AttributionStatus> {
  const file = indexDbPath(rootDir);
  const spans = await listAttributionSpans(rootDir, { ...(sessionId !== undefined ? { sessionId } : {}) });
  let valid = true;
  if (existsSync(file)) {
    const db = await openIndexDatabase(rootDir);
    try { valid = chainIsValid(rowsFor(db, sessionId)); } finally { db.close(); }
  }
  const counts: Record<AttributionConfidence, number> = {
    captured: 0, survived_rewrite: 0, partial: 0, unattributed: 0,
  };
  for (const span of spans) counts[span.confidence]++;
  return {
    kind: "memo-log-attribution-status",
    schema: 1,
    ...(sessionId !== undefined ? { sessionId } : {}),
    spanCount: spans.length,
    counts,
    chainValid: valid,
    spans,
  };
}

export async function rebindAttributionSpans(
  rootDir: string,
  paths?: readonly string[],
  sessionId?: string,
): Promise<AttributionRebindResult> {
  const file = indexDbPath(rootDir);
  if (!existsSync(file)) return { examined: 0, rebound: 0, unattributed: 0 };
  const normalizedPaths = paths === undefined ? undefined : [...new Set(paths.map(normalizeRelativePath))].sort();
  const db = await openIndexDatabase(rootDir);
  try {
    const allRows = rowsFor(db, sessionId);
    const targets = normalizedPaths === undefined
      ? allRows
      : allRows.filter((row) => normalizedPaths.includes(row.path));
    const contentByPath = new Map<string, { lines: string[]; tokens: Array<{ hash: string; line: number }> } | null>();
    for (const row of targets) {
      if (contentByPath.has(row.path)) continue;
      try {
        const read = await readWholeFile(rootDir, row.path);
        contentByPath.set(row.path, { lines: read.lines, tokens: lexWithLines(read.source) });
      } catch {
        contentByPath.set(row.path, null);
      }
    }

    const updates: Array<{ id: string; start: number; end: number; confidence: AttributionConfidence }> = [];
    let rebound = 0;
    let unattributed = 0;
    for (const row of targets) {
      const current = contentByPath.get(row.path);
      if (!current) {
        if (row.confidence !== "unattributed") unattributed++;
        updates.push({ id: row.id, start: Number(row.start_line), end: Number(row.end_line), confidence: "unattributed" });
        continue;
      }
      let needle: string[];
      try { needle = JSON.parse(row.token_hashes_json) as string[]; } catch { needle = []; }
      if (needle.length === 0 || sha256(JSON.stringify(needle)) !== row.match_hash) {
        unattributed++;
        updates.push({ id: row.id, start: Number(row.start_line), end: Number(row.end_line), confidence: "unattributed" });
        continue;
      }
      const matches = findTokenMatches(current.tokens, needle);
      if (matches.length === 0) {
        unattributed++;
        updates.push({ id: row.id, start: Number(row.start_line), end: Number(row.end_line), confidence: "unattributed" });
        continue;
      }
      matches.sort((a, b) => Math.abs(current.tokens[a]!.line - Number(row.start_line)) - Math.abs(current.tokens[b]!.line - Number(row.start_line)) || a - b);
      const best = matches[0]!;
      const second = matches[1];
      if (second !== undefined && Math.abs(current.tokens[best]!.line - Number(row.start_line)) === Math.abs(current.tokens[second]!.line - Number(row.start_line))) {
        unattributed++;
        updates.push({ id: row.id, start: Number(row.start_line), end: Number(row.end_line), confidence: "unattributed" });
        continue;
      }
      const start = current.tokens[best]!.line;
      const end = current.tokens[best + needle.length - 1]!.line;
      const sameRange = start === Number(row.start_line) && end === Number(row.end_line);
      const text = current.lines.slice(start - 1, end).join("\n");
      const confidence: AttributionConfidence = sameRange && sha256(text) === row.content_hash
        ? "captured"
        : "survived_rewrite";
      if (confidence === "survived_rewrite") rebound++;
      updates.push({ id: row.id, start, end, confidence });
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const update = db.prepare("UPDATE attribution_spans SET start_line = ?, end_line = ?, confidence = ? WHERE id = ?");
      for (const row of updates) update.run(row.start, row.end, row.confidence, row.id);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return { examined: targets.length, rebound, unattributed };
  } finally {
    db.close();
  }
}
