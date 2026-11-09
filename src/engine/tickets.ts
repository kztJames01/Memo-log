// Deterministic session-ticket materialization.
//
// A ticket is derived from the structural diff between the session baseline and
// the current scan. Checklist items are mechanically verifiable facts with
// [file:line] references. Nothing is generated from prose or a model.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import { writeFileAtomicSync } from "./atomicWrite.js";
import { buildGroupChecklist } from "./changeGroups.js";
import { TypeScriptChangeEngine } from "./changeEngine.js";
import { CliError, ExitCode } from "./errors.js";
import {
  type BreakingChange,
  type DiffResult,
  type FileDiff,
  type StoredExportState,
} from "./diff.js";
import { createFileRef } from "./anti-hallucination.js";
import { scoreEntryImpact, type ImpactKind } from "./impactRanking.js";
import {
  buildDependencyCounts,
  buildModuleEdges,
  normalizeModulePath,
  resolveImportPath,
} from "./moduleResolution.js";
import {
  TicketSchema,
  type ChangeSet,
  type ChecklistItem,
  type Ticket,
} from "../types/ticket.js";
import type { AstExtract, ExportInfo } from "../types/scan.js";
import type { ImpactWeights } from "../types/ranking.js";
import type { Session } from "../types/ticket.js";

export const TICKETS_DIR = ".memo-log/tickets";
const TICKET_ID_PATTERN = /^T-[0-9a-f]{12}$/;

export function isTicketId(value: string): boolean {
  return TICKET_ID_PATTERN.test(value);
}

function assertTicketId(ticketId: string): void {
  if (!TICKET_ID_PATTERN.test(ticketId)) {
    throw new CliError(
      `Invalid ticket id "${ticketId}". Expected T-<12 hex chars>.`,
      ExitCode.ConfigError,
    );
  }
}

export interface MaterializeTicketInput {
  session: Session;
  diffResult: DiffResult;
  extracts: readonly AstExtract[];
  breakingChanges: readonly BreakingChange[];
  weights?: Partial<ImpactWeights> | undefined;
  generatedAt: string;
  /** Git HEAD at session end, when the tree is a repository. */
  baseCommit?: string | undefined;
  /** True when the session baseline was null or empty. */
  baselineMissing?: boolean | undefined;
}

export interface MaterializeTicketResult {
  ticket: Ticket;
  markdown: string;
}

function stableChangeKey(change: BreakingChange): string {
  return [
    change.path,
    change.kind,
    change.exportName ?? "",
    change.previous ?? "",
    change.current ?? "",
  ].join("\u0000");
}

export function createTicketId(
  session: Session,
  diffResult: DiffResult,
  breakingChanges: readonly BreakingChange[],
  baseCommit?: string,
): string {
  const changes = diffResult.changes
    .filter((change) => change.changeType !== "UNTOUCHED")
    .map((change) => {
      const currentHash = change.currentState?.hash ?? "";
      const previousHash = change.previousState?.hash ?? "";
      return `${change.path}:${change.changeType}:${previousHash}:${currentHash}`;
    })
    .sort((a, b) => a.localeCompare(b));
  const breaking = breakingChanges
    .map(stableChangeKey)
    .sort((a, b) => a.localeCompare(b));
  // Include the base commit only when one exists, so non-git trees keep the
  // previous hash. A present SHA makes the id unique to that baseline.
  const base = baseCommit !== undefined && baseCommit.length > 0 ? `${baseCommit}\n` : "";
  const hash = createHash("sha256")
    .update(`${base}${changes.join("\n")}\n${breaking.join("\n")}`)
    .digest("hex")
    .slice(0, 12);
  return `T-${hash}`;
}

function currentExportsByPath(
  extracts: readonly AstExtract[],
): Map<string, Map<string, ExportInfo>> {
  const map = new Map<string, Map<string, ExportInfo>>();
  for (const extract of extracts) {
    const file = normalizeModulePath(extract.file);
    const exports = new Map<string, ExportInfo>();
    for (const exp of extract.exports) {
      exports.set(exp.name, exp);
    }
    map.set(file, exports);
  }
  return map;
}

function previousExports(change: FileDiff): Map<string, StoredExportState> {
  const result = new Map<string, StoredExportState>();
  if (!change.previousState?.exports) {
    return result;
  }
  for (const [name, state] of Object.entries(change.previousState.exports)) {
    result.set(name, state);
  }
  return result;
}

