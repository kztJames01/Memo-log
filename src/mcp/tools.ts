// MCP tool implementations.
//
// Every response is derived from local files only: MEMO_LOG.json, the parse
// cache, sessions, and tickets. No network call, model call, or shell command
// happens here. Read-only tools return stable JSON; the single write tool
// (`mark_checklist_item`) only acts when an agent or human explicitly calls it.
import { z } from "zod";

import { CliError, ExitCode } from "../engine/errors.js";
import { loadEffectiveConfig } from "../engine/config.js";
import {
  checklistProgress,
  markChecklistItem,
} from "../engine/ticketCommands.js";
import { loadTicket, loadTickets } from "../engine/tickets.js";
import {
  loadCurrentSession,
  loadSession,
} from "../engine/sessions.js";
import { buildQueryPayload, loadTicketList } from "../cli/query.js";
import { CategorySchema } from "../types/categories.js";
import {
  TicketStateSchema,
  type Ticket,
} from "../types/ticket.js";

export interface ToolContext {
  rootDir: string;
  /**
   * Write tools are opt-in. The server only advertises and executes
   * `mark_checklist_item` when this is explicitly enabled.
   */
  allowWrites?: boolean | undefined;
}

const ListTicketsArgsSchema = z
  .object({
    limit: z.number().int().min(1).max(100).optional(),
    state: TicketStateSchema.optional(),
    category: CategorySchema.optional(),
  })
  .strict();

const GetTicketArgsSchema = z
  .object({
    ticketId: z.string().regex(/^T-[0-9a-f]{12}$/),
  })
  .strict();

const QueryContextArgsSchema = z
  .object({
    category: CategorySchema.optional(),
    kind: z.string().min(1).max(40).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    audience: z.enum(["tech", "simple"]).optional(),
    structural: z.boolean().optional(),
    file: z.string().min(1).max(500).optional(),
  })
  .strict();

const SessionSummaryArgsSchema = z
  .object({
    sessionId: z.string().regex(/^S-[0-9a-f]{12}$/).optional(),
  })
  .strict();

const MarkChecklistArgsSchema = z
  .object({
    ticketId: z.string().regex(/^T-[0-9a-f]{12}$/),
    item: z.string().min(1),
    status: z.enum(["pending", "done"]).optional(),
  })
  .strict();

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_READ_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "list_recent_tickets",
    description:
      "List deterministic session tickets, newest first. Read-only. Every checklist item carries a [file:line] reference.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
        state: { type: "string", enum: ["open", "needs_review", "done", "blocked"] },
        category: { type: "string", description: "Change category filter" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_ticket",
    description:
      "Return one ticket with its changes, checklist, artifacts, and state history. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        ticketId: { type: "string", pattern: "^T-[0-9a-f]{12}$" },
      },
      required: ["ticketId"],
      additionalProperties: false,
    },
  },
  {
    name: "query_context",
    description:
      "Return a ranked, reference-anchored slice of MEMO_LOG.json. Reuses the same impact ranking as --export-context. Set structural=true (optionally with file) to merge recent diffs, category, and dependency sources. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string" },
        kind: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
        audience: { type: "string", enum: ["tech", "simple"], default: "tech" },
        structural: {
          type: "boolean",
          description: "Merge recent structural changes, category, and dependency sources",
        },
        file: {
          type: "string",
          description: "Relative target file for structural dependents/dependencies",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_session_summary",
    description:
      "Return the current or requested session with its linked ticket and ticket state counts. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", pattern: "^S-[0-9a-f]{12}$" },
      },
      additionalProperties: false,
    },
  },
] as const;

export const MCP_WRITE_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "mark_checklist_item",
    description:
      "Mark a checklist item done or pending. Disabled unless the server is started with --allow-writes; must only be called on an explicit human instruction.",
    inputSchema: {
      type: "object",
      properties: {
        ticketId: { type: "string", pattern: "^T-[0-9a-f]{12}$" },
        item: { type: "string", description: "Checklist item id (C-...) or 1-based index" },
        status: { type: "string", enum: ["pending", "done"], default: "done" },
      },
      required: ["ticketId", "item"],
      additionalProperties: false,
    },
  },
] as const;

/** Full surface, including write tools. Kept for documentation and tests. */
export const MCP_TOOLS: readonly McpToolDefinition[] = [
  ...MCP_READ_TOOLS,
  ...MCP_WRITE_TOOLS,
];

/**
 * Tools advertised and accepted for a given server instance. Write tools are
 * hidden unless the operator opted in with `--allow-writes`.
 */
export function listMcpTools(allowWrites: boolean): readonly McpToolDefinition[] {
  return allowWrites ? MCP_TOOLS : MCP_READ_TOOLS;
}

