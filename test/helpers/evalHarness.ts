// Shared by test/context-eval.test.ts and scripts/eval-context.ts: builds each labelled
// example's workspace in a temp dir, runs the real context core, and scores the result
// against the hand-written label. Labels never read the system's own output.
import fsp from "node:fs/promises";
import path from "node:path";
import { createBaseline } from "../../src/engine/baseline.js";
import { buildTaskContext } from "../../src/engine/context/index.js";
import { splitIdentifier, stem, tokenizeTask } from "../../src/engine/context/tokenize.js";
import { WEIGHTS } from "../../src/engine/context/ranker.js";
import type { TaskContextResultV1 } from "../../src/types/context.js";
import { copyTree, makeTempDir } from "./reviewFixtures.js";

export const EVAL_ROOT = path.resolve("test/fixtures/eval-set");
export const FIXTURES_DIR = path.resolve("test/fixtures");

export interface EvalRef {
  path: string;
  symbol?: string;
}

export interface RequiredRef extends EvalRef {
  /** Where the evidence must appear. Default "either". */
  in?: "selected" | "findings" | "either";
}

export interface ExpectedMiss extends EvalRef {
  /** Why the contract does not promise this item (documented, asserted to really be missing). */
  reason: string;
  in?: "selected" | "findings" | "either";
}

export interface EvalExpectations {
  noMatch?: boolean;
  /** The first selected candidate must be this one. */
  rankedFirst?: EvalRef;
  /** `higher` must be selected and rank strictly above `lower` (when `lower` is selected at all). */
  rankedAbove?: Array<{ higher: EvalRef; lower: EvalRef }>;
  unparsedFiles?: string[];
  unresolvedImports?: Array<{ path: string; specifier?: string }>;
  findingKinds?: Array<EvalRef & { kind: string }>;
  /** Candidate with this path must carry a RELATED_TEST reason. */
  relatedTests?: string[];
  /** Candidate with this path must carry a DIRECT_IMPORTER reason. */
  directImporters?: string[];
  /** At least this many items omitted for budget reasons, and totalOmitted must account for them. */
  budgetOmissionsAtLeast?: number;
  /** A finding's unknowns (or the selection's unknowns) must mention this text. */
  unknownsMention?: Array<EvalRef & { text: string }>;
}

export interface EvalLabel {
  id: string;
  language: "ts" | "py";
  category: string;
  mode: "review" | "prepare";
  /** Directory under test/fixtures containing before/ and/or after/. */
  project: string;
  /** review: baseline from before/, then after/ applied. prepare: only after/ exists. */
  setup: "baseline_then_after" | "after_only";
  nonGit?: boolean;
  task: string;
  budgetTokens?: number | "max";
  required: RequiredRef[];
  expectedMiss: ExpectedMiss[];
  /** Acceptable extra selections (counted as relevant, not as irrelevant). */
  acceptable: EvalRef[];
  forbiddenSelected: EvalRef[];
  forbiddenFindings: Array<EvalRef & { kinds?: string[] }>;
  expect: EvalExpectations;
  notes: string;
}

export interface EvalSet {
  schemaVersion: 1;
  examples: EvalLabel[];
}

export async function loadEvalSet(): Promise<EvalSet> {
  const raw = JSON.parse(await fsp.readFile(path.join(EVAL_ROOT, "labels.json"), "utf8")) as EvalSet;
  return raw;
}

async function listFilesRel(root: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fsp.readdir(path.join(root, rel), { withFileTypes: true })) {
    const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...(await listFilesRel(root, child)));
    } else if (entry.isFile()) {
      out.push(child);
    }
  }
  return out.sort();
}

/** Applies `after/` over a workspace that started as `before/`: removals, then overwrites. */
export async function applyAfterDirs(dir: string, beforeDir: string, afterDir: string): Promise<void> {
  const after = new Set(await listFilesRel(afterDir));
  for (const rel of await listFilesRel(beforeDir)) {
    if (!after.has(rel)) {
      await fsp.rm(path.join(dir, rel), { force: true });
    }
  }
  await copyTree(afterDir, dir);
}

export interface PreparedWorkspace {
  dir: string;
  baselineName: string | undefined;
  beforeDir: string | undefined;
  afterDir: string;
}

export async function prepareWorkspace(label: EvalLabel): Promise<PreparedWorkspace> {
  const projectDir = path.join(FIXTURES_DIR, label.project);
  const afterDir = path.join(projectDir, "after");
  const beforeDir = path.join(projectDir, "before");
  const dir = await makeTempDir(`memolog-eval-${label.id}-`);
  if (label.setup === "after_only") {
    await copyTree(afterDir, dir);
    return { dir, baselineName: undefined, beforeDir: undefined, afterDir };
  }
  await copyTree(beforeDir, dir);
  await createBaseline({ targetDir: dir, name: "base" });
  await applyAfterDirs(dir, beforeDir, afterDir);
  return { dir, baselineName: "base", beforeDir, afterDir };
}

