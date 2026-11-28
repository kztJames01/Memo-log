// Shared, read-only core behind `memo-log context`, `memo-log review`, and the future
// MCP tools / TUI. It returns a Zod-validated TaskContextResultV1 and never parses Markdown.
import type { AnalyzeFileOptions } from "../../parsers/structural.js";
import { resolveSecureRoot } from "../../security/index.js";
import {
  BASELINE_ANALYZER_VERSION,
} from "../../types/baseline.js";
import {
  DEFAULT_CONTEXT_HARD_BYTE_LIMIT,
  DEFAULT_CONTEXT_TOKEN_BUDGET,
  TaskContextResultV1Schema,
  type ChangeFindingRecord,
  type EvidenceRef,
  type SelectedContextCandidate,
  type TaskContextMode,
  type TaskContextResultV1,
} from "../../types/context.js";
import {
  listBaselines,
  loadBaseline,
  validateBaselineName,
  verifyBaseline,
  type LoadedBaseline,
} from "../baseline.js";
import { analysisMap, compareSnapshots, type ChangeReviewResult } from "../changeReview.js";
import { CliError, ExitCode } from "../errors.js";
import {
  collectUnparsedFiles,
  loadBaselineSnapshot,
  loadCurrentSnapshot,
  type UnparsedFile,
} from "../snapshots.js";
import type { StructuralCache } from "../structuralCache.js";
import { normalizeFocus } from "./focus.js";
import { rankCandidates } from "./ranker.js";
import { buildRelationshipGraph } from "./relationships.js";
import { compareStrings } from "./util.js";
import { resolveWorkspaceScope } from "./workspace.js";

export const DEFAULT_REVIEW_TASK = "Review changes since baseline";
export const BASELINE_AUTO_SELECTED_PREFIX = "BASELINE_AUTO_SELECTED: ";
export const TOKEN_MARGIN_RATIO = 0.15;
export const MAX_TASK_LENGTH = 1000;
export const MAX_COVERAGE_ENTRIES = 50;
export const MAX_WARNINGS = 50;
/** Upper bound for numeric budgets; larger requests should use "max". */
export const MAX_NUMERIC_TOKEN_BUDGET = 10_000_000;

const FINDINGS_BUDGET_SHARE = 0.5;
const HARD_LIMIT_SLACK_BYTES = 64;
const WIDE_PLACEHOLDER = 999_999_999;
const NORMALIZED_META = { generatedAt: "1970-01-01T00:00:00.000Z", elapsedMs: 0 } as const;

const FINDING_KIND_PRIORITY: Readonly<Record<string, number>> = {
  signature_changed: 0,
  calls_changed: 1,
  body_changed: 2,
  symbol_removed: 3,
  file_removed: 4,
  symbol_added: 5,
  file_added: 6,
  no_behavioral_claim: 7,
};

export interface BuildTaskContextOptions {
  targetDir: string;
  task: string;
  /** Present: review mode against this baseline. Absent: task preparation mode. */
  baselineName?: string | undefined;
  /** Estimated token budget, or "max" to fill up to the hard byte limit. */
  budgetTokens?: TokenBudget | undefined;
  config?: string | undefined;
  analyze?: AnalyzeFileOptions | undefined;
  /** Extra machine-readable warnings to include (counted against the budget). */
  extraWarnings?: readonly string[] | undefined;
  /** Optional parse cache. Without it nothing is cached and nothing extra is written. */
  cache?: StructuralCache | undefined;
  /**
   * Pin the baseline: its manifest digest must equal this value (64 hex characters, ideally stored
   * outside the project) and its blobs must verify, before any blob is analyzed.
   */
  expectDigest?: string | undefined;
  /** Files or directories (relative to the project root) to boost in the ranking. Never excludes anything. */
  focusPaths?: readonly string[] | undefined;
  /** Exact symbol names or qualified names to boost in the ranking. Never excludes anything. */
  focusSymbols?: readonly string[] | undefined;
  /** Throw BUDGET_TOO_SMALL instead of returning a warning when the metadata exceeds the requested budget. */
  strictBudget?: boolean | undefined;
}

