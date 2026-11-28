import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { TaskContextResultV1Schema, type TaskContextResultV1 } from "../src/types/context.js";
import {
  EVAL_ROOT,
  FIXTURES_DIR,
  prepareWorkspace,
  runExample,
  scoreExample,
  type EvalLabel,
  type EvalSet,
} from "./helpers/evalHarness.js";

const evalSet = JSON.parse(fs.readFileSync(path.join(EVAL_ROOT, "labels.json"), "utf8")) as EvalSet;
const examples = evalSet.examples;

const REQUIRED_CATEGORIES = [
  "exact_symbol",
  "path_request",
  "synonym_no_claim",
  "no_match",
  "similar_symbol_names",
  "cross_file_test",
  "unresolved_alias_import",
  "budget_omission",
  "comment_only_change",
  "parse_error",
];

function withoutMeta(result: TaskContextResultV1): Omit<TaskContextResultV1, "meta"> {
  const { meta: _meta, ...rest } = result;
  return rest;
}

describe("evaluation set shape", () => {
  it("has 20 uniquely identified hand-labelled examples, 10 per language", () => {
    expect(evalSet.schemaVersion).toBe(1);
    expect(examples).toHaveLength(20);
    expect(new Set(examples.map((e) => e.id)).size).toBe(20);
    expect(examples.filter((e) => e.language === "ts")).toHaveLength(10);
    expect(examples.filter((e) => e.language === "py")).toHaveLength(10);
    for (const example of examples) {
      expect(example.id.startsWith(`${example.language}-`), example.id).toBe(true);
      expect(example.notes.length, example.id).toBeGreaterThan(20);
    }
  });

  it("covers every required scenario in each language, both modes, and a non-Git dirty/untracked case", () => {
    for (const language of ["ts", "py"] as const) {
      const categories = examples.filter((e) => e.language === language).map((e) => e.category);
      for (const required of REQUIRED_CATEGORIES) {
        expect(categories.some((c) => c === required || c.startsWith(`${required}_`)), `${language} ${required}`).toBe(true);
      }
    }
    expect(examples.filter((e) => e.category.startsWith("exact_symbol")).length).toBeGreaterThanOrEqual(2);
    expect(examples.some((e) => e.mode === "review")).toBe(true);
    expect(examples.some((e) => e.mode === "prepare")).toBe(true);
    const nonGit = examples.filter((e) => e.nonGit === true);
    expect(nonGit.map((e) => e.id)).toEqual(["py-01-untracked-exact-symbol"]);
  });

  it("points every label at real fixture files so a typo cannot pass vacuously", () => {
    for (const example of examples) {
      const projectDir = path.join(FIXTURES_DIR, example.project);
      const afterDir = path.join(projectDir, "after");
      expect(fs.existsSync(afterDir), `${example.id} after/`).toBe(true);
      if (example.setup === "baseline_then_after") {
        expect(fs.existsSync(path.join(projectDir, "before")), `${example.id} before/`).toBe(true);
      }
      const refs = [...example.required, ...example.expectedMiss, ...example.acceptable, ...example.forbiddenSelected];
      for (const ref of refs) {
        const known = [afterDir, path.join(projectDir, "before")].some((root) => fs.existsSync(path.join(root, ref.path)));
        expect(known, `${example.id}: ${ref.path}`).toBe(true);
      }
      for (const miss of example.expectedMiss) {
        expect(miss.reason.length, `${example.id} ${miss.path}`).toBeGreaterThan(20);
      }
    }
  });
});

describe("evaluation set: retrieval contract", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  async function evaluate(label: EvalLabel) {
    const workspace = await prepareWorkspace(label);
    dirs.push(workspace.dir);
    const result = await runExample(label, workspace);
    return { workspace, result, score: scoreExample(label, result) };
  }

  it.each(examples.map((example) => [example.id, example] as const))(
    "%s: full recall of promised evidence, no unsupported claims",
    async (_id, label) => {
      const { workspace, result, score } = await evaluate(label);
      expect(TaskContextResultV1Schema.safeParse(result).success).toBe(true);
      expect(result.mode).toBe(label.mode);
      expect(result.task).toBe(label.task);
      if (label.nonGit === true) {
        expect(fs.existsSync(path.join(workspace.dir, ".git"))).toBe(false);
      }
      // Promised evidence: recall is exactly 1.0 (or the label promises none).
      expect(score.missedRequired, "missed promised evidence").toEqual([]);
      if (score.recall !== null) {
        expect(score.recall).toBe(1);
      }
      // Documented misses are real misses: a stale expected-miss must be removed from the label.
      expect(score.expectedMissesActuallyFound, "expected-miss entries that were found").toEqual([]);
      expect(score.expectedMissesConfirmed).toBe(label.expectedMiss.length);
      expect(score.unsupportedClaims, "unsupported claims").toEqual([]);
      expect(score.expectationFailures, "label expectations").toEqual([]);
      // The serialized size accounting is exact and bounded for every example.
      expect(score.serializedBytes).toBe(
        Buffer.byteLength(JSON.stringify({ ...result, meta: { ...result.meta, elapsedMs: 0 } }), "utf8"),
      );
    },
    30_000,
  );

  it("is deterministic for every example (identical payload apart from meta)", async () => {
    for (const label of examples) {
      const first = await evaluate(label);
      const second = await runExample(label, first.workspace);
      expect(withoutMeta(second), label.id).toEqual(withoutMeta(first.result));
    }
  }, 120_000);

  it("never fabricates relevance on a no-match query: only labeled fallbacks, never task reasons", async () => {
    const noMatch = examples.filter((e) => e.expect.noMatch === true);
    expect(noMatch.length).toBeGreaterThanOrEqual(6);
    for (const label of noMatch) {
      const { result } = await evaluate(label);
      expect(result.noMatch, label.id).toBe(true);
      for (const candidate of result.selected) {
        expect(candidate.reasons.map((r) => r.code), `${label.id} ${candidate.id}`).toEqual(["FALLBACK"]);
        expect(candidate.unknowns.join(" "), `${label.id} ${candidate.id}`).toMatch(/not task-relevant|relevance to the task is unknown/);
      }
      expect(result.warnings.some((w) => w.startsWith("NO_TASK_MATCH")), label.id).toBe(true);
    }
  }, 60_000);

  it("reaches mean promised-evidence recall of exactly 1.0 and zero unsupported claims overall", async () => {
    const recalls: number[] = [];
    let unsupported = 0;
    for (const label of examples) {
      const { score } = await evaluate(label);
      if (score.recall !== null) {
        recalls.push(score.recall);
      }
      unsupported += score.unsupportedClaims.length;
    }
    expect(recalls.length).toBeGreaterThanOrEqual(14);
    expect(recalls.reduce((a, b) => a + b, 0) / recalls.length).toBe(1);
    expect(unsupported).toBe(0);
  }, 120_000);
});