function summarizeTicket(ticket: Ticket): Record<string, unknown> {
  const progress = checklistProgress(ticket);
  const references = [...new Set(ticket.checklist.map((item) => item.ref))].sort((a, b) =>
    a.localeCompare(b),
  );
  return {
    id: ticket.id,
    title: ticket.title,
    state: ticket.state,
    summary: ticket.summary,
    impactScore: ticket.impactScore,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    ...(ticket.sessionId !== undefined ? { sessionId: ticket.sessionId } : {}),
    ...(ticket.blockedReason !== undefined ? { blockedReason: ticket.blockedReason } : {}),
    changeCount: ticket.changes.length,
    checklist: progress,
    references,
  };
}

function ticketCounts(tickets: readonly Ticket[]): Record<string, number> {
  const counts: Record<string, number> = {
    open: 0,
    needs_review: 0,
    done: 0,
    blocked: 0,
  };
  for (const ticket of tickets) {
    counts[ticket.state] = (counts[ticket.state] ?? 0) + 1;
  }
  return counts;
}

function parseArgs<T>(schema: z.ZodType<T>, args: unknown): T {
  const parsed = schema.safeParse(args ?? {});
  if (!parsed.success) {
    throw new CliError(
      `Invalid tool arguments: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`)
        .join("; ")}`,
      ExitCode.ConfigError,
    );
  }
  return parsed.data;
}

export async function callMcpTool(
  name: string,
  args: unknown,
  context: ToolContext,
): Promise<Record<string, unknown>> {
  switch (name) {
    case "list_recent_tickets": {
      const parsed = parseArgs(ListTicketsArgsSchema, args);
      const tickets = loadTicketList({
        rootDir: context.rootDir,
        ...(parsed.state !== undefined ? { state: parsed.state } : {}),
        ...(parsed.category !== undefined ? { category: parsed.category } : {}),
        limit: parsed.limit ?? 10,
      });
      return {
        kind: "memo-log-mcp-list-tickets",
        schema: 1,
        tickets: tickets.map(summarizeTicket),
      };
    }

    case "get_ticket": {
      const parsed = parseArgs(GetTicketArgsSchema, args);
      const ticket = loadTicket(context.rootDir, parsed.ticketId);
      if (!ticket) {
        throw new CliError(`Ticket not found: ${parsed.ticketId}`, ExitCode.ConfigError);
      }
      return { kind: "memo-log-mcp-ticket", schema: 1, ticket };
    }

    case "query_context": {
      const parsed = parseArgs(QueryContextArgsSchema, args);
      const loaded = await loadEffectiveConfig({ targetDir: context.rootDir });
      return buildQueryPayload({
        rootDir: loaded.rootDir,
        jsonPath: loaded.config.output.json,
        ...(parsed.category !== undefined ? { category: parsed.category } : {}),
        ...(parsed.kind !== undefined ? { kind: parsed.kind } : {}),
        ...(parsed.file !== undefined ? { file: parsed.file } : {}),
        structural: parsed.structural === true,
        limit: parsed.limit ?? 20,
        audience: parsed.audience ?? "tech",
        weights: loaded.config.ranking.weights,
      });
    }

    case "get_session_summary": {
      const parsed = parseArgs(SessionSummaryArgsSchema, args);
      const session = parsed.sessionId !== undefined
        ? loadSession(context.rootDir, parsed.sessionId)
        : loadCurrentSession(context.rootDir);
      if (parsed.sessionId !== undefined && !session) {
        throw new CliError(`Session not found: ${parsed.sessionId}`, ExitCode.ConfigError);
      }

      const allTickets = loadTickets(context.rootDir);
      const sessionTickets = session
        ? allTickets.filter((ticket) => ticket.sessionId === session.id)
        : [];
      const linked = session?.ticketId !== undefined
        ? loadTicket(context.rootDir, session.ticketId)
        : null;

      return {
        kind: "memo-log-mcp-session-summary",
        schema: 1,
        session,
        ticket: linked ? summarizeTicket(linked) : null,
        tickets: sessionTickets.map(summarizeTicket),
        ticketCounts: ticketCounts(allTickets),
      };
    }

    case "mark_checklist_item": {
      if (context.allowWrites !== true) {
        throw new CliError(
          "mark_checklist_item is disabled. Restart `memo-log mcp` with --allow-writes to enable explicit checklist updates.",
          ExitCode.ConfigError,
        );
      }
      const parsed = parseArgs(MarkChecklistArgsSchema, args);
      const result = markChecklistItem({
        rootDir: context.rootDir,
        ticketId: parsed.ticketId,
        item: parsed.item,
        status: parsed.status ?? "done",
      });
      return {
        kind: "memo-log-mcp-checklist-update",
        schema: 1,
        changed: result.changed,
        item: result.item,
        ticket: summarizeTicket(result.ticket),
      };
    }

    default:
      throw new CliError(`Unknown tool: ${name}`, ExitCode.ConfigError);
  }
}
