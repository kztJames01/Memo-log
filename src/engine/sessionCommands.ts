// Session lifecycle orchestration.
//
// `session start` snapshots the current state; `session end` rescans, computes
// a deterministic diff against that snapshot, materializes a ticket, and writes
// both JSON and Markdown. No MEMO_LOG output is rewritten by these commands.
import { join } from "node:path";
import { listAttributionSpans, rebindAttributionSpans } from "./attribution.js";

import { CliError, ExitCode } from "./errors.js";
import { GitService } from "./git.js";
import {
  buildCurrentState,
  diffStates,
  writeStateAtomic,
} from "./diff.js";
import { detectBreakingChangesWithRust } from "./rustCore.js";
import {
  collectStructuralScan,
  type StructuralScanDetails,
} from "./scan.js";
import {
  completeSession,
  getSessionPaths,
  loadBaselineState,
  loadCurrentSession,
  loadSession,
  startSession,
} from "./sessions.js";
import {
  materializeTicket,
  writeTicket,
  type WriteTicketResult,
} from "./tickets.js";
import type { LoadedAiMemoryConfig } from "./config.js";
import type { Session } from "../types/ticket.js";

export interface SessionCommandResult {
  session: Session;
  ticket?: WriteTicketResult | undefined;
  diffSummary?: string | undefined;
  breakingChangeCount: number;
  warnings?: string[] | undefined;
}

function scanDetailsForConfig(
  loadedConfig: LoadedAiMemoryConfig,
): Promise<StructuralScanDetails> {
  const config = loadedConfig.config;
  return collectStructuralScan(
    loadedConfig.rootDir,
    {
      timeoutMs: config.timeoutMs,
      maxDepth: config.maxDepth,
      maxFileSizeBytes: config.maxFileSizeBytes,
      excludes: [...config.exclude],
    },
    {
      filter: config.filter,
      trackTypes: config.trackTypes,
      corePaths: config.corePaths,
    },
  );
}

export interface StartSessionCommandOptions {
  rootDir: string;
  label?: string | undefined;
  force?: boolean | undefined;
}

export function runSessionStart(options: StartSessionCommandOptions): SessionCommandResult {
  const started = startSession({
    rootDir: options.rootDir,
    ...(options.label !== undefined ? { label: options.label } : {}),
    ...(options.force !== undefined ? { force: options.force } : {}),
  });

  return {
    session: started.session,
    breakingChangeCount: 0,
  };
}

export interface EndSessionCommandOptions {
  loadedConfig: LoadedAiMemoryConfig;
}

export async function runSessionEnd(
  options: EndSessionCommandOptions,
): Promise<SessionCommandResult> {
  const rootDir = options.loadedConfig.rootDir;
  const active = loadCurrentSession(rootDir);
  if (!active) {
    throw new CliError(
      "No active session. Run `memo-log session start [label]` first.",
      ExitCode.ConfigError,
    );
  }
  if (active.status !== "active") {
    throw new CliError(
      `Session ${active.id} is already ended. Run \`memo-log session start\` to begin a new one.`,
      ExitCode.ConfigError,
    );
  }

  const baseline = loadBaselineState(active.baselineStatePath);
  const scan = await scanDetailsForConfig(options.loadedConfig);
  const diffResult = diffStates(scan.extracts, baseline);
  const breakingChanges = detectBreakingChangesWithRust(baseline, scan.extracts, {
    mode: options.loadedConfig.config.rustCore,
    cwd: rootDir,
  });
  const endedAt = new Date().toISOString();

  const changed = diffResult.changes.some((change) => change.changeType !== "UNTOUCHED");
  if (!changed) {
    await rebindAttributionSpans(rootDir, undefined, active.id);
    const completed = completeSession(rootDir, active, endedAt, undefined);
    writeStateAtomic(buildCurrentState(scan.extracts), rootDir);
    return {
      session: completed,
      breakingChangeCount: 0,
      diffSummary: "no changes",
    };
  }

  const baseCommit = await new GitService(rootDir).getHeadSha();
  const materialized = materializeTicket({
    session: active,
    diffResult,
    extracts: scan.extracts,
    breakingChanges,
    weights: options.loadedConfig.config.ranking.weights,
    generatedAt: endedAt,
    baselineMissing: baseline === null || Object.keys(baseline.files).length === 0,
    ...(baseCommit !== undefined ? { baseCommit } : {}),
  });
  const written = writeTicket(rootDir, materialized.ticket);
  await rebindAttributionSpans(rootDir, materialized.ticket.groups.flatMap((group) => group.audit.map((ref) => ref.path)), active.id);
  const attribution = await listAttributionSpans(rootDir, { sessionId: active.id });
  const warnings = materialized.ticket.groups
    .filter((group) => group.risk === "P0")
    .filter((group) => !group.audit.some((ref) => attribution.some((span) =>
      span.path === ref.path && span.startLine <= ref.endLine && span.endLine >= ref.startLine && span.confidence !== "unattributed",
    )))
    .map((group) => `P0 group ${group.id} has no captured attribution coverage; review it manually.`);
  const completed = completeSession(rootDir, active, endedAt, written.ticket.id);
  writeStateAtomic(buildCurrentState(scan.extracts), rootDir);

  return {
    session: completed,
    ticket: written,
    diffSummary: materialized.ticket.summary,
    breakingChangeCount: breakingChanges.length,
    warnings,
  };
}

export interface SessionStatusResult {
  session: Session | null;
  baselinePath?: string | undefined;
  ticketsDir: string;
}

export function runSessionStatus(rootDir: string, sessionId?: string): SessionStatusResult {
  const session = sessionId
    ? loadSession(rootDir, sessionId)
    : loadCurrentSession(rootDir);
  if (sessionId && !session) {
    throw new CliError(`Session not found: ${sessionId}`, ExitCode.ConfigError);
  }

  const result: SessionStatusResult = {
    session,
    ticketsDir: join(rootDir, ".memo-log", "tickets"),
  };
  if (session) {
    result.baselinePath = getSessionPaths(rootDir, session.id).baseline;
  }
  return result;
}