/** chars / 4, plus a 15% safety margin. This is an estimate, never a tokenizer count. */
export function estimateTokens(chars: number): number {
  return Math.ceil((chars / 4) * (1 + TOKEN_MARGIN_RATIO));
}

export type TokenBudget = number | "max";

/**
 * The budget used for "max": the hard byte limit expressed in estimated tokens. Because a
 * character is at least one UTF-8 byte, the hard byte limit is always the binding constraint.
 */
export const MAX_CONTEXT_TOKEN_BUDGET = estimateTokens(DEFAULT_CONTEXT_HARD_BYTE_LIMIT);

function normalizeTask(task: string): string {
  const trimmed = task.replace(/\s+/g, " ").trim();
  if (trimmed.length === 0) {
    throw new CliError("A task description is required.", ExitCode.ConfigError);
  }
  if (trimmed.length > MAX_TASK_LENGTH) {
    throw new CliError(`The task description is too long (max ${MAX_TASK_LENGTH} characters).`, ExitCode.ConfigError);
  }
  return trimmed;
}

function normalizeBudget(budgetTokens: TokenBudget | undefined): number {
  if (budgetTokens === "max") {
    return MAX_CONTEXT_TOKEN_BUDGET;
  }
  const budget = budgetTokens ?? DEFAULT_CONTEXT_TOKEN_BUDGET;
  if (!Number.isInteger(budget) || budget <= 0 || budget > MAX_NUMERIC_TOKEN_BUDGET) {
    throw new CliError("The token budget must be a positive integer.", ExitCode.ConfigError);
  }
  return budget;
}

function normalizeExpectDigest(expectDigest: string | undefined, baselineName: string | undefined): string | undefined {
  if (expectDigest === undefined) {
    return undefined;
  }
  if (typeof expectDigest !== "string" || !/^[0-9a-fA-F]{64}$/.test(expectDigest)) {
    throw new CliError("Invalid expectDigest: expected 64 hexadecimal characters (a SHA-256 digest).", ExitCode.ConfigError);
  }
  if (baselineName === undefined) {
    throw new CliError(
      "expectDigest pins a baseline, but no baseline was selected (review mode with --baseline is required).",
      ExitCode.ConfigError,
    );
  }
  return expectDigest.toLowerCase();
}

/** Fails closed unless the loaded baseline is the pinned one and all of its blobs verify. */
async function assertPinnedBaseline(rootDir: string, loaded: LoadedBaseline, expectDigest: string): Promise<void> {
  const actual = loaded.manifest.manifestDigest;
  if (actual !== expectDigest) {
    throw new CliError(
      `BASELINE_DIGEST_MISMATCH: baseline "${loaded.manifest.name}" has manifest digest ${actual} but ${expectDigest} was pinned. The baseline was modified or replaced after it was pinned.`,
      ExitCode.ConfigError,
    );
  }
  // Re-verifies the manifest digest and every blob hash, before any blob is analyzed.
  await verifyBaseline(rootDir, loaded.manifest.name, expectDigest);
}

function dedupeStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values));
}

function capList<T>(items: readonly T[], label: string, warnings: string[]): T[] {
  if (items.length <= MAX_COVERAGE_ENTRIES) {
    return [...items];
  }
  warnings.push(
    `COVERAGE_TRUNCATED: ${label} listed ${MAX_COVERAGE_ENTRIES} of ${items.length} entries.`,
  );
  return items.slice(0, MAX_COVERAGE_ENTRIES);
}

function evidenceKey(evidence: EvidenceRef): string {
  return `${evidence.snapshot}\u0000${evidence.path}\u0000${evidence.range.startLine}\u0000${evidence.range.endLine}`;
}

interface Size {
  chars: number;
  bytes: number;
}

function sizeOfJson(value: unknown): Size {
  const json = JSON.stringify(value);
  return { chars: json.length, bytes: Buffer.byteLength(json, "utf8") };
}

/** Canonical serialization of a whole result (meta normalized); one full pass over the result. */
function measure(result: TaskContextResultV1): Size {
  return sizeOfJson({ ...result, meta: NORMALIZED_META });
}

/** @internal Exact canonical size of a result; exported so tests can check the incremental accounting. */
export function measureCanonical(result: TaskContextResultV1): { chars: number; bytes: number } {
  return measure(result);
}

