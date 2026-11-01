// MCP tool implementations.
//
// Every response is derived from local files only: MEMO_LOG.json, the parse
// cache, sessions, tickets, cards, and the deterministic structural graph.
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
import { buildQueryPayload, loadTicketList } from "../engine/contextQuery.js";
import { cardsForScope, getCard, listCards, toPortableCard } from "../engine/cards.js";
import { buildGraphContextPack, findGraphPath, queryGraph } from "../engine/graph.js";
import { startReviewServer, type ReviewServerHandle } from "../server/reviewServer.js";
import type { AnalysisEngine } from "../engine/rustCore.js";
import type { IndexStore } from "../engine/indexStore.js";
import { CardScopeSchema, CardTypeSchema } from "../types/cards.js";
import { CategorySchema } from "../types/categories.js";
import { GraphEdgeTypeSchema } from "../types/graph.js";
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
  /**
   * Analysis engine configured for this process. Reported on every tool
   * payload so agents can tell whether the Rust core was available.
   */
  engine?: AnalysisEngine | undefined;
  /**
   * Long-lived index handle owned by the server. When present, payloads carry
   * index counts so agents can see what the local index covers.
   */
  index?: IndexStore | undefined;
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
    includeCards: z.boolean().optional(),
  })
  .strict();

const SessionSummaryArgsSchema = z
  .object({
    sessionId: z.string().regex(/^S-[0-9a-f]{12}$/).optional(),
  })
  .strict();

