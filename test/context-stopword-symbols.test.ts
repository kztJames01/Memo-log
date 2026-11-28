// Regression: a symbol whose name is made only of stop words / single characters (a, x, all, on,
// do_it, v2, Python f ...) used to score through the exact-name bonus but produce no selection
// reason, so the result violated its own schema (reasons.length >= 1) and the call failed
// (CLI exit 4, MCP INTERNAL). A symbol that cannot explain itself must never become a candidate.
import { describe, expect, it } from "vitest";
import { createBaseline } from "../src/engine/baseline.js";
import { buildTaskContext, reviewChanges } from "../src/engine/context/index.js";
import { createMcpRuntime, createMemoLogTools } from "../src/mcp/tools.js";
import { TaskContextResultV1Schema, type TaskContextResultV1 } from "../src/types/context.js";
import { makeEmptyDir } from "./helpers/mcpFixtures.js";
import { writeProjectFiles } from "./helpers/reviewFixtures.js";

const TS_BEFORE = `export class Emitter {
  on(): number {
    return 1;
  }
}
export function all(): number {
  return 1;
}
export function a(): number {
  return 1;
}
export function x(): number {
  return 1;
}
export function _(): number {
  return 1;
}
export function __(): number {
  return 1;
}
export function the(): number {
  return 1;
}
export function do_it(): number {
  return 1;
}
export function v2(): number {
  return 1;
}
export function K(): number {
  return 1;
}
export function $$a(): number {
  return 1;
}
export function retryLogin(): number {
  return 1;
}
`;
const PY_BEFORE = `def f():
    return 1


def fix_logins():
    return 1
`;

const TS_AFTER = TS_BEFORE.replace(/return 1;/g, "return 2;");
const PY_AFTER = PY_BEFORE.replace(/return 1/g, "return 2");

const TASKS = [
  "add retry on login failure",
  "a",
  "fix all the failing logins",
  "f",
  "x",
  "_",
  "the",
  "do it",
  "v2",
  "K",
  "on",
  "all",
];

async function workspace(): Promise<string> {
  const dir = await makeEmptyDir("memolog-stopword-");
  await writeProjectFiles(dir, { "src/emitter.ts": TS_BEFORE, "src/util.py": PY_BEFORE });
  return dir;
}

/** Baseline from the before-files, then the agent "edits" every function (all symbols changed). */
async function changedWorkspace(): Promise<string> {
  const dir = await workspace();
  await createBaseline({ targetDir: dir, name: "base" });
  await writeProjectFiles(dir, { "src/emitter.ts": TS_AFTER, "src/util.py": PY_AFTER });
  return dir;
}

/** Baseline taken from the current files: every symbol exists and none changed. */
async function unchangedWorkspace(): Promise<string> {
  const dir = await workspace();
  await createBaseline({ targetDir: dir, name: "base" });
  return dir;
}

function assertSound(result: TaskContextResultV1, label: string): void {
  expect(TaskContextResultV1Schema.safeParse(result).success, label).toBe(true);
  for (const candidate of result.selected) {
    expect(candidate.reasons.length, `${label} ${candidate.id}`).toBeGreaterThanOrEqual(1);
  }
}

describe("symbols made only of stop words or single characters", () => {
  for (const task of TASKS) {
    it(`prepare mode resolves and is schema-valid for ${JSON.stringify(task)}`, async () => {
      const dir = await workspace();
      const result = await buildTaskContext({ targetDir: dir, task });
      expect(result.mode).toBe("prepare");
      assertSound(result, task);
    });

    it(`review mode (nothing changed) resolves and is schema-valid for ${JSON.stringify(task)}`, async () => {
      const dir = await unchangedWorkspace();
      assertSound(await buildTaskContext({ targetDir: dir, task, baselineName: "base" }), task);
      assertSound(await reviewChanges({ targetDir: dir, task }), task);
    });

    it(`review mode (everything changed) resolves and is schema-valid for ${JSON.stringify(task)}`, async () => {
      const dir = await changedWorkspace();
      const result = await reviewChanges({ targetDir: dir, task, baselineName: "base" });
      assertSound(result, task);
    });
  }

  it("never selects a symbol only because its stop-word name appears in the task", async () => {
    const dir = await workspace();
    const result = await buildTaskContext({ targetDir: dir, task: "fix all the failing logins" });
    const symbols = result.selected.flatMap((candidate) => (candidate.symbol === undefined ? [] : [candidate.symbol]));
    expect(symbols).not.toContain("all");
    expect(symbols).toContain("fix_logins");
    const single = await buildTaskContext({ targetDir: dir, task: "a" });
    expect(single.noMatch).toBe(true);
    expect(single.selected).toEqual([]);
    const emitter = await buildTaskContext({ targetDir: dir, task: "add retry on login failure" });
    const emitterSymbols = emitter.selected.flatMap((candidate) => (candidate.symbol === undefined ? [] : [candidate.symbol]));
    expect(emitterSymbols).toEqual(["retryLogin", "fix_logins"]);
    expect(emitterSymbols).not.toContain("Emitter.on");
  });

  it("changed stop-word symbols stay visible as changed findings and with a CHANGED_SYMBOL reason when matched by changes", async () => {
    const dir = await changedWorkspace();
    const result = await reviewChanges({ targetDir: dir, task: "add retry on login failure", baselineName: "base" });
    assertSound(result, "changed");
    expect(result.findings.map((finding) => finding.symbol)).toContain("a");
    const byId = new Map(result.selected.map((candidate) => [candidate.symbol, candidate]));
    expect(byId.get("retryLogin")?.reasons.map((reason) => reason.code)).toContain("EXACT_CHANGED_SYMBOL_MATCH");
  });

  it("exact explicit names still win when the name carries real words", async () => {
    const dir = await workspace();
    const result = await buildTaskContext({ targetDir: dir, task: "look at retryLogin" });
    const top = result.selected[0];
    expect(top?.symbol).toBe("retryLogin");
    expect(top?.reasons.map((reason) => reason.code)).toContain("EXACT_SYMBOL_MATCH");
  });

  it("through the MCP tools: both tools resolve instead of INTERNAL", async () => {
    const dir = await changedWorkspace();
    const runtime = await createMcpRuntime({ roots: [dir], log: () => undefined });
    const tools = createMemoLogTools(runtime);
    const call = (name: string, args: Record<string, unknown>) => tools.find((tool) => tool.name === name)!.handler(args);
    for (const task of ["add retry on login failure", "a", "fix all the failing logins", "f"]) {
      for (const [name, args] of [
        ["build_task_context", { task }],
        ["build_task_context", { task, baseline_id: "base" }],
        ["review_changes", { task, baseline_id: "base" }],
      ] as const) {
        const result = await call(name, args);
        expect(result.isError, `${name} ${task}`).not.toBe(true);
        assertSound(result.structuredContent as unknown as TaskContextResultV1, `${name} ${task}`);
      }
    }
  });
});