function kindForChange(
  change: FileDiff,
  current: ExportInfo | undefined,
  previous: StoredExportState | undefined,
): ImpactKind {
  const kind = current?.kind ?? previous?.kind;
  if (
    kind === "function" ||
    kind === "class" ||
    kind === "type" ||
    kind === "const" ||
    kind === "default"
  ) {
    return kind;
  }
  return "other";
}

function scoreChange(
  change: FileDiff,
  current: Map<string, ExportInfo>,
  previous: Map<string, StoredExportState>,
  context: {
    dependencyCounts: Map<string, number>;
    maxDependentCount: number;
    entriesInFile: Map<string, number>;
    maxEntriesInFile: number;
    weights: Partial<ImpactWeights> | undefined;
  },
): number {
  const file = normalizeModulePath(change.path);
  const changeType = change.changeType === "REMOVED" ? "REMOVED" : change.changeType;
  const names = new Set<string>([...current.keys(), ...previous.keys()]);
  let maxScore = 0;

  for (const name of names) {
    const currentExport = current.get(name);
    const previousExport = previous.get(name);
    const score = scoreEntryImpact(
      {
        ref: createFileRef(file, currentExport?.line ?? previousExport?.line ?? 1),
        category: change.category,
        tech: name,
      },
      {
        changeType,
        entriesInFile: context.entriesInFile.get(file) ?? 0,
        maxEntriesInFile: context.maxEntriesInFile,
        dependentCount: context.dependencyCounts.get(file) ?? 0,
        maxDependentCount: context.maxDependentCount,
        kind: kindForChange(change, currentExport, previousExport),
      },
      context.weights,
    );
    if (score.total > maxScore) {
      maxScore = score.total;
    }
  }

  if (names.size === 0) {
    return scoreEntryImpact(
      {
        ref: createFileRef(file, 1),
        category: change.category,
        tech: file,
      },
      {
        changeType,
        entriesInFile: context.entriesInFile.get(file) ?? 0,
        maxEntriesInFile: context.maxEntriesInFile,
        dependentCount: context.dependencyCounts.get(file) ?? 0,
        maxDependentCount: context.maxDependentCount,
        kind: "other",
      },
      context.weights,
    ).total;
  }

  return Math.round(maxScore * 1_000_000) / 1_000_000;
}

function buildChangeSet(
  change: FileDiff,
  current: Map<string, ExportInfo>,
  previous: Map<string, StoredExportState>,
  impactScore: number,
): ChangeSet {
  const added: string[] = [];
  const removed: string[] = [];
  const signaturesChanged: string[] = [];

  if (change.changeType === "ADDED") {
    added.push(...current.keys());
  } else if (change.changeType === "REMOVED") {
    removed.push(...previous.keys());
  } else if (change.changeType === "MODIFIED") {
    for (const name of current.keys()) {
      if (!previous.has(name)) {
        added.push(name);
      }
    }
    for (const [name, previousExport] of previous) {
      const currentExport = current.get(name);
      if (!currentExport) {
        removed.push(name);
        continue;
      }
      if (
        previousExport.signature !== undefined &&
        currentExport.signature !== undefined &&
        previousExport.signature !== currentExport.signature
      ) {
        signaturesChanged.push(name);
      }
    }
  }

  return {
    path: normalizeModulePath(change.path),
    changeType: change.changeType === "REMOVED" ? "REMOVED" : change.changeType === "ADDED" ? "ADDED" : "MODIFIED",
    category: change.category,
    exportsAdded: added.sort((a, b) => a.localeCompare(b)),
    exportsRemoved: removed.sort((a, b) => a.localeCompare(b)),
    signaturesChanged: signaturesChanged.sort((a, b) => a.localeCompare(b)),
    impactScore,
  };
}

function itemId(ticketId: string, rule: string, path: string, symbol: string): string {
  return `C-${createHash("sha256")
    .update(`${ticketId}|${rule}|${path}|${symbol}`)
    .digest("hex")
    .slice(0, 12)}`;
}

function makeItem(
  ticketId: string,
  rule: ChecklistItem["rule"],
  path: string,
  symbol: string,
  line: number,
  text: string,
  column?: number,
): ChecklistItem {
  return {
    id: itemId(ticketId, rule, path, symbol),
    rule,
    text,
    ref: createFileRef(path, line, column),
    status: "pending",
    verified: true,
  };
}

function isTestPath(filePath: string): boolean {
  const normalized = normalizeModulePath(filePath);
  return (
    /(^|\/)(__tests__|test|tests)\//.test(normalized) ||
    /\.(test|spec)\.[a-z0-9]+$/i.test(normalized)
  );
}

