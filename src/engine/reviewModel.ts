// Shared review view models.
//
// The local review page, MCP tools, and CLI all read these deterministic
// structures. Nothing here touches the network or invents facts: every summary
// is derived from a persisted ticket and carries its checklist progress.
import { checklistProgress } from "./ticketCommands.js";
import type { Ticket, TicketState } from "../types/ticket.js";

export type ReviewPriority = "urgent" | "high" | "medium" | "low";

export interface ReviewFilters {
  q: string;
  priority: string;
  category: string;
  state?: TicketState | undefined;
}

export const EMPTY_REVIEW_FILTERS: ReviewFilters = { q: "", priority: "", category: "" };

export const REVIEW_STATE_LABEL: Record<TicketState, string> = {
  open: "Open",
  needs_review: "In review",
  blocked: "Blocked",
  done: "Done",
  superseded: "Superseded",
};

export const REVIEW_STATE_ORDER: readonly TicketState[] = [
  "open",
  "needs_review",
  "blocked",
  "done",
  "superseded",
];

export const REVIEW_QUEUE_ORDER: readonly TicketState[] = [
  "needs_review",
  "open",
  "blocked",
  "done",
  "superseded",
];

export function reviewPriorityOf(ticket: Ticket): ReviewPriority {
  const risk = ticket.groups.reduce<string | undefined>((highest, group) =>
    highest === undefined || group.risk < highest ? group.risk : highest, undefined);
  if (risk === "P0") return "urgent";
  if (risk === "P1") return "high";
  if (risk === "P2") return "medium";
  return "low";
}

export function sortReviewTickets(tickets: readonly Ticket[]): Ticket[] {
  return [...tickets].sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
  );
}

export function reviewCategoriesOf(ticket: Ticket): string[] {
  return [...new Set(ticket.changes.map((change) => change.category))].sort();
}

export function filterReviewTickets(
  tickets: readonly Ticket[],
  filters: ReviewFilters,
): Ticket[] {
  const query = filters.q.trim().toLowerCase();
  return tickets.filter((ticket) => {
    if (filters.state !== undefined && ticket.state !== filters.state) return false;
    if (filters.priority.length > 0 && reviewPriorityOf(ticket) !== filters.priority) return false;
    if (
      filters.category.length > 0 &&
      !reviewCategoriesOf(ticket).includes(filters.category)
    ) {
      return false;
    }
    if (query.length === 0) return true;
    const haystack = [
      ticket.id,
      ticket.title,
      ticket.summary,
      ticket.label ?? "",
      ticket.sessionId ?? "",
      ...reviewCategoriesOf(ticket),
      ...ticket.changes.map((change) => change.path),
    ]
      .join("\n")
      .toLowerCase();
    return haystack.includes(query);
  });
}

export function reviewPrimaryRef(ticket: Ticket): string {
  const firstCheck = ticket.checklist[0]?.ref;
  if (firstCheck !== undefined && firstCheck.length > 0) {
    return firstCheck.replace(/^\[|\]$/g, "");
  }
  const firstChange = ticket.changes[0]?.path;
  return firstChange !== undefined ? `${firstChange}:1` : "no file changes";
}

export function reviewCommitCount(ticket: Ticket): number {
  return ticket.artifacts.filter((artifact) => artifact.kind === "commit").length;
}

export interface ReviewTicketSummary {
  id: string;
  title: string;
  state: TicketState;
  priority: ReviewPriority;
  createdAt: string;
  updatedAt: string;
  sessionId?: string;
  label?: string;
  blockedReason?: string;
  categories: string[];
  changeCount: number;
  /** Zero for tickets generated before grouped review. */
  groupCount: number;
  groups: Array<{
    id: string;
    kind: string;
    risk: string;
    title: string;
    fileCount: number;
    lineCount: number;
  }>;
  checklist: { done: number; total: number };
  primaryRef: string;
  commitCount: number;
}