/** @internal What the budget sizer tracked incrementally, and the exact result those numbers describe. */
export interface BudgetAudit {
  trackedChars: number;
  trackedBytes: number;
  sized: TaskContextResultV1;
}

let budgetAuditHook: ((audit: BudgetAudit) => void) | undefined;

/** @internal Test-only observer of the budget sizer; pass `undefined` to remove it. Has no effect on results. */
export function setBudgetAuditHook(hook: ((audit: BudgetAudit) => void) | undefined): void {
  budgetAuditHook = hook;
}

function budgetMetadata(
  requestedTokens: number,
  estimatedTokens: number,
  serializedBytes: number,
): TaskContextResultV1["budget"] {
  return {
    requestedTokens,
    estimatedTokens,
    isEstimate: true,
    method: "chars_div_4_with_margin",
    marginRatio: TOKEN_MARGIN_RATIO,
    hardByteLimit: DEFAULT_CONTEXT_HARD_BYTE_LIMIT,
    serializedBytes,
  };
}

function withBudget(
  base: TaskContextResultV1,
  requestedTokens: number,
  estimatedTokens: number,
  serializedBytes: number,
): TaskContextResultV1 {
  return { ...base, budget: budgetMetadata(requestedTokens, estimatedTokens, serializedBytes) };
}

function budgetTooSmall(detail: string): CliError {
  return new CliError(`BUDGET_TOO_SMALL: ${detail}`, ExitCode.ConfigError);
}

function hardLimitError(bytes: number): CliError {
  return budgetTooSmall(
    `The mandatory metadata alone needs ${bytes} bytes, which does not fit the hard limit of ${DEFAULT_CONTEXT_HARD_BYTE_LIMIT} bytes. ` +
      "Reduce the configured exclusions or analyze a smaller scope.",
  );
}

/**
 * Fits findings and candidates into the budget. Mandatory metadata (identity, coverage,
 * warnings, omissions) is always kept; lower-ranked findings and candidates are omitted
 * whole, never cut mid-record, so the JSON stays valid.
 *
 * Sizing is incremental: the skeleton is serialized once, then each finding or candidate is
 * serialized on its own and its length added (plus one comma when it is not the first element
 * of its array). That is exactly the length it contributes to the whole result, so the
 * decisions are identical to re-serializing everything, at O(N) instead of O(N^2).
 */
