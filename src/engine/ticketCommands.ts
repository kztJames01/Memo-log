// Explicit ticket state transitions and checklist updates.
//
// Only a human (or an agent acting on an explicit human instruction) may move a
// ticket. Nothing here reacts to AI claims or scan results; scan results only
// create tickets. Every transition is appended to `stateHistory` with a
// timestamp and actor, and both the JSON and Markdown renderings are rewritten
// atomically.
import { CliError, ExitCode } from "./errors.js";
import { loadTicket, writeTicket } from "./tickets.js";
import { TicketSchema, type ChecklistItem, type Ticket, type TicketState } from "../types/ticket.js";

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
  const { blockedReason: _previousReason, ...rest } = ticket;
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
  return { ticket: updated, previousState: ticket.state };
}

export interface MarkChecklistItemOptions {
  rootDir: string;
  ticketId: string;
  /** Checklist item id (`C-...`) or a 1-based index. */
  item: string;
  status?: "pending" | "done" | undefined;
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
  const index = resolveChecklistIndex(ticket, options.item);
  const existing = ticket.checklist[index];
  if (!existing) {
    throw new CliError(
      `Checklist item not found in ${ticket.id}: ${options.item}`,
      ExitCode.ConfigError,
    );
  }

  if (existing.status === targetStatus) {
    return { ticket, item: existing, changed: false };
  }

  const now = options.now ?? new Date().toISOString();
  const checklist = ticket.checklist.map((item, itemIndex) =>
    itemIndex === index ? { ...item, status: targetStatus } : item,
  );
  const updated = TicketSchema.parse({
    ...ticket,
    updatedAt: now,
    checklist,
  });
  writeTicket(options.rootDir, updated);

  return {
    ticket: updated,
    item: checklist[index] as ChecklistItem,
    changed: true,
  };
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
  if (value === "accept" || value === "done" || value === "block" || value === "reopen") {
    return value;
  }
  throw new CliError(
    `Unknown ticket action "${value}". Use accept, done, block, or reopen.`,
    ExitCode.ConfigError,
  );
}
