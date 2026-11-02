// Deterministic verification for machine supplied ticket claims.
// The engine checks only cited ticket groups and their reference-only evidence.
import { z } from "zod";

import type { AuditRef, ChangeGroup, ChangeGroupRisk, Ticket } from "../types/ticket.js";

const ClaimSchema = z.object({
  id: z.string().min(1).max(120),
  op: z.string().min(1).max(80),
  args: z.record(z.string(), z.unknown()).default({}),
  citeGroupIds: z.array(z.string().min(1).max(120)).default([]),
  citeHunkIds: z.array(z.string().min(1).max(120)).default([]),
  symbols: z.array(z.string().min(1).max(200)).optional(),
  text: z.string().max(2000).optional(),
}).strict();

export const ClaimBundleSchema = z.object({
  schema: z.literal("memo-log.claims/v1"),
  ticketId: z.string().regex(/^T-[0-9a-f]{12}$/),
  claims: z.array(ClaimSchema).max(100),
}).strict();

export type ClaimBundle = z.infer<typeof ClaimBundleSchema>;
export type ClaimVerdictStatus = "supported" | "contradicted" | "unverifiable";

export interface ClaimVerdict {
  id: string;
  status: ClaimVerdictStatus;
  code: string;
  reason: string;
  evidence: AuditRef[];
  truncated: boolean;
}

export interface ClaimVerificationResult {
  kind: "memo-log-claim-verification";
  schema: 1;
  ticketId: string;
  verdicts: ClaimVerdict[];
  summary: { supported: number; contradicted: number; unverifiable: number };
}

const EVIDENCE_LIMIT = 20;
const KIND_VALUES = new Set<string>([
  "baseline", "api_break", "api_add", "behavior", "rename_move", "reexport_churn",
  "deps", "generated", "formatting", "tests", "config_ci", "docs", "security_sink", "misc",
]);
const RISK_RANK: Record<ChangeGroupRisk, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

function canonicalGroupId(id: string): string {
  return `G:${id.startsWith("G:") ? id.slice(2) : id}`;
}

function canonicalHunkId(id: string): string {
  return `H:${id.startsWith("H:") ? id.slice(2) : id}`;
}

function riskArg(value: unknown): ChangeGroupRisk | undefined {
  return value === "P0" || value === "P1" || value === "P2" || value === "P3" ? value : undefined;
}

function evidenceFor(groups: readonly ChangeGroup[]): { refs: AuditRef[]; truncated: boolean } {
  const refs = new Map<string, AuditRef>();
  for (const group of groups) {
    for (const ref of group.audit) {
      const key = `${ref.path}\0${ref.startLine}\0${ref.endLine}\0${ref.symbol ?? ""}\0${ref.rule ?? ""}`;
      refs.set(key, ref);
    }
  }
  const sorted = [...refs.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, ref]) => ref);
  return { refs: sorted.slice(0, EVIDENCE_LIMIT), truncated: sorted.length > EVIDENCE_LIMIT };
}

function verdict(
  claim: ClaimBundle["claims"][number],
  status: ClaimVerdictStatus,
  code: string,
  reason: string,
  groups: readonly ChangeGroup[],
): ClaimVerdict {
  const evidence = evidenceFor(groups);
  return { id: claim.id, status, code, reason, evidence: evidence.refs, truncated: evidence.truncated };
}