function applyBudget(
  skeleton: TaskContextResultV1,
  findings: readonly ChangeFindingRecord[],
  candidates: readonly SelectedContextCandidate[],
  requestedTokens: number,
  preOmitted: Record<string, number>,
  strictBudget: boolean,
): TaskContextResultV1 {
  const hardFitBytes = DEFAULT_CONTEXT_HARD_BYTE_LIMIT - HARD_LIMIT_SLACK_BYTES;
  const fits = (chars: number, bytes: number): boolean =>
    estimateTokens(chars) <= requestedTokens && bytes <= hardFitBytes;

  const build = (
    keptFindings: ChangeFindingRecord[],
    keptCandidates: SelectedContextCandidate[],
    omissions: Record<string, number>,
    warnings: string[],
  ): TaskContextResultV1 => {
    const totalOmitted = Object.values(omissions).reduce((sum, value) => sum + value, 0);
    return {
      ...skeleton,
      findings: keptFindings,
      selected: keptCandidates,
      omissions: { totalOmitted, byReason: { ...omissions } },
      warnings,
    };
  };

  const omissions: Record<string, number> = { ...preOmitted };
  let warnings = [...skeleton.warnings];
  const keptFindings: ChangeFindingRecord[] = [];
  const keptCandidates: SelectedContextCandidate[] = [];

  const base = measure(
    withBudget(build([], [], omissions, warnings), requestedTokens, WIDE_PLACEHOLDER, WIDE_PLACEHOLDER),
  );
  if (base.bytes > hardFitBytes) {
    throw hardLimitError(base.bytes);
  }
  if (estimateTokens(base.chars) > requestedTokens) {
    if (strictBudget) {
      throw budgetTooSmall(
        `The mandatory metadata alone needs about ${estimateTokens(base.chars)} estimated tokens but only ${requestedTokens} were requested (strictBudget). Increase the budget.`,
      );
    }
    warnings = [
      ...warnings,
      "BUDGET_TOO_SMALL: The mandatory metadata alone exceeds the requested budget; no findings or code were included. Increase --budget.",
    ];
    if (findings.length > 0) {
      omissions.BUDGET_FINDINGS = findings.length;
    }
    if (candidates.length > 0) {
      omissions.BUDGET_CANDIDATES = candidates.length;
    }
    return build([], [], omissions, warnings);
  }

  let chars = base.chars;
  let bytes = base.bytes;
  const omissionsAtSizing = { ...omissions };
  const capChars = Math.floor((requestedTokens * 4) / (1 + TOKEN_MARGIN_RATIO));
  const findingsLimitChars = chars + Math.floor(Math.max(0, capChars - chars) * FINDINGS_BUDGET_SHARE);

  const findingSizes = new Map<number, Size>();
  const findingSize = (index: number, finding: ChangeFindingRecord): Size => {
    let size = findingSizes.get(index);
    if (size === undefined) {
      size = sizeOfJson(finding);
      findingSizes.set(index, size);
    }
    return size;
  };
  /** Adding to an array that already has elements also adds one comma. */
  const comma = (count: number): number => (count > 0 ? 1 : 0);

  // Phase 1: the most task-relevant findings, up to half of the available room.
  let findingIndex = 0;
  for (; findingIndex < findings.length; findingIndex += 1) {
    const finding = findings[findingIndex];
    if (finding === undefined) {
      break;
    }
    const size = findingSize(findingIndex, finding);
    const attemptChars = chars + size.chars + comma(keptFindings.length);
    const attemptBytes = bytes + size.bytes + comma(keptFindings.length);
    if (!fits(attemptChars, attemptBytes) || attemptChars > findingsLimitChars) {
      break;
    }
    keptFindings.push(finding);
    chars = attemptChars;
    bytes = attemptBytes;
  }

  // Phase 2: ranked candidates. An excerpt already shown in an included finding is not repeated.
  const shown = new Set<string>();
  for (const finding of keptFindings) {
    for (const evidence of [finding.baselineEvidence, finding.currentEvidence]) {
      if (evidence?.excerpt !== undefined) {
        shown.add(evidenceKey(evidence));
      }
    }
  }
  let candidateIndex = 0;
  for (; candidateIndex < candidates.length; candidateIndex += 1) {
    const candidate = candidates[candidateIndex];
    if (candidate === undefined) {
      break;
    }
    const compact: SelectedContextCandidate = {
      ...candidate,
      evidence: candidate.evidence.map((evidence) => {
        if (evidence.excerpt !== undefined && shown.has(evidenceKey(evidence))) {
          const { excerpt: _excerpt, ...rest } = evidence;
          return rest;
        }
        return evidence;
      }),
    };
    const size = sizeOfJson(compact);
    const attemptChars = chars + size.chars + comma(keptCandidates.length);
    const attemptBytes = bytes + size.bytes + comma(keptCandidates.length);
    if (!fits(attemptChars, attemptBytes)) {
      break;
    }
    keptCandidates.push(compact);
    chars = attemptChars;
    bytes = attemptBytes;
  }

  // Phase 3: any remaining findings that still fit.
  for (; findingIndex < findings.length; findingIndex += 1) {
    const finding = findings[findingIndex];
    if (finding === undefined) {
      break;
    }
    const size = findingSize(findingIndex, finding);
    const attemptChars = chars + size.chars + comma(keptFindings.length);
    const attemptBytes = bytes + size.bytes + comma(keptFindings.length);
    if (!fits(attemptChars, attemptBytes)) {
      break;
    }
    keptFindings.push(finding);
    chars = attemptChars;
    bytes = attemptBytes;
  }

  if (budgetAuditHook !== undefined) {
    budgetAuditHook({
      trackedChars: chars,
      trackedBytes: bytes,
      sized: withBudget(
        build(keptFindings, keptCandidates, omissionsAtSizing, warnings),
        requestedTokens,
        WIDE_PLACEHOLDER,
        WIDE_PLACEHOLDER,
      ),
    });
  }
  if (findingIndex < findings.length) {
    omissions.BUDGET_FINDINGS = findings.length - keptFindings.length;
  }
  if (candidateIndex < candidates.length) {
    omissions.BUDGET_CANDIDATES = candidates.length - keptCandidates.length;
  }
  return build(keptFindings, keptCandidates, omissions, warnings);
}