const ListCardsArgsSchema = z
  .object({
    cardId: z.string().regex(/^C-[0-9a-f]{12}$/).optional(),
    type: CardTypeSchema.optional(),
    scope: CardScopeSchema.optional(),
    file: z.string().min(1).max(500).optional(),
    ticketId: z.string().regex(/^T-[0-9a-f]{12}$/).optional(),
    includeReplaced: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict();

const GetCardArgsSchema = z
  .object({
    cardId: z.string().regex(/^C-[0-9a-f]{12}$/),
  })
  .strict();

const GraphQueryArgsSchema = z
  .object({
    seed: z.string().min(1).max(300),
    edge_types: z.array(GraphEdgeTypeSchema).optional(),
    edgeTypes: z.array(GraphEdgeTypeSchema).optional(),
    depth: z.number().int().min(1).max(3).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

const GraphPathArgsSchema = z
  .object({
    from: z.string().min(1).max(300),
    to: z.string().min(1).max(300),
  })
  .strict();

const ContextPackArgsSchema = z
  .object({
    seed: z.string().min(1).max(300),
    budget: z.number().int().min(20).max(100000).optional(),
    depth: z.number().int().min(1).max(3).optional(),
    reorder: z.boolean().optional(),
  })
  .strict();

const ReviewOpenArgsSchema = z
  .object({
    port: z.number().int().min(0).max(65535).optional(),
    idleMinutes: z.number().int().min(1).max(240).optional(),
  })
  .strict();

const activeReviewHandles = new Map<string, ReviewServerHandle>();

const MarkChecklistArgsSchema = z
  .object({
    ticketId: z.string().regex(/^T-[0-9a-f]{12}$/),
    item: z.string().min(1),
    status: z.enum(["pending", "done"]).optional(),
    evidence: z.string().min(1).max(200).optional(),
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
        includeCards: {
          type: "boolean",
          description: "Include scoped, size-capped user-authored memory cards (repo cards, plus folder cards matching file)",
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
  {
    name: "list_cards",
    description:
      "List or retrieve user-authored memory cards (preference, decision, constraint, convention) with references and SHA-256 hashes. Pass cardId to fetch a single card, or file/ticketId for scoped resolution. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        cardId: { type: "string", pattern: "^C-[0-9a-f]{12}$" },
        type: { type: "string", enum: ["preference", "decision", "constraint", "convention"] },
        scope: { type: "string", enum: ["repo", "folder", "ticket"] },
        file: { type: "string" },
        ticketId: { type: "string", pattern: "^T-[0-9a-f]{12}$" },
        includeReplaced: { type: "boolean", default: false },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "graph_query",
    description:
      "Traverse the deterministic structural code-memory graph around a seed (file, symbol, ticket, card) up to depth<=3 with explainable score breakdowns (hop, edgeWeight, recency, degree). Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        seed: { type: "string", description: "File path, file#symbol, ticket id, card id, or node id" },
        edge_types: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "imports",
              "exports",
              "defines",
              "references",
              "touched_by_commit",
              "changed_in",
              "ticket_to_done_when_to_evidence",
              "card_replaces_card",
              "has_card",
              "depends_on",
            ],
          },
        },
        depth: { type: "integer", minimum: 1, maximum: 3, default: 2 },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
      },
      required: ["seed"],
      additionalProperties: false,
    },
  },
  {
    name: "graph_path",
    description:
      "Find the deterministic shortest path between two graph nodes or references (`from` -> `to`). Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string" },
        to: { type: "string" },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
  },
  {
    name: "context_pack",
    description:
      "Build a ranked, token-budgeted, LongContextReordered pack of references and scoped memory cards around a seed node, reporting used tokens and what was cut. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        seed: { type: "string" },
        budget: { type: "integer", minimum: 20, maximum: 100000, default: 1200 },
        depth: { type: "integer", minimum: 1, maximum: 3, default: 2 },
        reorder: { type: "boolean", default: true },
      },
      required: ["seed"],
      additionalProperties: false,
    },
  },
  {
    name: "review_open",
    description:
      "Start (or reuse) the local 127.0.0.1 review server and return the tokenized URL so the user or IDE integrated browser can open it.",
    inputSchema: {
      type: "object",
      properties: {
        port: { type: "integer", minimum: 0, maximum: 65535 },
        idleMinutes: { type: "integer", minimum: 1, maximum: 240, default: 30 },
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
        evidence: {
          type: "string",
          description: "Required when marking done: [file:line], commit sha, test:<name>, or log:<hash>",
        },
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

/**
 * Every tool payload carries `engine`, the analysis engine this server would
 * use. It is `ts` unless a Rust binary was explicitly discovered.
 */
export async function callMcpTool(
  name: string,
  args: unknown,
  context: ToolContext,
): Promise<Record<string, unknown>> {
  const payload = await callMcpToolPayload(name, args, context);
  return {
    ...payload,
    engine: context.engine ?? "ts",
    ...(context.index !== undefined ? { index: context.index.status() } : {}),
  };
}

async function callMcpToolPayload(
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
        includeCards: parsed.includeCards === true,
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

    case "list_cards": {
      const parsed = parseArgs(ListCardsArgsSchema, args);
      if (parsed.cardId !== undefined) {
        const found = getCard(context.rootDir, parsed.cardId);
        if (!found) {
          throw new CliError(`Card not found: ${parsed.cardId}`, ExitCode.ConfigError);
        }
        return {
          kind: "memo-log-mcp-card",
          schema: 1,
          card: { ...found, hash: toPortableCard(found).hash },
        };
      }
      const limit = parsed.limit ?? 20;
      const scoped =
        parsed.file !== undefined || parsed.ticketId !== undefined
          ? cardsForScope(
              context.rootDir,
              {
                ...(parsed.file !== undefined ? { file: parsed.file } : {}),
                ...(parsed.ticketId !== undefined ? { ticketId: parsed.ticketId } : {}),
              },
              limit,
            ).filter((card) =>
              (parsed.type === undefined || card.type === parsed.type) &&
              (parsed.scope === undefined || card.scope === parsed.scope),
            )
          : listCards(context.rootDir, {
              ...(parsed.type !== undefined ? { type: parsed.type } : {}),
              ...(parsed.scope !== undefined ? { scope: parsed.scope } : {}),
              includeReplaced: parsed.includeReplaced === true,
            }).slice(0, limit);
      return {
        kind: "memo-log-mcp-cards",
        schema: 1,
        cards: scoped.map(toPortableCard),
      };
    }

    case "get_card": {
      const parsed = parseArgs(GetCardArgsSchema, args);
      const found = getCard(context.rootDir, parsed.cardId);
      if (!found) {
        throw new CliError(`Card not found: ${parsed.cardId}`, ExitCode.ConfigError);
      }
      return {
        kind: "memo-log-mcp-card",
        schema: 1,
        card: { ...found, hash: toPortableCard(found).hash },
      };
    }

    case "graph_query": {
      const parsed = parseArgs(GraphQueryArgsSchema, args);
      const edgeTypes = parsed.edge_types ?? parsed.edgeTypes;
      return queryGraph({
        rootDir: context.rootDir,
        seed: parsed.seed,
        ...(edgeTypes !== undefined ? { edgeTypes } : {}),
        ...(parsed.depth !== undefined ? { depth: parsed.depth } : {}),
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
      }) as unknown as Record<string, unknown>;
    }

    case "graph_path": {
      const parsed = parseArgs(GraphPathArgsSchema, args);
      return findGraphPath({
        rootDir: context.rootDir,
        from: parsed.from,
        to: parsed.to,
      }) as unknown as Record<string, unknown>;
    }

    case "context_pack": {
      const parsed = parseArgs(ContextPackArgsSchema, args);
      return buildGraphContextPack({
        rootDir: context.rootDir,
        seed: parsed.seed,
        ...(parsed.budget !== undefined ? { budget: parsed.budget } : {}),
        ...(parsed.depth !== undefined ? { depth: parsed.depth } : {}),
        ...(parsed.reorder !== undefined ? { reorder: parsed.reorder } : {}),
      }) as unknown as Record<string, unknown>;
    }

    case "review_open": {
      const parsed = parseArgs(ReviewOpenArgsSchema, args);
      const existing = activeReviewHandles.get(context.rootDir);
      const wantWrites = context.allowWrites === true;
      if (existing && existing.server.listening && existing.allowWrites === wantWrites) {
        return {
          kind: "memo-log-mcp-review-open",
          schema: 1,
          url: existing.url,
          inboxUrl: `http://${existing.host}:${existing.port}/t/${existing.token}/inbox`,
          graphUrl: `http://${existing.host}:${existing.port}/t/${existing.token}/graph`,
          host: existing.host,
          port: existing.port,
          allowWrites: existing.allowWrites,
        };
      }
      if (existing) {
        await existing.close();
        if (activeReviewHandles.get(context.rootDir) === existing) {
          activeReviewHandles.delete(context.rootDir);
        }
      }
      const handle = await startReviewServer({
        rootDir: context.rootDir,
        ...(parsed.port !== undefined ? { port: parsed.port } : {}),
        allowWrites: context.allowWrites === true,
        idleTimeoutMs: (parsed.idleMinutes ?? 30) * 60 * 1000,
      });
      handle.server.unref();
      activeReviewHandles.set(context.rootDir, handle);
      void handle.closed.then(() => {
        if (activeReviewHandles.get(context.rootDir) === handle) {
          activeReviewHandles.delete(context.rootDir);
        }
      });
      return {
        kind: "memo-log-mcp-review-open",
        schema: 1,
        url: handle.url,
        inboxUrl: `http://${handle.host}:${handle.port}/t/${handle.token}/inbox`,
        graphUrl: `http://${handle.host}:${handle.port}/t/${handle.token}/graph`,
        host: handle.host,
        port: handle.port,
        allowWrites: context.allowWrites === true,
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
        evidence: parsed.evidence,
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
