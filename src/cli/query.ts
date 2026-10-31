// Ranked query and ticket browsing surfaces.
//
// Query reuses the exact impact ranking used by --export-context, but returns a
// plain ranked list instead of a token-budgeted pack. Tickets are read from
// local JSON only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { CliError, ExitCode } from "../engine/errors.js";
import { rankSnapshotEntries, refFilePath, reorderLongContext } from "./exportContext.js";
import { diffStates, loadHistory, loadState, type DiffResult } from "../engine/diff.js";
import { loadCache, extractFromCacheEntry } from "../engine/cache.js";
import { loadTickets } from "../engine/tickets.js";
import {
  buildModuleEdges,
  normalizeModulePath,
} from "../engine/moduleResolution.js";
import {
  TicketSchema,
  TicketStateSchema,
  type Ticket,
  type TicketState,
} from "../types/ticket.js";
import { CategorySchema, type Category } from "../types/categories.js";
import type { AstExtract } from "../types/scan.js";
import type { ImpactWeights } from "../types/ranking.js";

const AudienceSchema = z.enum(["tech", "simple"]);

export function parseAudienceFilter(value: string): "tech" | "simple" {
  const parsed = AudienceSchema.safeParse(value);
  if (!parsed.success) {
    throw new CliError("--audience must be `tech` or `simple`.", ExitCode.ConfigError);
  }
  return parsed.data;
}

export function parseCategoryFilter(value: string | undefined): Category | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = CategorySchema.safeParse(value);
  if (!parsed.success) {
    throw new CliError(
      `--category must be one of: ${CategorySchema.options.join(", ")}.`,
      ExitCode.ConfigError,
    );
  }
  return parsed.data;
}

export function parseTicketStateFilter(value: string | undefined): TicketState | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = TicketStateSchema.safeParse(value);
  if (!parsed.success) {
    throw new CliError(
      `--state must be one of: ${TicketStateSchema.options.join(", ")}.`,
      ExitCode.ConfigError,
    );
  }
  return parsed.data;
}

/**
 * Validate a structural target path. It is only used for matching, never for
 * filesystem access, but rejecting traversal and absolute paths keeps the
 * surface predictable and safe to expose through MCP.
 */
export function parseFileFilter(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const normalized = normalizeModulePath(value.trim());
  if (
    normalized.length === 0 ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.split("/").some((segment) => segment === ".." || segment === ".")
  ) {
    throw new CliError(
      "--file must be a relative path inside the project (for example src/auth/login.ts).",
      ExitCode.ConfigError,
    );
  }
  return normalized;
}

export const QuerySourcesSchema = z
  .object({
    structural: z.boolean(),
    target: z.string().min(1).optional(),
    targetEntries: z.number().int().nonnegative(),
    changed: z.number().int().nonnegative(),
    sameCategory: z.number().int().nonnegative(),
    dependents: z.number().int().nonnegative(),
    dependencies: z.number().int().nonnegative(),
  })
  .strict();

export const QueryPayloadSchema = z
  .object({
    kind: z.literal("memo-log-query"),
    schema: z.literal(1),
    audience: z.enum(["tech", "simple"]),
    ordering: z.enum(["ranked", "long-context-reorder"]),
    filters: z
      .object({
        category: z.string().optional(),
        kind: z.string().optional(),
        limit: z.number().int().positive(),
      })
      .strict(),
    sources: QuerySourcesSchema,
    totalCandidates: z.number().int().nonnegative(),
    entries: z.array(
      z
        .object({
          ref: z.string().min(1),
          category: z.string().min(1),
          kind: z.string().min(1),
          score: z.number().min(0).max(1),
          tech: z.string().min(1).optional(),
          simple: z.string().min(1).optional(),
        })
        .strict(),
    ),
  })
  .strict();

export type QueryPayload = z.infer<typeof QueryPayloadSchema>;

export function loadExtractsFromCache(rootDir: string): AstExtract[] {
  const cache = loadCache(rootDir);
  if (!cache) {
    return [];
  }

  const extracts: AstExtract[] = [];
  for (const [path, entry] of Object.entries(cache.files)) {
    const extract = extractFromCacheEntry(path, entry);
    if (extract) {
      extracts.push(extract);
    }
  }
  extracts.sort((a, b) => a.file.localeCompare(b.file));
  return extracts;
}