interface SizedResult {
  result: TaskContextResultV1;
  estimatedTokens: number;
  serializedBytes: number;
}

/**
 * serializedBytes and estimatedTokens describe the serialization that contains them, so
 * iterate to a fixed point (digit widths rarely change after the first pass).
 */
function sizeToFixedPoint(result: TaskContextResultV1, requestedTokens: number): SizedResult {
  let estimatedTokens = 0;
  let serializedBytes = 0;
  let candidate = withBudget(result, requestedTokens, estimatedTokens, serializedBytes);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const sized = measure(candidate);
    const nextTokens = estimateTokens(sized.chars);
    if (nextTokens === estimatedTokens && sized.bytes === serializedBytes) {
      break;
    }
    estimatedTokens = nextTokens;
    serializedBytes = sized.bytes;
    candidate = withBudget(result, requestedTokens, estimatedTokens, serializedBytes);
  }
  return { result: candidate, estimatedTokens, serializedBytes };
}

/** Drops the lowest-ranked kept item (candidates first, then findings) and records it as omitted. */
function dropTailItem(result: TaskContextResultV1): TaskContextResultV1 {
  const byReason = { ...result.omissions.byReason };
  let findings = result.findings;
  let selected = result.selected;
  if (selected.length > 0) {
    selected = selected.slice(0, -1);
    byReason.BUDGET_CANDIDATES = (byReason.BUDGET_CANDIDATES ?? 0) + 1;
  } else {
    findings = findings.slice(0, -1);
    byReason.BUDGET_FINDINGS = (byReason.BUDGET_FINDINGS ?? 0) + 1;
  }
  const totalOmitted = Object.values(byReason).reduce((sum, value) => sum + value, 0);
  return { ...result, findings, selected, omissions: { totalOmitted, byReason } };
}

/**
 * Exact verification pass. The omission counters and the digits of the budget fields are only
 * known after the fit loop, so they can push the real serialization a little past the limit the
 * loop checked. If that happens, trim tail items and re-verify. Mandatory metadata that exceeds
 * the hard byte limit on its own is an error, never an oversized result.
 */
function finalizeBudget(
  budgeted: TaskContextResultV1,
  requestedTokens: number,
  startedAt: number,
): TaskContextResultV1 {
  let current = budgeted;
  let sized = sizeToFixedPoint(current, requestedTokens);
  for (;;) {
    const itemCount = current.findings.length + current.selected.length;
    const overHard = sized.serializedBytes > DEFAULT_CONTEXT_HARD_BYTE_LIMIT;
    const overTokens = sized.estimatedTokens > requestedTokens;
    if (!overHard && !(overTokens && itemCount > 0)) {
      break;
    }
    if (itemCount === 0) {
      throw hardLimitError(sized.serializedBytes);
    }
    current = dropTailItem(current);
    sized = sizeToFixedPoint(current, requestedTokens);
  }
  const finalResult: TaskContextResultV1 = {
    ...sized.result,
    meta: {
      generatedAt: new Date().toISOString(),
      elapsedMs: Math.max(0, Date.now() - startedAt),
    },
  };
  const parsed = TaskContextResultV1Schema.safeParse(finalResult);
  if (!parsed.success) {
    throw new CliError(
      "Internal error: the generated context did not satisfy its schema.",
      ExitCode.RuntimeError,
    );
  }
  return parsed.data;
}

function orderFindings(
  findings: readonly ChangeFindingRecord[],
  scoreBySymbol: ReadonlyMap<string, number>,
): ChangeFindingRecord[] {
  const relevance = (finding: ChangeFindingRecord): number =>
    finding.symbol === undefined ? 0 : (scoreBySymbol.get(`${finding.path}\u0000${finding.symbol}`) ?? 0);
  return [...findings].sort(
    (a, b) =>
      relevance(b) - relevance(a) ||
      (FINDING_KIND_PRIORITY[a.kind] ?? 99) - (FINDING_KIND_PRIORITY[b.kind] ?? 99) ||
      compareStrings(a.path, b.path) ||
      compareStrings(a.symbol ?? "", b.symbol ?? ""),
  );
}

