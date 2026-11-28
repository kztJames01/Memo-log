// Deterministic budgeting scenarios shared by the golden-output test and the golden generator.
// The stored expectations were produced by the pre-O(N) implementation, so a passing test
// proves the incremental sizing is byte-identical on these inputs.
import { createHash } from "node:crypto";
import { createBaseline } from "../../src/engine/baseline.js";
import { buildTaskContext } from "../../src/engine/context/index.js";
import type { TaskContextResultV1 } from "../../src/types/context.js";
import {
  applyAfter,
  createFixtureWorkspace,
  makeTempDir,
  writeProjectFiles,
  type FixtureName,
} from "./reviewFixtures.js";

export interface BudgetScenario {
  id: string;
  run(dirs: string[]): Promise<TaskContextResultV1>;
}

export interface GoldenExpectation {
  /** sha256 of the canonical result (meta and baseline manifest digest normalized). */
  sha256: string;
  serializedBytes: number;
  estimatedTokens: number;
  findings: number;
  selected: number;
  totalOmitted: number;
  byReason: Record<string, number>;
  warnings: number;
}

const ZERO_DIGEST = "0".repeat(64);

export function canonicalForGolden(result: TaskContextResultV1): string {
  return JSON.stringify({
    ...result,
    snapshotIdentity: {
      ...result.snapshotIdentity,
      baselineManifestDigest: result.snapshotIdentity.baselineManifestDigest === null ? null : ZERO_DIGEST,
    },
    meta: { generatedAt: "1970-01-01T00:00:00.000Z", elapsedMs: 0 },
  });
}

export function toGolden(result: TaskContextResultV1): GoldenExpectation {
  return {
    sha256: createHash("sha256").update(canonicalForGolden(result), "utf8").digest("hex"),
    serializedBytes: result.budget.serializedBytes,
    estimatedTokens: result.budget.estimatedTokens,
    findings: result.findings.length,
    selected: result.selected.length,
    totalOmitted: result.omissions.totalOmitted,
    byReason: result.omissions.byReason,
    warnings: result.warnings.length,
  };
}

export async function manyFunctionsProject(dirs: string[], count: number): Promise<string> {
  const files: Record<string, string> = { "src/broken.ts": "export function broken({\n" };
  const functions: string[] = [];
  for (let i = 0; i < count; i += 1) {
    functions.push(
      `export function sessionHelper${i}(input: string): string {\n  const a = input + "${i}";\n  const b = a.toUpperCase();\n  return b + a;\n}\n`,
    );
  }
  files["src/many.ts"] = functions.join("\n");
  const dir = await makeTempDir("memolog-budget-");
  dirs.push(dir);
  await writeProjectFiles(dir, files);
  return dir;
}

/** A review with `count` changed symbols, each with a large body, so budgets bind. */
export async function hugeReviewProject(dirs: string[], count: number): Promise<string> {
  const filler = "x".repeat(60);
  const body = (variant: string): string =>
    Array.from({ length: 30 }, (_, line) => `  const v${line} = "${variant}${filler}";`).join("\n");
  const source = (variant: string): string =>
    Array.from(
      { length: count },
      (_, i) => `export function sessionHelper${i}(input: string): string {\n${body(variant)}\n  return input;\n}\n`,
    ).join("\n");
  const dir = await makeTempDir("memolog-huge-");
  dirs.push(dir);
  await writeProjectFiles(dir, { "src/huge.ts": source("before") });
  await createBaseline({ targetDir: dir, name: "base" });
  await writeProjectFiles(dir, { "src/huge.ts": source("after") });
  return dir;
}

async function fixtureReview(
  dirs: string[],
  fixture: FixtureName,
  task: string,
  budgetTokens: number | "max" | undefined,
): Promise<TaskContextResultV1> {
  const created = await createFixtureWorkspace(fixture, "base");
  dirs.push(created.dir);
  await applyAfter(created.dir, fixture);
  return buildTaskContext({
    targetDir: created.dir,
    task,
    baselineName: "base",
    ...(budgetTokens !== undefined ? { budgetTokens } : {}),
  });
}

export const BUDGET_SCENARIOS: readonly BudgetScenario[] = [
  {
    id: "ts-auth-review-default",
    run: (dirs) => fixtureReview(dirs, "ts-auth", "Review changes to login token refresh and session validation", undefined),
  },
  {
    id: "ts-auth-review-tight",
    run: (dirs) => fixtureReview(dirs, "ts-auth", "Review changes to login token refresh and session validation", 1500),
  },
  {
    id: "ts-auth-review-tiny",
    run: (dirs) => fixtureReview(dirs, "ts-auth", "Review changes to login token refresh and session validation", 700),
  },
  {
    id: "py-auth-review-default",
    run: (dirs) => fixtureReview(dirs, "py-auth", "Review changes to login token refresh and session rotation", undefined),
  },
  {
    id: "py-auth-review-tight",
    run: (dirs) => fixtureReview(dirs, "py-auth", "Review changes to login token refresh and session rotation", 1800),
  },
  {
    id: "py-auth-review-no-match",
    run: (dirs) => fixtureReview(dirs, "py-auth", "Optimize Kubernetes helm chart autoscaling rules", undefined),
  },
  {
    id: "many-functions-prepare-1500",
    run: async (dirs) =>
      buildTaskContext({
        targetDir: await manyFunctionsProject(dirs, 40),
        task: "session helper",
        budgetTokens: 1500,
      }),
  },
  {
    id: "many-functions-prepare-3000",
    run: async (dirs) =>
      buildTaskContext({
        targetDir: await manyFunctionsProject(dirs, 40),
        task: "session helper",
        budgetTokens: 3000,
      }),
  },
  {
    id: "many-functions-prepare-max",
    run: async (dirs) =>
      buildTaskContext({
        targetDir: await manyFunctionsProject(dirs, 40),
        task: "session helper",
        budgetTokens: "max",
      }),
  },
  {
    id: "many-functions-prepare-too-small",
    run: async (dirs) =>
      buildTaskContext({
        targetDir: await manyFunctionsProject(dirs, 5),
        task: "session helper",
        budgetTokens: 50,
      }),
  },
  {
    id: "huge-review-120-max",
    run: async (dirs) =>
      buildTaskContext({
        targetDir: await hugeReviewProject(dirs, 120),
        task: "session helper",
        baselineName: "base",
        budgetTokens: "max",
      }),
  },
  {
    id: "huge-review-120-20000",
    run: async (dirs) =>
      buildTaskContext({
        targetDir: await hugeReviewProject(dirs, 120),
        task: "session helper",
        baselineName: "base",
        budgetTokens: 20_000,
      }),
  },
];