function evaluateClaim(
  claim: ClaimBundle["claims"][number],
  ticket: Ticket,
): ClaimVerdict {
  const groupById = new Map(ticket.groups.map((group) => [group.id, group]));
  const groupsByHunk = new Map<string, ChangeGroup[]>();
  for (const group of ticket.groups) {
    for (const hunkId of group.hunkIds) {
      const rows = groupsByHunk.get(hunkId) ?? [];
      rows.push(group);
      groupsByHunk.set(hunkId, rows);
    }
  }

  if (claim.citeGroupIds.length === 0 && claim.citeHunkIds.length === 0) {
    return verdict(claim, "contradicted", "MISSING_CITE", "Claim must cite at least one ticket group or hunk.", []);
  }

  const citedGroups: ChangeGroup[] = [];
  let invalidCite = false;
  for (const id of claim.citeGroupIds) {
    const group = groupById.get(canonicalGroupId(id));
    if (!group) invalidCite = true;
    else citedGroups.push(group);
  }
  for (const id of claim.citeHunkIds) {
    const groups = groupsByHunk.get(canonicalHunkId(id));
    if (!groups) invalidCite = true;
    else citedGroups.push(...groups);
  }
  const selected = [...new Map(citedGroups.map((group) => [group.id, group])).values()]
    .sort((a, b) => a.id.localeCompare(b.id));
  if (invalidCite || selected.length === 0) {
    return verdict(claim, "contradicted", "INVALID_CITE", "One or more cited group or hunk IDs do not belong to this ticket.", selected);
  }

  if (claim.symbols?.length) {
    const citedSymbols = new Set(selected.flatMap((group) => group.audit.flatMap((ref) => ref.symbol ? [ref.symbol] : [])));
    const missing = claim.symbols.filter((symbol) => !citedSymbols.has(symbol));
    if (missing.length > 0) {
      return verdict(claim, "contradicted", "SYMBOL_MISMATCH", `Cited groups do not contain symbol(s): ${missing.join(", ")}.`, selected);
    }
  }

  if (claim.text && /\b(faster|fastest|more secure|secure|safer|safest|improved performance)\b/i.test(claim.text)) {
    return verdict(claim, "unverifiable", "NON_GROUNDABLE", "Performance and security adjectives require a metric fact, which this ticket does not record.", selected);
  }

  if (claim.op === "only_kind") {
    const kind = claim.args["kind"];
    if (typeof kind !== "string" || !KIND_VALUES.has(kind)) {
      return verdict(claim, "unverifiable", "INVALID_ARGUMENT", "only_kind requires a supported args.kind.", selected);
    }
    const matches = selected.every((group) => group.kind === kind);
    return verdict(claim, matches ? "supported" : "contradicted", matches ? "SUPPORTED" : "KIND_MISMATCH", matches ? `All cited groups are ${kind}.` : `At least one cited group is not ${kind}.`, selected);
  }

  if (claim.op === "includes_kind" || claim.op === "excludes_kind") {
    const kind = claim.args["kind"];
    if (typeof kind !== "string" || !KIND_VALUES.has(kind)) {
      return verdict(claim, "unverifiable", "INVALID_ARGUMENT", `${claim.op} requires a supported args.kind.`, selected);
    }
    const included = selected.some((group) => group.kind === kind);
    const matches = claim.op === "includes_kind" ? included : !included;
    return verdict(claim, matches ? "supported" : "contradicted", matches ? "SUPPORTED" : "KIND_MISMATCH", matches ? `Cited groups ${claim.op === "includes_kind" ? "include" : "exclude"} ${kind}.` : `Cited groups do not satisfy ${claim.op} ${kind}.`, selected);
  }

  if (claim.op === "no_signature_change") {
    const hasApiBreak = selected.some((group) => group.kind === "api_break");
    return verdict(claim, hasApiBreak ? "contradicted" : "supported", hasApiBreak ? "SIGNATURE_CHANGE_FOUND" : "SUPPORTED", hasApiBreak ? "Cited groups include signature changes." : "No signature changes appear in the cited groups.", selected);
  }

  if (claim.op === "touches_path") {
    const target = claim.args["path"];
    if (typeof target !== "string" || target.length === 0) {
      return verdict(claim, "unverifiable", "INVALID_ARGUMENT", "touches_path requires args.path.", selected);
    }
    const prefix = target.endsWith("/") ? target : `${target}/`;
    const matches = selected.some((group) => group.audit.some((ref) => ref.path === target || ref.path.startsWith(prefix)));
    return verdict(claim, matches ? "supported" : "contradicted", matches ? "SUPPORTED" : "PATH_NOT_FOUND", matches ? `Cited groups touch ${target}.` : `Cited groups do not touch ${target}.`, selected);
  }

  if (claim.op === "touches_symbol") {
    const symbol = claim.args["symbol"];
    if (typeof symbol !== "string" || symbol.length === 0) {
      return verdict(claim, "unverifiable", "INVALID_ARGUMENT", "touches_symbol requires args.symbol.", selected);
    }
    const matches = selected.some((group) => group.audit.some((ref) => ref.symbol === symbol));
    return verdict(claim, matches ? "supported" : "contradicted", matches ? "SUPPORTED" : "SYMBOL_NOT_FOUND", matches ? `Cited groups contain ${symbol}.` : `Cited groups do not contain ${symbol}.`, selected);
  }

  if (claim.op === "max_risk") {
    const maxRisk = riskArg(claim.args["risk"]);
    if (!maxRisk) return verdict(claim, "unverifiable", "INVALID_ARGUMENT", "max_risk requires args.risk from P0 to P3.", selected);
    const matches = selected.every((group) => RISK_RANK[group.risk] >= RISK_RANK[maxRisk]);
    return verdict(claim, matches ? "supported" : "contradicted", matches ? "SUPPORTED" : "RISK_EXCEEDED", matches ? `All cited groups are at or below ${maxRisk}.` : `At least one cited group is higher risk than ${maxRisk}.`, selected);
  }

  if (claim.op === "file_count_lte") {
    const maxFiles = claim.args["n"];
    if (typeof maxFiles !== "number" || !Number.isInteger(maxFiles) || maxFiles < 0) {
      return verdict(claim, "unverifiable", "INVALID_ARGUMENT", "file_count_lte requires a non-negative integer args.n.", selected);
    }
    const fileCount = selected.reduce((sum, group) => sum + group.fileCount, 0);
    const matches = fileCount <= maxFiles;
    return verdict(claim, matches ? "supported" : "contradicted", matches ? "SUPPORTED" : "FILE_COUNT_EXCEEDED", matches ? `Cited groups touch ${fileCount} file(s), within the limit ${maxFiles}.` : `Cited groups touch ${fileCount} file(s), above the limit ${maxFiles}.`, selected);
  }

  return verdict(claim, "unverifiable", "UNSUPPORTED_OP", `Unsupported claim operation: ${claim.op}.`, selected);
}

export function verifyClaimBundle(bundleInput: unknown, ticket: Ticket): ClaimVerificationResult {
  const bundle = ClaimBundleSchema.parse(bundleInput);
  if (bundle.ticketId !== ticket.id) {
    throw new Error(`Claim bundle ticketId ${bundle.ticketId} does not match ticket ${ticket.id}.`);
  }
  const verdicts = bundle.claims.map((claim) => evaluateClaim(claim, ticket));
  const summary = { supported: 0, contradicted: 0, unverifiable: 0 };
  for (const result of verdicts) summary[result.status]++;
  return {
    kind: "memo-log-claim-verification",
    schema: 1,
    ticketId: bundle.ticketId,
    verdicts,
    summary,
  };
}
