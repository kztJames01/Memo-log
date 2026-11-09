// Explicit ticket state transitions and checklist updates.
//
// Only a human (or an agent acting on an explicit human instruction) may move a
// ticket. Nothing here reacts to AI claims or scan results; scan results only
// create tickets. Every transition is appended to `stateHistory` with a
// timestamp and actor, and both the JSON and Markdown renderings are rewritten
// atomically.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { CliError, ExitCode } from "./errors.js";
import { emitReviewSignal } from "./reviewSignals.js";
import { loadTicket, writeTicket } from "./tickets.js";
import { EVIDENCE_MESSAGE, EVIDENCE_PATTERN, TicketSchema, type ChecklistItem, type Ticket, type TicketState } from "../types/ticket.js";

export type TicketAction = "accept" | "done" | "block" | "reopen";

export interface TicketTransitionOptions {
  rootDir: string;
  ticketId: string;
  action: TicketAction;
  reason?: string | undefined;
  /** Override for deterministic tests. */
  now?: string | undefined;
  actor?: "human" | "memo-log" | undefined;
}

export interface TicketTransitionResult {
  ticket: Ticket;
  previousState: TicketState;
}

const TRANSITIONS: Record<TicketAction, readonly TicketState[]> = {
  accept: ["open"],
  done: ["open", "needs_review"],
  block: ["open", "needs_review"],
  reopen: ["blocked", "done"],
};

const NEXT_STATE: Record<TicketAction, TicketState> = {
  accept: "needs_review",
  done: "done",
  block: "blocked",
  reopen: "needs_review",
};

export function transitionTicket(options: TicketTransitionOptions): TicketTransitionResult {
  const ticket = loadTicket(options.rootDir, options.ticketId);
  if (!ticket) {
    throw new CliError(`Ticket not found: ${options.ticketId}`, ExitCode.ConfigError);
  }

  const allowed = TRANSITIONS[options.action];
  if (!allowed.includes(ticket.state)) {
    throw new CliError(
      `Cannot ${options.action} ticket ${ticket.id} from state "${ticket.state}". ` +
        `Allowed from: ${allowed.join(", ")}.`,
      ExitCode.ConfigError,
    );
  }

  if (options.action === "done") {
    const missing = ticket.checklist.filter(
      (item) => item.status !== "done" || item.evidence === undefined,
    );
    if (missing.length > 0) {
      throw new CliError(
        `Cannot mark ticket ${ticket.id} done: ${missing.length} checklist item(s) lack checked-off evidence ` +
          `(${missing.map((item) => item.id).join(", ")}). ` +
          `Use: memo-log ticket ${ticket.id} check <item> <evidence>`,
        ExitCode.ConfigError,
      );
    }
  }

  const reason = options.reason?.trim();
  if (options.action === "block" && (reason === undefined || reason.length === 0)) {
    throw new CliError(
      `Blocking ticket ${ticket.id} requires a short reason: memo-log ticket ${ticket.id} block "reason"`,
      ExitCode.ConfigError,
    );
  }
  if (options.action !== "block" && reason !== undefined) {
    throw new CliError(
      `A reason is only accepted when blocking a ticket (received "${reason}").`,
      ExitCode.ConfigError,
    );
  }

  const now = options.now ?? new Date().toISOString();
  const nextState = NEXT_STATE[options.action];
  // Drop the previous reason first: leaving `blocked` must clear it, and
  // `exactOptionalPropertyTypes` forbids assigning `undefined` explicitly.
  const { blockedReason: _previousReason, supersededBy: _supersededBy, staleReason: _staleReason, ...rest } = ticket;
  const updated = TicketSchema.parse({
    ...rest,
    state: nextState,
    updatedAt: now,
    ...(nextState === "blocked" && reason !== undefined ? { blockedReason: reason } : {}),
    stateHistory: [
      ...ticket.stateHistory,
      { state: nextState, at: now, actor: options.actor ?? "human" },
    ],
  });

  writeTicket(options.rootDir, updated);
  appendActivity(options.rootDir, `${now}\t${options.actor ?? "human"}\t${options.action}\t${ticket.id}`);
  signalReview(options.rootDir, ticket.id, now);
  return { ticket: updated, previousState: ticket.state };
}

export interface MarkChecklistItemOptions {
  rootDir: string;
  ticketId: string;
  /** Checklist item id (`C-...`) or a 1-based index. */
  item: string;
  groupId?: string | undefined;
  bulk?: "all" | "p2_or_lower" | undefined;
  status?: "pending" | "done" | undefined;
  /** Required when status is "done": [file:line], sha, test:<name>, or log:<hash>. */
  evidence?: string | undefined;
  now?: string | undefined;
}