export function toReviewTicketSummary(ticket: Ticket): ReviewTicketSummary {
  return {
    id: ticket.id,
    title: ticket.title,
    state: ticket.state,
    priority: reviewPriorityOf(ticket),
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    ...(ticket.sessionId !== undefined ? { sessionId: ticket.sessionId } : {}),
    ...(ticket.label !== undefined ? { label: ticket.label } : {}),
    ...(ticket.blockedReason !== undefined ? { blockedReason: ticket.blockedReason } : {}),
    categories: reviewCategoriesOf(ticket),
    changeCount: ticket.changes.length,
    groupCount: ticket.groups.length,
    groups: ticket.groups.map((group) => ({
      id: group.id,
      kind: group.kind,
      risk: group.risk,
      title: group.title,
      fileCount: group.fileCount,
      lineCount: group.lineCount,
    })),
    checklist: checklistProgress(ticket),
    primaryRef: reviewPrimaryRef(ticket),
    commitCount: reviewCommitCount(ticket),
  };
}

export interface ReviewCounts {
  open: number;
  needs_review: number;
  blocked: number;
  done: number;
  superseded: number;
}

export function reviewCounts(tickets: readonly Ticket[]): ReviewCounts {
  const counts: ReviewCounts = { open: 0, needs_review: 0, blocked: 0, done: 0, superseded: 0 };
  for (const ticket of tickets) {
    counts[ticket.state] += 1;
  }
  return counts;
}

export interface ReviewGroup {
  state: TicketState;
  label: string;
  count: number;
  tickets: ReviewTicketSummary[];
}

export interface ReviewInboxModel {
  kind: "memo-log-mcp-inbox";
  schema: 1;
  view: "inbox";
  filters: ReviewFilters;
  total: number;
  visible: number;
  counts: ReviewCounts;
  needsReview: number;
  groups: ReviewGroup[];
  tickets: ReviewTicketSummary[];
}

export interface ReviewBoardModel {
  kind: "memo-log-mcp-board";
  schema: 1;
  view: "board";
  filters: ReviewFilters;
  total: number;
  visible: number;
  counts: ReviewCounts;
  columns: ReviewGroup[];
  tickets: ReviewTicketSummary[];
}

export interface ReviewModelOptions {
  includeDone?: boolean | undefined;
  limit?: number | undefined;
}

function groupTickets(
  tickets: readonly Ticket[],
  order: readonly TicketState[],
  includeDone: boolean,
  keepEmpty = false,
): ReviewGroup[] {
  return order
    .filter((state) => includeDone || (state !== "done" && state !== "superseded"))
    .map((state) => {
      const rows = tickets.filter((ticket) => ticket.state === state);
      return {
        state,
        label: REVIEW_STATE_LABEL[state],
        count: rows.length,
        tickets: rows.map(toReviewTicketSummary),
      };
    })
    .filter((group) => keepEmpty || group.count > 0);
}

export function buildInboxModel(
  tickets: readonly Ticket[],
  filters: ReviewFilters = EMPTY_REVIEW_FILTERS,
  options: ReviewModelOptions = {},
): ReviewInboxModel {
  const includeDone = options.includeDone === true;
  const queue = sortReviewTickets(tickets).filter(
    (ticket) => includeDone || (ticket.state !== "done" && ticket.state !== "superseded"),
  );
  const filtered = filterReviewTickets(queue, filters);
  const visible =
    options.limit !== undefined ? filtered.slice(0, options.limit) : filtered;
  const groups = groupTickets(visible, REVIEW_QUEUE_ORDER, includeDone);
  const counts = reviewCounts(tickets);
  return {
    kind: "memo-log-mcp-inbox",
    schema: 1,
    view: "inbox",
    filters: { ...filters },
    total: queue.length,
    visible: visible.length,
    counts,
    needsReview: counts.open + counts.needs_review,
    groups,
    tickets: groups.flatMap((group) => group.tickets),
  };
}

export function buildBoardModel(
  tickets: readonly Ticket[],
  filters: ReviewFilters = EMPTY_REVIEW_FILTERS,
): ReviewBoardModel {
  const sorted = sortReviewTickets(tickets);
  const filtered = filterReviewTickets(sorted, filters);
  const columns = groupTickets(filtered, REVIEW_STATE_ORDER, true, true);
  return {
    kind: "memo-log-mcp-board",
    schema: 1,
    view: "board",
    filters: { ...filters },
    total: sorted.length,
    visible: filtered.length,
    counts: reviewCounts(tickets),
    columns,
    tickets: columns.flatMap((column) => column.tickets),
  };
}
