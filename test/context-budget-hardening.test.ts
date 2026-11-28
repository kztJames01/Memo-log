import { afterEach, describe, expect, it, vi } from "vitest";
import fsp from "node:fs/promises";
import path from "node:path";
import { createBaseline } from "../src/engine/baseline.js";
import {
  buildTaskContext,
  MAX_COVERAGE_ENTRIES,
  measureCanonical,
  reviewChanges,
  setBudgetAuditHook,
  type BudgetAudit,
} from "../src/engine/context/index.js";
import { CliError, ExitCode } from "../src/engine/errors.js";
import { DEFAULT_CONTEXT_HARD_BYTE_LIMIT, TaskContextResultV1Schema } from "../src/types/context.js";
import {
  BUDGET_SCENARIOS,
  hugeReviewProject,
  manyFunctionsProject,
  toGolden,
  type GoldenExpectation,
} from "./helpers/budgetScenarios.js";
import { makeTempDir, writeProjectFiles } from "./helpers/reviewFixtures.js";

const GOLDEN_PATH = path.resolve("test/fixtures/budget-golden/expectations.json");

function isFullResult(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "snapshotIdentity" in value &&
    "budget" in value &&
    "findings" in value &&
    "selected" in value
  );
}

describe("context budgeting hardening (Day 4)", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  async function scratch(files: Record<string, string>): Promise<string> {
    const dir = await makeTempDir("memolog-hard-");
    dirs.push(dir);
    await writeProjectFiles(dir, files);
    return dir;
  }

  describe("incremental sizing keeps outputs byte-identical", () => {
    it("matches goldens recorded from the previous O(N^2) implementation", async () => {
      const goldens = JSON.parse(await fsp.readFile(GOLDEN_PATH, "utf8")) as Record<string, GoldenExpectation>;
      expect(Object.keys(goldens).sort()).toEqual(BUDGET_SCENARIOS.map((scenario) => scenario.id).sort());
      for (const scenario of BUDGET_SCENARIOS) {
        const result = await scenario.run(dirs);
        expect(TaskContextResultV1Schema.safeParse(result).success, scenario.id).toBe(true);
        expect(toGolden(result), scenario.id).toEqual(goldens[scenario.id]);
      }
    }, 60_000);
  });

  describe("scaling", () => {
    it("serializes the whole result a bounded number of times with 120 changed symbols", async () => {
      const dir = await hugeReviewProject(dirs, 120);
      const stringifySpy = vi.spyOn(JSON, "stringify");
      let result;
      let fullSerializations = 0;
      try {
        result = await buildTaskContext({
          targetDir: dir,
          task: "session helper",
          baselineName: "base",
          budgetTokens: "max",
        });
        fullSerializations = stringifySpy.mock.calls.filter(([value]) => isFullResult(value)).length;
      } finally {
        stringifySpy.mockRestore();
      }

      expect(result.findings.length).toBeGreaterThan(20);
      expect(result.findings.length + result.omissions.byReason.BUDGET_FINDINGS!).toBe(120);
      // skeleton sizing + fixed-point passes + final verification; independent of N.
      expect(fullSerializations).toBeGreaterThanOrEqual(2);
      expect(fullSerializations).toBeLessThanOrEqual(12);
    }, 60_000);

    it("keeps the number of full serializations flat when the symbol count grows", async () => {
      const counts: number[] = [];
      for (const count of [30, 120]) {
        const dir = await hugeReviewProject(dirs, count);
        const stringifySpy = vi.spyOn(JSON, "stringify");
        try {
          await buildTaskContext({ targetDir: dir, task: "session helper", baselineName: "base", budgetTokens: "max" });
          counts.push(stringifySpy.mock.calls.filter(([value]) => isFullResult(value)).length);
        } finally {
          stringifySpy.mockRestore();
        }
      }
      expect(Math.abs(counts[1]! - counts[0]!)).toBeLessThanOrEqual(3);
    }, 60_000);
  });

  describe("requested budget is honored exactly", () => {
    // Regression: the omission counters added after the fit loop used to push the final
    // serialization a few tokens over the requested budget at these exact values.
    it.each([1076, 10_291, 12_619, 26_490, 34_153, 36_481])(
      "never reports more estimated tokens than the requested %i",
      async (budgetTokens) => {
        const dir = await hugeReviewProject(dirs, 40);
        const result = await buildTaskContext({
          targetDir: dir,
          task: "session helper",
          baselineName: "base",
          budgetTokens,
        });
        expect(result.budget.estimatedTokens).toBeLessThanOrEqual(budgetTokens);
        expect(result.budget.serializedBytes).toBeLessThanOrEqual(DEFAULT_CONTEXT_HARD_BYTE_LIMIT);
        expect(result.omissions.totalOmitted).toBe(
          Object.values(result.omissions.byReason).reduce((sum, value) => sum + value, 0),
        );
        const canonical = JSON.stringify({ ...result, meta: { ...result.meta, elapsedMs: 0 } });
        expect(result.budget.serializedBytes).toBe(Buffer.byteLength(canonical, "utf8"));

        // Trimming is a pure tail cut of the unconstrained ranking, and the counters add up.
        const max = await buildTaskContext({
          targetDir: dir,
          task: "session helper",
          baselineName: "base",
          budgetTokens: "max",
        });
        const sumByReason = (r: typeof result): number =>
          Object.values(r.omissions.byReason).reduce((sum, value) => sum + value, 0);
        expect(result.omissions.totalOmitted).toBe(sumByReason(result));
        expect(result.selected.length + (result.omissions.byReason.BUDGET_CANDIDATES ?? 0)).toBe(
          max.selected.length + (max.omissions.byReason.BUDGET_CANDIDATES ?? 0),
        );
        expect(result.findings.length + (result.omissions.byReason.BUDGET_FINDINGS ?? 0)).toBe(
          max.findings.length + (max.omissions.byReason.BUDGET_FINDINGS ?? 0),
        );
        expect(result.findings).toEqual(max.findings.slice(0, result.findings.length));
        expect(result.selected.map((c) => c.id)).toEqual(max.selected.slice(0, result.selected.length).map((c) => c.id));
      },
      60_000,
    );
  });

  describe("incremental size accounting equals the exact measurement", () => {
    async function audited(run: () => Promise<unknown>): Promise<BudgetAudit[]> {
      const audits: BudgetAudit[] = [];
      setBudgetAuditHook((audit) => audits.push(audit));
      try {
        await run();
      } finally {
        setBudgetAuditHook(undefined);
      }
      return audits;
    }

    function expectExact(audit: BudgetAudit): void {
      const exact = measureCanonical(audit.sized);
      expect(audit.trackedChars).toBe(exact.chars);
      expect(audit.trackedBytes).toBe(exact.bytes);
    }

    it("matches for several findings and candidates (comma and bracket accounting)", async () => {
      const dir = await hugeReviewProject(dirs, 40);
      const audits = await audited(() =>
        buildTaskContext({ targetDir: dir, task: "session helper", baselineName: "base", budgetTokens: 12_000 }),
      );
      expect(audits).toHaveLength(1);
      expect(audits[0]!.sized.findings.length).toBeGreaterThanOrEqual(3);
      expect(audits[0]!.sized.selected.length).toBeGreaterThanOrEqual(3);
      expectExact(audits[0]!);
    });

    it("matches when only candidates are kept (prepare mode, one array)", async () => {
      const dir = await manyFunctionsProject(dirs, 25);
      const audits = await audited(() => buildTaskContext({ targetDir: dir, task: "session helper", budgetTokens: 2500 }));
      expect(audits).toHaveLength(1);
      expect(audits[0]!.sized.findings).toHaveLength(0);
      expect(audits[0]!.sized.selected.length).toBeGreaterThanOrEqual(3);
      expectExact(audits[0]!);
    });

    it("matches for a single kept item (no comma at all)", async () => {
      const dir = await manyFunctionsProject(dirs, 25);
      const full = await audited(() => buildTaskContext({ targetDir: dir, task: "session helper", budgetTokens: 1_000_000 }));
      const base = measureCanonical({ ...full[0]!.sized, findings: [], selected: [] });
      let single: BudgetAudit | undefined;
      for (let extra = 100; extra <= 6000 && single === undefined; extra += 50) {
        const budgetTokens = Math.ceil(((base.chars + extra) / 4) * 1.15);
        const [audit] = await audited(() => buildTaskContext({ targetDir: dir, task: "session helper", budgetTokens }));
        if (audit !== undefined && audit.sized.selected.length === 1) {
          single = audit;
        }
      }
      expect(single, "a budget that keeps exactly one candidate").toBeDefined();
      expectExact(single!);
    });

    it("matches with non-ASCII source where characters and bytes differ", async () => {
      const filler = "x".repeat(40);
      const body = (variant: string): string =>
        Array.from({ length: 12 }, (_, line) => `  const v${line} = "${variant} 日本語 😀 é ${filler}";`).join("\n");
      const source = (variant: string): string =>
        Array.from(
          { length: 20 },
          (_, i) => `export function sessionHélper${i}(input: string): string {\n${body(variant)}\n  return input;\n}\n`,
        ).join("\n");
      const dir = await makeTempDir("memolog-nonascii-");
      dirs.push(dir);
      await writeProjectFiles(dir, { "src/unicode.ts": source("before") });
      await createBaseline({ targetDir: dir, name: "base" });
      await writeProjectFiles(dir, { "src/unicode.ts": source("after") });

      const audits = await audited(() =>
        buildTaskContext({ targetDir: dir, task: "session helper", baselineName: "base", budgetTokens: 9000 }),
      );
      expect(audits).toHaveLength(1);
      const audit = audits[0]!;
      expect(audit.sized.findings.length).toBeGreaterThanOrEqual(3);
      expect(audit.sized.selected.length).toBeGreaterThanOrEqual(3);
      const exact = measureCanonical(audit.sized);
      expect(exact.bytes).toBeGreaterThan(exact.chars); // multi-byte text really is in the output
      expectExact(audit);
    }, 30_000);
  });

  describe("coverage caps", () => {
    const manyExcludes = (count: number, width: number): string[] =>
      Array.from({ length: count }, (_, i) => `pattern-${String(i).padStart(3, "0")}-${"e".repeat(width)}`);

    it("caps exclusionsApplied like the other coverage lists and warns", async () => {
      const dir = await scratch({
        "src/a.ts": "export function sessionOne(): number {\n  return 1;\n}\n",
        ".memolog.json": JSON.stringify({ exclude: manyExcludes(80, 8) }),
      });
      const result = await buildTaskContext({ targetDir: dir, task: "session one" });
      expect(MAX_COVERAGE_ENTRIES).toBe(50);
      expect(result.coverage.exclusionsApplied).toHaveLength(50);
      expect(result.coverage.exclusionsApplied).toEqual([...result.coverage.exclusionsApplied].sort());
      const warning = result.warnings.find((w) => w.startsWith("COVERAGE_TRUNCATED: exclusionsApplied"));
      expect(warning).toMatch(/listed 50 of \d+ entries\./);
    });

    it("does not warn when the exclusion list is within the cap", async () => {
      const dir = await scratch({ "src/a.ts": "export function sessionOne(): number {\n  return 1;\n}\n" });
      const result = await buildTaskContext({ targetDir: dir, task: "session one" });
      expect(result.coverage.exclusionsApplied.length).toBeLessThanOrEqual(50);
      expect(result.warnings.some((w) => w.includes("exclusionsApplied"))).toBe(false);
    });
  });

  describe("BUDGET_TOO_SMALL", () => {
    const hugeConfig = { exclude: Array.from({ length: 60 }, (_, i) => `pattern-${String(i).padStart(3, "0")}-${"e".repeat(12000)}`) };

    it("throws a typed ConfigError when mandatory metadata cannot fit the hard byte limit", async () => {
      const dir = await scratch({
        "src/a.ts": "export function sessionOne(): number {\n  return 1;\n}\n",
        ".memolog.json": JSON.stringify(hugeConfig),
      });
      const failure = await buildTaskContext({ targetDir: dir, task: "session one", budgetTokens: "max" }).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(CliError);
      expect((failure as CliError).exitCode).toBe(ExitCode.ConfigError);
      expect((failure as CliError).message.startsWith("BUDGET_TOO_SMALL")).toBe(true);
      expect((failure as CliError).message).toContain(String(DEFAULT_CONTEXT_HARD_BYTE_LIMIT));
    });

    it("throws the same typed error in review mode", async () => {
      const dir = await scratch({
        "src/a.ts": "export function sessionOne(): number {\n  return 1;\n}\n",
        ".memolog.json": JSON.stringify(hugeConfig),
      });
      await createBaseline({ targetDir: dir, name: "base" });
      await expect(reviewChanges({ targetDir: dir, baselineName: "base" })).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
        message: expect.stringMatching(/^BUDGET_TOO_SMALL/),
      });
    });

    it("keeps the warning-only behavior for a small requested budget", async () => {
      const dir = await manyFunctionsProject(dirs, 5);
      const result = await buildTaskContext({ targetDir: dir, task: "session helper", budgetTokens: 50 });
      expect(result.selected).toEqual([]);
      expect(result.omissions.byReason).toEqual({ BUDGET_CANDIDATES: 5 });
      expect(result.warnings.some((w) => w.startsWith("BUDGET_TOO_SMALL"))).toBe(true);
    });

    it("throws instead of warning when strictBudget is set and metadata exceeds the requested budget", async () => {
      const dir = await manyFunctionsProject(dirs, 5);
      const failure = await buildTaskContext({
        targetDir: dir,
        task: "session helper",
        budgetTokens: 50,
        strictBudget: true,
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(CliError);
      expect((failure as CliError).exitCode).toBe(ExitCode.ConfigError);
      expect((failure as CliError).message.startsWith("BUDGET_TOO_SMALL")).toBe(true);
    });

    it("does not throw with strictBudget when the metadata fits", async () => {
      const dir = await manyFunctionsProject(dirs, 5);
      const result = await buildTaskContext({
        targetDir: dir,
        task: "session helper",
        budgetTokens: 10_000,
        strictBudget: true,
      });
      expect(result.selected.length).toBe(5);
      expect(result.warnings.some((w) => w.startsWith("BUDGET_TOO_SMALL"))).toBe(false);
    });

    it("forwards strictBudget through reviewChanges", async () => {
      const dir = await hugeReviewProject(dirs, 3);
      await expect(
        reviewChanges({ targetDir: dir, baselineName: "base", budgetTokens: 50, strictBudget: true }),
      ).rejects.toMatchObject({ exitCode: ExitCode.ConfigError, message: expect.stringMatching(/^BUDGET_TOO_SMALL/) });
    });
  });
});