/**
 * Builds the task context. Read-only: never writes the workspace, `.memo-log/state.json`,
 * or `.memo-log/baselines/`. Without `baselineName` it runs in task preparation mode and
 * reports no changes at all.
 */
export async function buildTaskContext(options: BuildTaskContextOptions): Promise<TaskContextResultV1> {
  const startedAt = Date.now();
  const task = normalizeTask(options.task);
  const requestedTokens = normalizeBudget(options.budgetTokens);
  const mode: TaskContextMode = options.baselineName === undefined ? "prepare" : "review";
  const analyze = options.analyze ?? {};
  const focus = normalizeFocus(options);
  const expectDigest = normalizeExpectDigest(options.expectDigest, options.baselineName);

  // A disk cache is read back from a file that anything able to write .memo-log/ could have
  // altered, so it is never used under a pinned digest (that would defeat the pin), and when it
  // is used the result says its analyses are unverified. A memory cache is always trusted.
  const diskCache = options.cache?.kind === "disk";
  const cache = diskCache && expectDigest !== undefined ? undefined : options.cache;
  const cacheWarnings = !diskCache
    ? []
    : expectDigest !== undefined
      ? [
          "DISK_CACHE_IGNORED_WITH_PIN: The disk cache was not used because a baseline digest is pinned (--expect-digest); every file was parsed from source.",
        ]
      : [
          "DISK_CACHE_UNVERIFIED: Cached structural analyses are read from .memo-log/structural-cache.json and are not integrity-verified; omit --cache, or pin the baseline with --expect-digest, to parse every file from source.",
        ];

  const rootDir = await resolveSecureRoot(options.targetDir);
  let loaded: LoadedBaseline | undefined;
  if (options.baselineName !== undefined) {
    loaded = await loadBaseline(rootDir, options.baselineName, { verifyBlobs: false });
    if (expectDigest !== undefined) {
      await assertPinnedBaseline(rootDir, loaded, expectDigest);
    }
  }
  const scope = resolveWorkspaceScope({
    rootDir,
    baseline: loaded,
    ...(options.config !== undefined ? { config: options.config } : {}),
  });

  const current = await loadCurrentSnapshot(rootDir, scope.scope, analyze, cache);
  const currentGraph = buildRelationshipGraph(analysisMap(current));

  let review: ChangeReviewResult = { findings: [], unparsedFiles: [], warnings: [] };
  if (loaded !== undefined) {
    const baseline = await loadBaselineSnapshot(loaded, analyze, cache);
    review = compareSnapshots({
      baseline,
      current,
      baselineGraph: buildRelationshipGraph(analysisMap(baseline)),
      currentGraph,
    });
  }
  const unparsed: UnparsedFile[] =
    loaded !== undefined ? review.unparsedFiles : collectUnparsedFiles(current);

  const ranked = rankCandidates({
    task,
    mode,
    current,
    graph: currentGraph,
    findings: review.findings,
    focus,
  });

  const warnings: string[] = [];
  const unparsedListed = capList(unparsed, "unparsedFiles", warnings);
  const unresolvedListed = capList(currentGraph.unresolved, "unresolvedImports", warnings);
  const exclusionsListed = capList(scope.exclusionsApplied, "exclusionsApplied", warnings);
  const allWarnings = dedupeStrings([
    ...(options.extraWarnings ?? []),
    ...cacheWarnings,
    ...current.warnings.slice(0, 10),
    ...review.warnings,
    ...ranked.warnings,
    ...warnings,
  ]);
  const finalWarnings =
    allWarnings.length > MAX_WARNINGS
      ? [
          ...allWarnings.slice(0, MAX_WARNINGS - 1),
          `WARNINGS_TRUNCATED: ${allWarnings.length - (MAX_WARNINGS - 1)} further warning(s) omitted.`,
        ]
      : allWarnings;

  const skeleton: TaskContextResultV1 = {
    schemaVersion: 1,
    mode,
    task,
    snapshotIdentity: {
      baselineName: loaded?.manifest.name ?? null,
      baselineManifestDigest: loaded?.manifest.manifestDigest ?? null,
      currentWorkspaceDigest: current.digest,
      analyzerVersion: BASELINE_ANALYZER_VERSION,
      configDigest: scope.configDigest,
    },
    noMatch: ranked.noMatch,
    budget: budgetMetadata(requestedTokens, 0, 0),
    coverage: {
      filesAnalyzed: current.files.size,
      filesSkipped: current.skipped.length,
      unparsedFiles: unparsedListed.map((entry) => ({ path: entry.path, reason: entry.reason })),
      unresolvedImports: unresolvedListed.map((entry) => ({
        path: entry.path,
        specifier: entry.specifier,
        reason: entry.reason,
      })),
      exclusionsApplied: exclusionsListed,
    },
    findings: [],
    selected: [],
    omissions: { totalOmitted: 0, byReason: {} },
    warnings: finalWarnings,
    meta: { ...NORMALIZED_META },
  };

  const budgeted = applyBudget(
    skeleton,
    orderFindings(review.findings, ranked.scoreBySymbol),
    ranked.candidates,
    requestedTokens,
    ranked.omitted,
    options.strictBudget === true,
  );
  const finalResult = finalizeBudget(budgeted, requestedTokens, startedAt);
  // Best-effort persistence for caches that have a backing store; never throws.
  await cache?.flush();
  return finalResult;
}