function relatedTests(
  changedPaths: ReadonlySet<string>,
  extracts: readonly AstExtract[],
): string[] {
  const edges = buildModuleEdges(extracts);
  const tests = new Set<string>();
  for (const edge of edges) {
    if (changedPaths.has(edge.to) && isTestPath(edge.from)) {
      tests.add(edge.from);
    }
  }
  return [...tests].sort((a, b) => a.localeCompare(b));
}

function buildChecklist(
  ticketId: string,
  changes: readonly ChangeSet[],
  extracts: readonly AstExtract[],
  relatedTestPaths: readonly string[],
): ChecklistItem[] {
  const items: ChecklistItem[] = [];
  const extractByPath = new Map<string, AstExtract>();
  const parsedFiles = new Set<string>();
  for (const extract of extracts) {
    const normalized = normalizeModulePath(extract.file);
    extractByPath.set(normalized, extract);
    parsedFiles.add(normalized);
  }

  for (const change of changes) {
    const extract = extractByPath.get(change.path);
    const exports = extract?.exports ?? [];

    if (change.changeType === "ADDED") {
      items.push(
        makeItem(
          ticketId,
          "file_added",
          change.path,
          "file",
          1,
          `File \`${change.path}\` was added and parsed with ${exports.length} export(s).`,
        ),
      );
    } else if (change.changeType === "REMOVED") {
      items.push(
        makeItem(
          ticketId,
          "file_removed",
          change.path,
          "file",
          1,
          `File \`${change.path}\` was removed from the scan.`,
        ),
      );
    } else {
      items.push(
        makeItem(
          ticketId,
          "file_modified",
          change.path,
          "file",
          1,
          `File \`${change.path}\` was modified and still parses with ${exports.length} export(s).`,
        ),
      );
    }

    for (const name of change.exportsAdded) {
      const exp = exports.find((candidate) => candidate.name === name);
      items.push(
        makeItem(
          ticketId,
          "export_added",
          change.path,
          name,
          exp?.line ?? 1,
          `Export \`${name}\` is present in \`${change.path}\`.`,
          exp?.column,
        ),
      );
    }

    for (const name of change.exportsRemoved) {
      items.push(
        makeItem(
          ticketId,
          "export_removed",
          change.path,
          name,
          1,
          `Export \`${name}\` is no longer exported by \`${change.path}\`.`,
        ),
      );
    }

    for (const name of change.signaturesChanged) {
      const exp = exports.find((candidate) => candidate.name === name);
      items.push(
        makeItem(
          ticketId,
          "signature_changed",
          change.path,
          name,
          exp?.line ?? 1,
          `Signature of \`${name}\` changed in \`${change.path}\`.`,
          exp?.column,
        ),
      );
    }

    if (change.changeType === "MODIFIED" && change.exportsRemoved.length === 0) {
      items.push(
        makeItem(
          ticketId,
          "no_removed_exports",
          change.path,
          "exports",
          1,
          `No exports were removed from \`${change.path}\`.`,
        ),
      );
    }

    if (extract && change.changeType !== "REMOVED") {
      const relativeImports = extract.imports.filter((spec) => spec.startsWith("."));
      const unresolved: string[] = [];
      let resolved = 0;

      for (const spec of relativeImports) {
        const base = posix.normalize(posix.join(posix.dirname(change.path), spec));
        if (resolveImportPath(base, parsedFiles) !== undefined) {
          resolved += 1;
        } else {
          unresolved.push(spec);
        }
      }

      if (resolved > 0 && unresolved.length === 0) {
        items.push(
          makeItem(
            ticketId,
            "relative_imports_resolve",
            change.path,
            "imports",
            1,
            `${resolved} relative import(s) in \`${change.path}\` resolve to parsed files.`,
          ),
        );
      }

      if (unresolved.length > 0) {
        items.push(
          makeItem(
            ticketId,
            "relative_imports_unresolved",
            change.path,
            "imports",
            1,
            `${unresolved.length} relative import(s) in \`${change.path}\` do not resolve to parsed files: ${unresolved
              .sort((a, b) => a.localeCompare(b))
              .map((spec) => `\`${spec}\``)
              .join(", ")}.`,
          ),
        );
      }
    }
  }

  for (const testPath of relatedTestPaths) {
    items.push(
      makeItem(
        ticketId,
        "related_test_parses",
        testPath,
        "test",
        1,
        `Related test \`${testPath}\` parses.`,
      ),
    );
  }

  // Guarantee at least three verifiable items whenever the session changed
  // code. The fallbacks are still facts from the scan, not invented intent.
  if (changes.length > 0 && items.length < 3) {
    const first = changes[0];
    if (first) {
      const extract = extractByPath.get(first.path);
      items.push(
        makeItem(
          ticketId,
          "file_modified",
          first.path,
          "export-count",
          1,
          `\`${first.path}\` currently has ${extract?.exports.length ?? 0} parsed export(s).`,
        ),
      );
      items.push(
        makeItem(
          ticketId,
          "relative_imports_resolve",
          first.path,
          "import-count",
          1,
          `\`${first.path}\` currently has ${extract?.imports.length ?? 0} parsed import(s).`,
        ),
      );
    }
  }

  // Deduplicate by id while preserving deterministic generation order.
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.id)) {
      return false;
    }
    seen.add(item.id);
    return true;
  });
}