describe("evaluation scoring can fail (guards against a vacuous harness)", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  async function baseline(id: string) {
    const label = examples.find((e) => e.id === id)!;
    const workspace = await prepareWorkspace(label);
    dirs.push(workspace.dir);
    const result = await runExample(label, workspace);
    return { label, result };
  }

  it("reports a recall drop and the missed item when promised evidence disappears", async () => {
    const { label, result } = await baseline("ts-01-exact-symbol");
    const clean = scoreExample(label, result);
    expect(clean.recall).toBe(1);
    const tampered: TaskContextResultV1 = {
      ...result,
      selected: result.selected.filter((c) => c.symbol !== "refreshSession"),
      findings: result.findings.filter((f) => f.symbol !== "refreshSession"),
    };
    const score = scoreExample(label, tampered);
    expect(score.recall).toBe(0);
    expect(score.missedRequired).toEqual(["src/auth/session.ts#refreshSession", "src/auth/session.ts#refreshSession"]);
    expect(score.expectationFailures.length).toBeGreaterThan(0);
  });

  it("counts a claim on a forbidden target as unsupported", async () => {
    const { label, result } = await baseline("ts-03-synonym-not-claimed");
    expect(scoreExample(label, result).unsupportedClaims).toEqual([]);
    const forged: TaskContextResultV1 = {
      ...result,
      noMatch: false,
      selected: [
        {
          id: "symbol:src/auth/session.ts#refreshSession",
          path: "src/auth/session.ts",
          symbol: "refreshSession",
          kind: "function",
          score: 9,
          reasons: [{ code: "EXACT_SYMBOL_MATCH", detail: "Symbol name matches task term(s): renew." }],
          evidence: [
            {
              snapshot: "current",
              path: "src/auth/session.ts",
              range: { startLine: 1, endLine: 2 },
              contentSha256: "0".repeat(64),
              untrustedSource: true,
            },
          ],
          unknowns: [],
        },
      ],
    };
    const score = scoreExample(label, forged);
    expect(score.unsupportedClaims.some((c) => c.startsWith("selected forbidden"))).toBe(true);
    expect(score.unsupportedClaims.some((c) => c.includes("without a shared task word"))).toBe(true);
    expect(score.expectationFailures.some((f) => f.startsWith("noMatch expected true"))).toBe(true);
  });

  it("flags non-fallback relevance on a no-match example and behavioral claims on a comment-only change", async () => {
    const noMatch = await baseline("ts-04-no-match-query");
    const first = noMatch.result.selected[0]!;
    const fabricated: TaskContextResultV1 = {
      ...noMatch.result,
      selected: [{ ...first, score: 12, reasons: [{ code: "EXACT_SYMBOL_MATCH", detail: "Symbol name matches task term(s): stripe." }] }],
    };
    expect(scoreExample(noMatch.label, fabricated).expectationFailures.some((f) => f.startsWith("no-match example selected"))).toBe(true);

    const comment = await baseline("ts-09-comment-only-change");
    const finding = comment.result.findings[0]!;
    const forged: TaskContextResultV1 = {
      ...comment.result,
      findings: [{ ...finding, kind: "body_changed", summary: "Body changed." }],
    };
    expect(scoreExample(comment.label, forged).unsupportedClaims.some((c) => c.startsWith("forbidden finding body_changed"))).toBe(true);
  });

  it("fails a stale expected-miss: a documented miss that is actually found is reported", async () => {
    const { label, result } = await baseline("ts-08-budget-omission");
    const stale: EvalLabel = {
      ...label,
      expectedMiss: [
        { path: "src/auth/session.ts", symbol: "refreshSession", reason: "Deliberately wrong label used to prove staleness is detected." },
      ],
    };
    expect(scoreExample(stale, result).expectedMissesActuallyFound).toEqual(["src/auth/session.ts#refreshSession"]);
  });
});