export interface BaselineSelection {
  name: string;
  /** Number of baselines available in the project. */
  total: number;
  /** True when the baseline was chosen automatically rather than passed explicitly. */
  auto: boolean;
}

/**
 * Chooses the baseline for a review: the explicit one, or the most recently created
 * (`createdAt DESC`, then `name ASC`). Fails clearly when none exists.
 */
export async function resolveReviewBaselineName(
  targetDir: string,
  explicit?: string,
): Promise<BaselineSelection> {
  const baselines = await listBaselines(targetDir);
  if (explicit !== undefined) {
    return { name: validateBaselineName(explicit), total: baselines.length, auto: false };
  }
  const newest = [...baselines].sort(
    (a, b) => compareStrings(b.createdAt, a.createdAt) || compareStrings(a.name, b.name),
  )[0];
  if (newest === undefined) {
    throw new CliError(
      'No baseline found. Capture one before the agent works with `memo-log baseline`, or prepare context without a baseline using `memo-log context "<your task>"`.',
      ExitCode.ConfigError,
    );
  }
  return { name: newest.name, total: baselines.length, auto: true };
}

export function describeBaselineSelection(selection: BaselineSelection): string {
  return selection.total === 1
    ? "only baseline; pass --baseline <name> to choose another"
    : `latest of ${selection.total}; pass --baseline <name> to choose another`;
}

export interface ReviewChangesOptions {
  targetDir: string;
  task?: string | undefined;
  /** Explicit baseline. When omitted the latest baseline is selected and labeled. */
  baselineName?: string | undefined;
  budgetTokens?: TokenBudget | undefined;
  config?: string | undefined;
  analyze?: AnalyzeFileOptions | undefined;
  cache?: StructuralCache | undefined;
  expectDigest?: string | undefined;
  focusPaths?: readonly string[] | undefined;
  focusSymbols?: readonly string[] | undefined;
  strictBudget?: boolean | undefined;
}

/** Review mode: what changed since the baseline, ranked against the task. */
export async function reviewChanges(options: ReviewChangesOptions): Promise<TaskContextResultV1> {
  const selection = await resolveReviewBaselineName(options.targetDir, options.baselineName);
  return buildTaskContext({
    targetDir: options.targetDir,
    task: options.task ?? DEFAULT_REVIEW_TASK,
    baselineName: selection.name,
    budgetTokens: options.budgetTokens,
    config: options.config,
    analyze: options.analyze,
    cache: options.cache,
    expectDigest: options.expectDigest,
    focusPaths: options.focusPaths,
    focusSymbols: options.focusSymbols,
    strictBudget: options.strictBudget,
    extraWarnings: selection.auto
      ? [`${BASELINE_AUTO_SELECTED_PREFIX}${describeBaselineSelection(selection)}`]
      : [],
  });
}