export function materializeTicket(
  input: MaterializeTicketInput,
): MaterializeTicketResult {
  const { session, diffResult, extracts, breakingChanges } = input;
  const ticketId = createTicketId(session, diffResult, breakingChanges, input.baseCommit);

  const changed = diffResult.changes
    .filter((change) => change.changeType !== "UNTOUCHED")
    .sort((a, b) => a.path.localeCompare(b.path));

  const currentByPath = currentExportsByPath(extracts);
  const dependencyCounts = buildDependencyCounts(extracts);

  const entriesInFile = new Map<string, number>();
  for (const extract of extracts) {
    entriesInFile.set(normalizeModulePath(extract.file), extract.exports.length);
  }
  const maxEntriesInFile = Math.max(0, ...entriesInFile.values());
  const maxDependentCount = Math.max(0, ...dependencyCounts.values());

  const changes: ChangeSet[] = changed.map((change) => {
    const file = normalizeModulePath(change.path);
    const current = currentByPath.get(file) ?? new Map<string, ExportInfo>();
    const previous = previousExports(change);
    const impactScore = scoreChange(change, current, previous, {
      dependencyCounts,
      maxDependentCount,
      entriesInFile,
      maxEntriesInFile,
      weights: input.weights,
    });
    return buildChangeSet(change, current, previous, impactScore);
  });

  const changedPaths = new Set(changes.map((change) => change.path));
  const tests = relatedTests(changedPaths, extracts);
  const { groups } = new TypeScriptChangeEngine().analyze({
    changes,
    fileDiffs: changed,
    extracts,
    baselineMissing: input.baselineMissing === true,
    dependencyCounts,
  });
  const checklist = groups.length > 0
    ? buildGroupChecklist(ticketId, groups)
    : buildChecklist(ticketId, changes, extracts, tests);

  const impactScore = changes.length > 0
    ? Math.max(...changes.map((change) => change.impactScore))
    : 0;

  const changeSummary = [
    `${diffResult.added.length} added`,
    `${diffResult.modified.length} modified`,
    `${diffResult.removed.length} removed`,
  ].join(", ");
  const summaryParts = [
    changeSummary,
    `${breakingChanges.length} breaking change(s)`,
    groups.length > 0 ? `${groups.length} group(s)` : `${checklist.length} checklist item(s)`,
  ];
  const summary = summaryParts.join("; ");
  const title = session.label
    ? `${session.label} — ${changeSummary}`
    : `Structural changes — ${changeSummary}`;

  const artifacts = [
    ...changes.map((change) => ({ kind: "file" as const, path: change.path })),
    ...tests.map((testPath) => ({ kind: "test" as const, path: testPath })),
    { kind: "session" as const, path: session.id },
  ];

  const ticket = TicketSchema.parse({
    schemaVersion: 1,
    id: ticketId,
    title: title.slice(0, 200),
    state: "open",
    createdAt: session.startedAt,
    updatedAt: input.generatedAt,
    sessionId: session.id,
    ...(session.label !== undefined ? { label: session.label } : {}),
    summary: summary.slice(0, 1000),
    impactScore,
    changes,
    groups,
    checklist,
    artifacts,
    stateHistory: [
      { state: "open", at: input.generatedAt, actor: "memo-log" },
    ],
  });

  return { ticket, markdown: renderTicketMarkdown(ticket) };
}