function readSnapshot(rootDir: string, jsonPath: string): unknown {
  try {
    return JSON.parse(readFileSync(join(rootDir, jsonPath), "utf8")) as unknown;
  } catch (error) {
    throw new CliError(
      `Unable to read ${join(rootDir, jsonPath)} for query: ${
        error instanceof Error ? error.message : String(error)
      }. Run \`memo-log scan\` first.`,
      ExitCode.ConfigError,
    );
  }
}

export interface QueryCommandOptions {
  rootDir: string;
  jsonPath: string;
  category?: string | undefined;
  kind?: string | undefined;
  limit?: number | undefined;
  audience?: "tech" | "simple" | undefined;
  weights?: Partial<ImpactWeights> | undefined;
  /** Merge structural sources (recent diffs, category, dependents). */
  structural?: boolean | undefined;
  /** Target file for structural dependents/dependencies. */
  file?: string | undefined;
  /** LongContextReorder the final slice. Defaults to on for structural queries. */
  reorder?: boolean | undefined;
}

/**
 * Recent structural changes are persisted in `.memo-log/history.json` because
 * a completed scan immediately advances the saved state. Merge the latest
 * history events into the diff used for ranking so structural retrieval still
 * sees what changed recently.
 */
function withRecentHistory(diffResult: DiffResult, rootDir: string): DiffResult {
  const history = loadHistory(rootDir);
  const events = history.events;
  // The very first scan records every file as ADDED. That is a baseline, not a
  // recent change, so exclude it once later events exist.
  const baseline = events[0];
  const recentEvents = events.slice(-5).filter((event) => {
    if (event !== baseline || events.length <= 1) {
      return true;
    }
    return !event.changes.every((change) => change.changeType === "ADDED");
  });
  if (recentEvents.length === 0) {
    return diffResult;
  }

  const changes = [...diffResult.changes];
  for (const event of recentEvents) {
    for (const change of event.changes) {
      changes.push({
        path: normalizeModulePath(change.path),
        changeType: change.changeType,
        category: change.category,
        previousState: undefined,
        currentState: undefined,
      });
    }
  }
  return { ...diffResult, changes };
}

export function buildQueryPayload(options: QueryCommandOptions): QueryPayload {
  const limit = options.limit ?? 20;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new CliError("--limit must be a positive integer.", ExitCode.ConfigError);
  }

  const structural = options.structural === true;
  // Validate the target before any filesystem work (fail fast).
  const target = parseFileFilter(options.file);
  const snapshot = readSnapshot(options.rootDir, options.jsonPath);
  const extracts = loadExtractsFromCache(options.rootDir);
  const liveDiff = diffStates(extracts, loadState(options.rootDir));
  const diffResult = structural
    ? withRecentHistory(liveDiff, options.rootDir)
    : liveDiff;

  const ranked = rankSnapshotEntries(snapshot, {
    audience: options.audience ?? "tech",
    weights: options.weights,
    diffResult,
    extracts,
  });

  const filtered = ranked.filter((entry) => {
    if (options.category !== undefined && entry.category !== options.category) {
      return false;
    }
    if (options.kind !== undefined && entry.kind !== options.kind) {
      return false;
    }
    return true;
  });

  const changedFiles = new Set(
    diffResult.changes
      .filter((change) => change.changeType !== "UNTOUCHED")
      .map((change) => normalizeModulePath(change.path)),
  );
  const changedCategories = new Set<string>(
    diffResult.changes
      .filter((change) => change.changeType !== "UNTOUCHED")
      .map((change) => change.category),
  );
  if (options.category !== undefined) {
    changedCategories.add(options.category);
  }

  const targetRefs = new Set<string>();
  const changedRefs = new Set<string>();
  const sameCategoryRefs = new Set<string>();
  const dependentRefs = new Set<string>();
  const dependencyRefs = new Set<string>();

  if (structural) {
    const edges = buildModuleEdges(extracts);
    const dependentFiles = new Set<string>();
    const dependencyFiles = new Set<string>();
    if (target !== undefined) {
      for (const edge of edges) {
        if (edge.to === target) {
          dependentFiles.add(edge.from);
        }
        if (edge.from === target) {
          dependencyFiles.add(edge.to);
        }
      }
    }

    for (const entry of filtered) {
      const file = refFilePath(entry.ref);
      if (file === null) {
        continue;
      }
      if (target !== undefined && file === target) {
        targetRefs.add(entry.ref);
      }
      if (changedFiles.has(file)) {
        changedRefs.add(entry.ref);
      }
      if (changedCategories.has(entry.category)) {
        sameCategoryRefs.add(entry.ref);
      }
      if (dependentFiles.has(file)) {
        dependentRefs.add(entry.ref);
      }
      if (dependencyFiles.has(file)) {
        dependencyRefs.add(entry.ref);
      }
    }
  }

  const selectedRefs = new Set<string>([
    ...targetRefs,
    ...changedRefs,
    ...sameCategoryRefs,
    ...dependentRefs,
    ...dependencyRefs,
  ]);
  // With no structural signal, return the ranked list instead of an empty pack.
  const selected = structural && selectedRefs.size > 0
    ? filtered.filter((entry) => selectedRefs.has(entry.ref))
    : filtered;

  const reorder = options.reorder ?? structural;
  const ordering = reorder ? "long-context-reorder" : "ranked";
  const limited = selected.slice(0, limit);
  const entries = reorder ? reorderLongContext(limited) : limited;

  return QueryPayloadSchema.parse({
    kind: "memo-log-query",
    schema: 1,
    audience: options.audience ?? "tech",
    ordering,
    filters: {
      ...(options.category !== undefined ? { category: options.category } : {}),
      ...(options.kind !== undefined ? { kind: options.kind } : {}),
      limit,
    },
    sources: {
      structural,
      ...(target !== undefined ? { target } : {}),
      targetEntries: targetRefs.size,
      changed: changedRefs.size,
      sameCategory: sameCategoryRefs.size,
      dependents: dependentRefs.size,
      dependencies: dependencyRefs.size,
    },
    totalCandidates: selected.length,
    entries,
  });
}

