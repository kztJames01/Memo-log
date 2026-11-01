// Session lifecycle storage.
//
// A session captures the state baseline at `session start`, so `session end`
// can diff against the exact starting point even if scans ran in between.
// Everything is local, deterministic, and written atomically.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { CliError, ExitCode } from "./errors.js";
import { writeFileAtomicSync } from "./atomicWrite.js";
import { loadState, STATE_DIR, type StateV2 } from "./diff.js";
import { SessionSchema, type Session } from "../types/ticket.js";

export const SESSION_DIR = join(STATE_DIR, "sessions");
export const CURRENT_SESSION_FILE = "session.json";
const SESSION_ID_PATTERN = /^S-[0-9a-f]{12}$/;

export function isSessionId(value: string): boolean {
  return SESSION_ID_PATTERN.test(value);
}

function assertSessionId(sessionId: string): void {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new CliError(
      `Invalid session id "${sessionId}". Expected S-<12 hex chars>.`,
      ExitCode.ConfigError,
    );
  }
}

export interface SessionPaths {
  current: string;
  sessionsDir: string;
  record: string;
  baseline: string;
}

export function getSessionPaths(rootDir: string, sessionId: string): SessionPaths {
  assertSessionId(sessionId);
  const sessionsDir = join(rootDir, SESSION_DIR);
  return {
    current: join(rootDir, STATE_DIR, CURRENT_SESSION_FILE),
    sessionsDir,
    record: join(sessionsDir, `${sessionId}.json`),
    baseline: join(sessionsDir, `${sessionId}.baseline.json`),
  };
}

function createSessionId(startedAt: string, label: string | undefined): string {
  const hash = createHash("sha256")
    .update(`${startedAt}|${label ?? ""}|${randomUUID()}`)
    .digest("hex")
    .slice(0, 12);
  return `S-${hash}`;
}

export function loadCurrentSession(rootDir: string): Session | null {
  const currentPath = join(rootDir, STATE_DIR, CURRENT_SESSION_FILE);
  const exists = existsSync(currentPath);
  if (!exists) {
    // #region agent log
    fetch("http://127.0.0.1:7760/ingest/54e021d6-904f-4736-8544-68451fde7190", { method: "POST", headers: { "Content-Type": "application/json", "X-Debug-Session-Id": "8092ff" }, body: JSON.stringify({ sessionId: "8092ff", location: "sessions.ts:loadCurrentSession", message: "current session file missing", data: { rootDir, currentPath, exists: false }, timestamp: Date.now(), hypothesisId: "D" }) }).catch(() => {});
    // #endregion
    return null;
  }
  try {
    const parsed = SessionSchema.safeParse(JSON.parse(readFileSync(currentPath, "utf8")));
    // #region agent log
    fetch("http://127.0.0.1:7760/ingest/54e021d6-904f-4736-8544-68451fde7190", { method: "POST", headers: { "Content-Type": "application/json", "X-Debug-Session-Id": "8092ff" }, body: JSON.stringify({ sessionId: "8092ff", location: "sessions.ts:loadCurrentSession", message: "parsed current session", data: { rootDir, currentPath, exists: true, parseOk: parsed.success, issues: parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`), id: parsed.success ? parsed.data.id : undefined, status: parsed.success ? parsed.data.status : undefined }, timestamp: Date.now(), hypothesisId: "A" }) }).catch(() => {});
    // #endregion
    return parsed.success ? parsed.data : null;
  } catch (error) {
    // #region agent log
    fetch("http://127.0.0.1:7760/ingest/54e021d6-904f-4736-8544-68451fde7190", { method: "POST", headers: { "Content-Type": "application/json", "X-Debug-Session-Id": "8092ff" }, body: JSON.stringify({ sessionId: "8092ff", location: "sessions.ts:loadCurrentSession", message: "current session read threw", data: { rootDir, currentPath, error: error instanceof Error ? error.message : String(error) }, timestamp: Date.now(), hypothesisId: "A" }) }).catch(() => {});
    // #endregion
    return null;
  }
}

export function loadSession(rootDir: string, sessionId: string): Session | null {
  const paths = getSessionPaths(rootDir, sessionId);
  if (!existsSync(paths.record)) {
    return null;
  }
  try {
    const parsed = SessionSchema.safeParse(JSON.parse(readFileSync(paths.record, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function loadBaselineState(path: string): StateV2 | null {
  if (!existsSync(path)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      (parsed as { version?: unknown }).version === 2 &&
      typeof (parsed as { files?: unknown }).files === "object"
    ) {
      return parsed as StateV2;
    }
    return null;
  } catch {
    return null;
  }
}

function persistSession(rootDir: string, session: Session): void {
  const paths = getSessionPaths(rootDir, session.id);
  writeFileAtomicSync(paths.record, `${JSON.stringify(session, null, 2)}\n`);
  writeFileAtomicSync(paths.current, `${JSON.stringify(session, null, 2)}\n`);
}

export interface StartSessionOptions {
  rootDir: string;
  label?: string | undefined;
  force?: boolean | undefined;
  now?: string | undefined;
}

export interface StartSessionResult {
  session: Session;
  baselinePath: string;
}

export function startSession(options: StartSessionOptions): StartSessionResult {
  const rootDir = options.rootDir;
  const active = loadCurrentSession(rootDir);
  const now = options.now ?? new Date().toISOString();

  if (active && active.status === "active") {
    if (options.force !== true) {
      throw new CliError(
        `A session is already active (${active.id}). Run \`memo-log session end\` first, or use --force to replace it.`,
        ExitCode.ConfigError,
      );
    }
    const closed: Session = {
      ...active,
      status: "ended",
      endedAt: now,
    };
    persistSession(rootDir, closed);
  }

  const id = createSessionId(now, options.label);
  const paths = getSessionPaths(rootDir, id);
  const baseline = loadState(rootDir);
  writeFileAtomicSync(paths.baseline, `${JSON.stringify(baseline, null, 2)}\n`);

  const session = SessionSchema.parse({
    version: 1,
    id,
    ...(options.label !== undefined ? { label: options.label } : {}),
    status: "active",
    startedAt: now,
    baselineStatePath: paths.baseline,
  });

  persistSession(rootDir, session);
  // #region agent log
  fetch("http://127.0.0.1:7760/ingest/54e021d6-904f-4736-8544-68451fde7190", { method: "POST", headers: { "Content-Type": "application/json", "X-Debug-Session-Id": "8092ff" }, body: JSON.stringify({ sessionId: "8092ff", location: "sessions.ts:startSession", message: "session persisted", data: { rootDir, id: session.id, status: session.status, current: paths.current, record: paths.record, currentExists: existsSync(paths.current), recordExists: existsSync(paths.record) }, timestamp: Date.now(), hypothesisId: "D" }) }).catch(() => {});
  // #endregion
  return { session, baselinePath: paths.baseline };
}

export function completeSession(
  rootDir: string,
  session: Session,
  endedAt: string,
  ticketId: string | undefined,
): Session {
  const completed = SessionSchema.parse({
    ...session,
    status: "ended",
    endedAt,
    ...(ticketId !== undefined ? { ticketId } : {}),
  });
  persistSession(rootDir, completed);
  return completed;
}