export async function runExample(label: EvalLabel, workspace: PreparedWorkspace): Promise<TaskContextResultV1> {
  return buildTaskContext({
    targetDir: workspace.dir,
    task: label.task,
    ...(workspace.baselineName !== undefined ? { baselineName: workspace.baselineName } : {}),
    ...(label.budgetTokens !== undefined ? { budgetTokens: label.budgetTokens } : {}),
  });
}

const refMatches = (ref: EvalRef, itemPath: string, itemSymbol: string | undefined): boolean =>
  ref.path === itemPath && (ref.symbol === undefined || ref.symbol === itemSymbol);

const where = (ref: { in?: "selected" | "findings" | "either" }): "selected" | "findings" | "either" => ref.in ?? "either";

export function isEvidenced(result: TaskContextResultV1, ref: RequiredRef | ExpectedMiss): boolean {
  const scope = where(ref);
  const inSelected = result.selected.some((c) => refMatches(ref, c.path, c.symbol));
  const inFindings = result.findings.some((f) => refMatches(ref, f.path, f.symbol));
  return scope === "selected" ? inSelected : scope === "findings" ? inFindings : inSelected || inFindings;
}

export interface EvalScore {
  /** Recall over promised evidence; null when the label promises none. */
  recall: number | null;
  requiredTotal: number;
  requiredFound: number;
  missedRequired: string[];
  /** Expected misses that were in fact found (the label is stale) . */
  expectedMissesActuallyFound: string[];
  expectedMissesConfirmed: number;
  selectedCount: number;
  irrelevantSelections: number;
  omittedTotal: number;
  omissionReasons: Record<string, number>;
  coverageWarnings: string[];
  unsupportedClaims: string[];
  expectationFailures: string[];
  estimatedTokens: number;
  serializedBytes: number;
}

const showRef = (ref: EvalRef): string => (ref.symbol === undefined ? ref.path : `${ref.path}#${ref.symbol}`);

export function scoreExample(label: EvalLabel, result: TaskContextResultV1): EvalScore {
  const missedRequired: string[] = [];
  let requiredFound = 0;
  for (const ref of label.required) {
    if (isEvidenced(result, ref)) {
      requiredFound += 1;
    } else {
      missedRequired.push(showRef(ref));
    }
  }
  const expectedMissesActuallyFound = label.expectedMiss.filter((ref) => isEvidenced(result, ref)).map(showRef);

  const relevant: EvalRef[] = [...label.required, ...label.expectedMiss, ...label.acceptable];
  const irrelevantSelections = result.selected.filter(
    (c) => !relevant.some((ref) => refMatches(ref, c.path, c.symbol)),
  ).length;

  const unsupportedClaims: string[] = [];
  for (const ref of label.forbiddenSelected) {
    for (const c of result.selected) {
      if (refMatches(ref, c.path, c.symbol)) {
        unsupportedClaims.push(`selected forbidden ${showRef(ref)}`);
      }
    }
  }
  for (const ref of label.forbiddenFindings) {
    for (const f of result.findings) {
      if (refMatches(ref, f.path, f.symbol) && (ref.kinds === undefined || ref.kinds.includes(f.kind))) {
        unsupportedClaims.push(`forbidden finding ${f.kind} on ${showRef(ref)}`);
      }
    }
  }
  // A name-match claim must be backed by an actual shared word between the task and the symbol.
  const taskStems = new Set(tokenizeTask(label.task).map((term) => term.stem));
  for (const c of result.selected) {
    for (const reason of c.reasons) {
      if (reason.code === "EXACT_SYMBOL_MATCH" || reason.code === "EXACT_CHANGED_SYMBOL_MATCH") {
        const symbolStems = splitIdentifier(c.symbol ?? "").map((word) => stem(word));
        if (!symbolStems.some((s) => taskStems.has(s))) {
          unsupportedClaims.push(`name match claimed for ${c.path}#${c.symbol ?? ""} without a shared task word`);
        }
      }
      if (reason.code === "PATH_MATCH") {
        const pathStems = splitIdentifier(c.path).map((word) => stem(word));
        if (!pathStems.some((s) => taskStems.has(s))) {
          unsupportedClaims.push(`path match claimed for ${c.path} without a shared task word`);
        }
      }
    }
  }
  // Nothing may be claimed about a file that did not parse.
  const unparsedPaths = new Set(result.coverage.unparsedFiles.map((entry) => entry.path));
  for (const f of result.findings) {
    if (unparsedPaths.has(f.path) && f.symbol !== undefined) {
      unsupportedClaims.push(`symbol claim ${f.kind} on unparsed file ${f.path}#${f.symbol}`);
    }
  }
  for (const c of result.selected) {
    if (unparsedPaths.has(c.path)) {
      unsupportedClaims.push(`selected unparsed file ${c.path}`);
    }
  }

  const expectationFailures = checkExpectations(label, result);

  return {
    recall: label.required.length === 0 ? null : requiredFound / label.required.length,
    requiredTotal: label.required.length,
    requiredFound,
    missedRequired,
    expectedMissesActuallyFound,
    expectedMissesConfirmed: label.expectedMiss.length - expectedMissesActuallyFound.length,
    selectedCount: result.selected.length,
    irrelevantSelections,
    omittedTotal: result.omissions.totalOmitted,
    omissionReasons: result.omissions.byReason,
    coverageWarnings: result.warnings.filter((w) => /^(COVERAGE_|NO_TASK|PARSE|UNPARSED|AMBIGUOUS|BUDGET|READ_SKIPPED|WARNINGS)/.test(w)),
    unsupportedClaims,
    expectationFailures,
    estimatedTokens: result.budget.estimatedTokens,
    serializedBytes: result.budget.serializedBytes,
  };
}