export interface MarkChecklistItemResult {
  ticket: Ticket;
  item: ChecklistItem;
  changed: boolean;
}

export function markChecklistItem(options: MarkChecklistItemOptions): MarkChecklistItemResult {
  const ticket = loadTicket(options.rootDir, options.ticketId);
  if (!ticket) {
    throw new CliError(`Ticket not found: ${options.ticketId}`, ExitCode.ConfigError);
  }

  const targetStatus = options.status ?? "done";
  const indexes = options.bulk !== undefined
    ? ticket.checklist.flatMap((entry, index) => {
      const group = ticket.groups.find((candidate) => candidate.id === entry.groupId);
      return options.bulk === "all" || (group !== undefined && group.risk >= "P2") ? [index] : [];
    })
    : [options.groupId === undefined
      ? resolveChecklistIndex(ticket, options.item)
      : ticket.checklist.findIndex((entry) => entry.groupId === options.groupId)];
  const index = indexes[0] ?? -1;
  const existing = ticket.checklist[index];
  if (!existing || indexes.length === 0) {
    throw new CliError(
      `Checklist item not found in ${ticket.id}: ${options.item}`,
      ExitCode.ConfigError,
    );
  }

  const evidence = options.evidence?.trim();
  if (targetStatus === "done") {
    if (evidence === undefined || evidence.length === 0) {
      throw new CliError(
        `Checking ${existing.id} requires evidence: [file:line], a commit sha, test:<name>, or log:<hash>.`,
        ExitCode.ConfigError,
      );
    }
    if (!EVIDENCE_PATTERN.test(evidence)) {
      throw new CliError(`${EVIDENCE_MESSAGE} (received "${evidence}").`, ExitCode.ConfigError);
    }
  }

  const changed = indexes.some((itemIndex) => {
    const item = ticket.checklist[itemIndex];
    return item?.status !== targetStatus || (targetStatus === "done" && item.evidence !== evidence);
  });
  if (!changed) {
    return { ticket, item: existing, changed: false };
  }

  const now = options.now ?? new Date().toISOString();
  const selected = new Set(indexes);
  const checklist = ticket.checklist.map((item, itemIndex) => {
    if (!selected.has(itemIndex)) return item;
    const { evidence: _old, ...rest } = item;
    return targetStatus === "done" && evidence !== undefined
      ? { ...rest, status: targetStatus, evidence }
      : { ...rest, status: targetStatus };
  });
  const updated = TicketSchema.parse({
    ...ticket,
    updatedAt: now,
    checklist,
  });
  writeTicket(options.rootDir, updated);
  appendActivity(
    options.rootDir,
    `${now}\thuman\tchecklist:${targetStatus}\t${ticket.id}\t${options.groupId ?? options.bulk ?? existing.id}`,
  );
  signalReview(options.rootDir, ticket.id, now);

  return {
    ticket: updated,
    item: checklist[index] as ChecklistItem,
    changed,
  };
}

/** Side log of human and agent actions. Not part of ticket bytes. */
function appendActivity(rootDir: string, line: string): void {
  const dir = join(rootDir, ".memo-log");
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "activity.log"), `${line}\n`, { encoding: "utf8", mode: 0o600 });
}

export function readActivity(rootDir: string): readonly string[] {
  try {
    return readFileSync(join(rootDir, ".memo-log", "activity.log"), "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

function signalReview(rootDir: string, ticketId: string, at: string): void {
  const hash = createHash("sha256").update(`${ticketId}\n${at}`).digest("hex").slice(0, 12);
  emitReviewSignal(rootDir, ticketId, hash);
}

function resolveChecklistIndex(ticket: Ticket, item: string): number {
  const byId = ticket.checklist.findIndex((entry) => entry.id === item);
  if (byId >= 0) {
    return byId;
  }

  const numeric = Number(item);
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= ticket.checklist.length) {
    return numeric - 1;
  }
  return -1;
}

export interface ChecklistProgress {
  done: number;
  total: number;
  pending: number;
}

export function checklistProgress(ticket: Ticket): ChecklistProgress {
  const done = ticket.checklist.filter((item) => item.status === "done").length;
  return { done, total: ticket.checklist.length, pending: ticket.checklist.length - done };
}

export function parseTicketAction(value: string | undefined): TicketAction | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "bounce") {
    return "block";
  }
  if (value === "accept" || value === "done" || value === "block" || value === "reopen") {
    return value;
  }
  throw new CliError(
    `Unknown ticket action "${value}". Use accept, done, block, bounce, or reopen.`,
    ExitCode.ConfigError,
  );
}