export function renderTicketMarkdown(ticket: Ticket): string {
  const lines: string[] = [
    `# ${ticket.title}`,
    "",
    `- **Ticket:** \`${ticket.id}\``,
    `- **State:** ${ticket.state}`,
    ...(ticket.blockedReason !== undefined ? [`- **Blocked reason:** ${ticket.blockedReason}`] : []),
    ...(ticket.staleReason !== undefined ? [`- **Stale reason:** ${ticket.staleReason}`] : []),
    `- **Session:** \`${ticket.sessionId ?? "none"}\``,
    `- **Created:** ${ticket.createdAt}`,
    `- **Priority:** ${ticket.groups.map((group) => group.risk).sort()[0] ?? "P3"}`,
    "",
    "## Summary",
    "",
    ticket.summary,
    "",
    "## Changes",
    "",
  ];

  for (const change of ticket.changes) {
    lines.push(
      `- ${change.changeType} \`${change.path}\` (${change.category})`,
    );
  }

  lines.push("", "## Checklist", "");
  for (const item of ticket.checklist) {
    lines.push(`- [${item.status === "done" ? "x" : " "}] ${item.text} ${item.ref}`);
  }

  if (ticket.groups.length > 0) {
    lines.push("", "## Groups", "");
    ticket.groups.forEach((group, index) => {
      const item = ticket.checklist[index];
      lines.push(
        `- [${item?.status === "done" ? "x" : " "}] ${group.risk} \`${group.kind}\` ${group.scopeKey} — ${group.fileCount} file(s), ${group.auditRefCount} audit ref(s)`,
      );
      for (const ref of group.audit.slice(0, 20)) {
        lines.push(`  - ${ref.ref}${ref.symbol !== undefined ? ` (${ref.symbol})` : ""}`);
      }
      if (group.audit.length > 20) {
        lines.push(`  - … ${group.audit.length - 20} more audit ref(s)`);
      }
    });
  }

  if (ticket.artifacts.length > 0) {
    lines.push("", "## Artifacts", "");
    for (const artifact of ticket.artifacts) {
      lines.push(`- ${artifact.kind}: \`${artifact.path ?? artifact.ref ?? artifact.sha ?? ""}\``);
    }
  }

  lines.push("");
  return lines.join("\n");
}

export interface WriteTicketResult {
  ticket: Ticket;
  jsonPath: string;
  markdownPath: string;
}

export function writeTicket(rootDir: string, ticket: Ticket): WriteTicketResult {
  assertTicketId(ticket.id);
  const directory = join(rootDir, TICKETS_DIR);
  const changedPaths = new Set(ticket.changes.map((change) => change.path));
  if (changedPaths.size > 0) {
    for (const previous of loadTickets(rootDir)) {
      if (
        previous.id === ticket.id ||
        (previous.state !== "open" && previous.state !== "needs_review") ||
        !previous.changes.some((change) => changedPaths.has(change.path))
      ) continue;
      const reason = `Superseded by ${ticket.id}: a newer scan covers overlapping files.`;
      const stale = TicketSchema.parse({
        ...previous,
        state: "superseded",
        supersededBy: ticket.id,
        staleReason: reason,
        updatedAt: ticket.updatedAt,
        stateHistory: [
          ...previous.stateHistory,
          { state: "superseded", at: ticket.updatedAt, actor: "memo-log" },
        ],
      });
      writeFileAtomicSync(join(directory, `${stale.id}.json`), `${JSON.stringify(stale, null, 2)}\n`);
      writeFileAtomicSync(join(directory, `${stale.id}.md`), renderTicketMarkdown(stale));
    }
  }
  const jsonPath = join(directory, `${ticket.id}.json`);
  const markdownPath = join(directory, `${ticket.id}.md`);
  writeFileAtomicSync(jsonPath, `${JSON.stringify(ticket, null, 2)}\n`);
  writeFileAtomicSync(markdownPath, renderTicketMarkdown(ticket));
  return { ticket, jsonPath, markdownPath };
}

export function loadTicket(rootDir: string, ticketId: string): Ticket | null {
  assertTicketId(ticketId);
  const path = join(rootDir, TICKETS_DIR, `${ticketId}.json`);
  if (!existsSync(path)) {
    return null;
  }
  try {
    const parsed = TicketSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function loadTickets(rootDir: string): Ticket[] {
  const directory = join(rootDir, TICKETS_DIR);
  if (!existsSync(directory)) {
    return [];
  }

  const tickets: Ticket[] = [];
  for (const entry of readdirSync(directory).sort((a, b) => a.localeCompare(b))) {
    if (!entry.endsWith(".json")) {
      continue;
    }
    const path = join(directory, entry);
    try {
      const parsed = TicketSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
      if (parsed.success) {
        tickets.push(parsed.data);
      }
    } catch {
      // Ignore corrupt ticket files; the next materialization rewrites them.
    }
  }

  tickets.sort((a, b) => {
    const byCreated = b.createdAt.localeCompare(a.createdAt);
    if (byCreated !== 0) return byCreated;
    return b.id.localeCompare(a.id);
  });
  return tickets;
}