export function renderQuery(payload: QueryPayload): string {
  if (payload.entries.length === 0) {
    return "No reference-anchored entries matched the query.";
  }

  const lines: string[] = [
    `# Query results (${payload.entries.length}/${payload.totalCandidates})`,
  ];
  if (payload.sources.structural) {
    const sources = payload.sources;
    lines.push(
      `Structural sources — changed: ${sources.changed}, same category: ${sources.sameCategory}, dependents: ${sources.dependents}, dependencies: ${sources.dependencies}${
        sources.target !== undefined ? `, target: \`${sources.target}\`` : ""
      }`,
    );
  }
  lines.push("");
  for (const entry of payload.entries) {
    const text = entry.tech ?? entry.simple ?? "";
    lines.push(
      `- ${text} ${entry.ref} _(category: ${entry.category}, kind: ${entry.kind}, score: ${entry.score.toFixed(4)})_`,
    );
  }
  return lines.join("\n");
}

export interface TicketsCommandOptions {
  rootDir: string;
  state?: TicketState | undefined;
  category?: Category | undefined;
  limit?: number | undefined;
}

export function filterTickets(
  tickets: readonly Ticket[],
  options: TicketsCommandOptions,
): Ticket[] {
  const limit = options.limit ?? 20;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new CliError("--limit must be a positive integer.", ExitCode.ConfigError);
  }

  return tickets
    .filter((ticket) => {
      if (options.state !== undefined && ticket.state !== options.state) {
        return false;
      }
      if (
        options.category !== undefined &&
        !ticket.changes.some((change) => change.category === options.category)
      ) {
        return false;
      }
      return true;
    })
    .slice(0, limit);
}

export function loadTicketList(options: TicketsCommandOptions): Ticket[] {
  return filterTickets(loadTickets(options.rootDir), options);
}

export function renderTickets(tickets: readonly Ticket[]): string {
  if (tickets.length === 0) {
    return "No tickets found.";
  }

  const lines: string[] = ["# Tickets", ""];
  for (const ticket of tickets) {
    lines.push(
      `- \`${ticket.id}\` [${ticket.state}] ${ticket.title} — ${ticket.changes.length} change(s), ${ticket.checklist.length} checklist item(s)`,
    );
  }
  return lines.join("\n");
}

export function renderTicket(ticket: Ticket): string {
  return JSON.stringify(TicketSchema.parse(ticket), null, 2);
}