function checkExpectations(label: EvalLabel, result: TaskContextResultV1): string[] {
  const failures: string[] = [];
  const exp = label.expect;
  if (exp.noMatch !== undefined) {
    if (result.noMatch !== exp.noMatch) {
      failures.push(`noMatch expected ${String(exp.noMatch)} but was ${String(result.noMatch)}`);
    }
    if (exp.noMatch) {
      // No fabricated relevance: only labeled fallbacks, at the fixed fallback weight.
      for (const c of result.selected) {
        const codes = c.reasons.map((r) => r.code);
        if (codes.length !== 1 || codes[0] !== "FALLBACK" || c.score !== WEIGHTS.FALLBACK) {
          failures.push(`no-match example selected ${c.path}#${c.symbol ?? ""} with reasons ${codes.join(",")} score ${c.score}`);
        }
      }
    }
  }
  if (exp.rankedFirst !== undefined) {
    const first = result.selected[0];
    if (first === undefined || !refMatches(exp.rankedFirst, first.path, first.symbol)) {
      failures.push(`expected ${showRef(exp.rankedFirst)} first but first was ${first === undefined ? "nothing" : showRef({ path: first.path, ...(first.symbol !== undefined ? { symbol: first.symbol } : {}) })}`);
    }
  }
  for (const pair of exp.rankedAbove ?? []) {
    const higher = result.selected.findIndex((c) => refMatches(pair.higher, c.path, c.symbol));
    const lower = result.selected.findIndex((c) => refMatches(pair.lower, c.path, c.symbol));
    if (higher === -1) {
      failures.push(`${showRef(pair.higher)} not selected (needed above ${showRef(pair.lower)})`);
    } else if (lower !== -1 && lower < higher) {
      failures.push(`${showRef(pair.lower)} ranked above ${showRef(pair.higher)}`);
    }
  }
  for (const p of exp.unparsedFiles ?? []) {
    if (!result.coverage.unparsedFiles.some((entry) => entry.path === p)) {
      failures.push(`coverage.unparsedFiles missing ${p}`);
    }
  }
  for (const expected of exp.unresolvedImports ?? []) {
    if (
      !result.coverage.unresolvedImports.some(
        (entry) => entry.path === expected.path && (expected.specifier === undefined || entry.specifier === expected.specifier),
      )
    ) {
      failures.push(`coverage.unresolvedImports missing ${expected.path} ${expected.specifier ?? ""}`.trim());
    }
  }
  for (const expected of exp.findingKinds ?? []) {
    if (!result.findings.some((f) => refMatches(expected, f.path, f.symbol) && f.kind === expected.kind)) {
      failures.push(`finding ${expected.kind} missing on ${showRef(expected)}`);
    }
  }
  for (const test of exp.relatedTests ?? []) {
    const ok = result.selected.some((c) => c.path === test && c.reasons.some((r) => r.code === "RELATED_TEST"));
    if (!ok) {
      failures.push(`${test} not selected as RELATED_TEST`);
    }
  }
  for (const importer of exp.directImporters ?? []) {
    const ok = result.selected.some((c) => c.path === importer && c.reasons.some((r) => r.code === "DIRECT_IMPORTER"));
    if (!ok) {
      failures.push(`${importer} not selected as DIRECT_IMPORTER`);
    }
  }
  if (exp.budgetOmissionsAtLeast !== undefined) {
    const budgetOmitted = Object.entries(result.omissions.byReason)
      .filter(([reason]) => reason.startsWith("BUDGET_"))
      .reduce((sum, [, count]) => sum + count, 0);
    if (budgetOmitted < exp.budgetOmissionsAtLeast) {
      failures.push(`expected at least ${exp.budgetOmissionsAtLeast} budget omissions but saw ${budgetOmitted}`);
    }
    const total = Object.values(result.omissions.byReason).reduce((sum, count) => sum + count, 0);
    if (total !== result.omissions.totalOmitted) {
      failures.push(`omissions.totalOmitted ${result.omissions.totalOmitted} != sum(byReason) ${total}`);
    }
  }
  for (const mention of exp.unknownsMention ?? []) {
    const texts = [
      ...result.findings.filter((f) => refMatches(mention, f.path, f.symbol)).flatMap((f) => f.unknowns),
      ...result.selected.filter((c) => refMatches(mention, c.path, c.symbol)).flatMap((c) => c.unknowns),
    ];
    if (!texts.some((text) => text.toLowerCase().includes(mention.text.toLowerCase()))) {
      failures.push(`unknowns for ${showRef(mention)} do not mention "${mention.text}"`);
    }
  }
  return failures;
}
