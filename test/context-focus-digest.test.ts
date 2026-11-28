import { afterEach, describe, expect, it } from "vitest";
import fsp from "node:fs/promises";
import path from "node:path";
import { buildTaskContext, reviewChanges } from "../src/engine/context/index.js";
import { MAX_FOCUS_ENTRIES, MAX_FOCUS_PATH_LENGTH, MAX_FOCUS_SYMBOL_LENGTH } from "../src/engine/context/focus.js";
import { WEIGHTS } from "../src/engine/context/ranker.js";
import { CliError, ExitCode } from "../src/engine/errors.js";
import { loadBaseline } from "../src/engine/baseline.js";
import { SelectionReasonCodeSchema, TaskContextResultV1Schema, type TaskContextResultV1 } from "../src/types/context.js";
import { runCliCaptured } from "./helpers/cliCapture.js";
import {
  applyAfter,
  copyTree,
  createFixtureWorkspace,
  fixtureDir,
  makeTempDir,
  writeProjectFiles,
} from "./helpers/reviewFixtures.js";

function withoutMeta(result: TaskContextResultV1): Omit<TaskContextResultV1, "meta"> {
  const { meta: _meta, ...rest } = result;
  return rest;
}

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

async function scratch(files: Record<string, string>): Promise<string> {
  const dir = await makeTempDir("memolog-focus-");
  dirs.push(dir);
  await writeProjectFiles(dir, files);
  return dir;
}

async function reviewProject(): Promise<{ dir: string; digest: string }> {
  const created = await createFixtureWorkspace("ts-auth", "base");
  dirs.push(created.dir);
  await applyAfter(created.dir, "ts-auth");
  return { dir: created.dir, digest: created.baseline.manifest.manifestDigest };
}

describe("expectDigest pinning", () => {
  const TASK = "Review changes to login token refresh";

  it("accepts the matching digest and returns the same result as an unpinned review", async () => {
    const { dir, digest } = await reviewProject();
    const unpinned = await buildTaskContext({ targetDir: dir, task: TASK, baselineName: "base" });
    const pinned = await buildTaskContext({ targetDir: dir, task: TASK, baselineName: "base", expectDigest: digest });
    expect(withoutMeta(pinned)).toEqual(withoutMeta(unpinned));
    expect(pinned.snapshotIdentity.baselineManifestDigest).toBe(digest);
  });

  it("accepts an uppercase digest", async () => {
    const { dir, digest } = await reviewProject();
    const result = await buildTaskContext({
      targetDir: dir,
      task: TASK,
      baselineName: "base",
      expectDigest: digest.toUpperCase(),
    });
    expect(result.snapshotIdentity.baselineManifestDigest).toBe(digest);
  });

  it("rejects a mismatching digest with a typed ConfigError", async () => {
    const { dir } = await reviewProject();
    const failure = await buildTaskContext({
      targetDir: dir,
      task: TASK,
      baselineName: "base",
      expectDigest: "f".repeat(64),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).exitCode).toBe(ExitCode.ConfigError);
    expect((failure as CliError).message.startsWith("BASELINE_DIGEST_MISMATCH")).toBe(true);
    expect((failure as CliError).message).toContain("f".repeat(64));
  });

  it("checks the digest before any baseline blob is read", async () => {
    const { dir } = await reviewProject();
    const loaded = await loadBaseline(dir, "base", { verifyBlobs: false });
    const blobsDir = path.join(loaded.baselineDir, "blobs");
    for (const blob of await fsp.readdir(blobsDir)) {
      await fsp.rm(path.join(blobsDir, blob));
    }
    await expect(
      buildTaskContext({ targetDir: dir, task: TASK, baselineName: "base", expectDigest: "e".repeat(64) }),
    ).rejects.toMatchObject({
      exitCode: ExitCode.ConfigError,
      message: expect.stringMatching(/^BASELINE_DIGEST_MISMATCH/),
    });
  });

  it("verifies every blob when the digest matches, before the analysis starts", async () => {
    const { dir, digest } = await reviewProject();
    const loaded = await loadBaseline(dir, "base", { verifyBlobs: false });
    const blobsDir = path.join(loaded.baselineDir, "blobs");
    const victim = (await fsp.readdir(blobsDir)).sort().at(-1)!;
    await fsp.writeFile(path.join(blobsDir, victim), "tampered content", "utf8");
    // The unpinned path only notices when it reads that blob; the pinned path fails up front.
    await expect(
      buildTaskContext({ targetDir: dir, task: TASK, baselineName: "base", expectDigest: digest }),
    ).rejects.toMatchObject({
      exitCode: ExitCode.SecurityError,
      message: expect.stringMatching(/blob hash mismatch/),
    });
  });

  it("rejects malformed digests and use without a baseline", async () => {
    const { dir } = await reviewProject();
    for (const expectDigest of ["abc", "g".repeat(64), "a".repeat(63), "a".repeat(65), ""]) {
      await expect(
        buildTaskContext({ targetDir: dir, task: TASK, baselineName: "base", expectDigest }),
      ).rejects.toMatchObject({ exitCode: ExitCode.ConfigError });
    }
    await expect(buildTaskContext({ targetDir: dir, task: TASK, expectDigest: "a".repeat(64) })).rejects.toMatchObject({
      exitCode: ExitCode.ConfigError,
      message: expect.stringMatching(/baseline/i),
    });
  });

  it("is forwarded by reviewChanges", async () => {
    const { dir, digest } = await reviewProject();
    const ok = await reviewChanges({ targetDir: dir, baselineName: "base", expectDigest: digest });
    expect(ok.snapshotIdentity.baselineManifestDigest).toBe(digest);
    await expect(
      reviewChanges({ targetDir: dir, expectDigest: "0".repeat(64) }),
    ).rejects.toMatchObject({ message: expect.stringMatching(/^BASELINE_DIGEST_MISMATCH/) });
  });

  it("CLI --expect-digest pins review and context -b", async () => {
    const { dir, digest } = await reviewProject();
    const good = await runCliCaptured(["review", TASK, "--dir", dir, "-b", "base", "--expect-digest", digest, "-f", "json"]);
    expect(good.code).toBe(0);
    const goodContext = await runCliCaptured(["context", TASK, "--dir", dir, "-b", "base", "--expect-digest", digest, "-f", "json"]);
    expect(goodContext.code).toBe(0);

    const bad = await runCliCaptured(["review", TASK, "--dir", dir, "-b", "base", "--expect-digest", "1".repeat(64)]);
    expect(bad.code).toBe(ExitCode.ConfigError);
    expect(bad.stderr.startsWith("BASELINE_DIGEST_MISMATCH")).toBe(true);
    expect(bad.stdout).toBe("");

    const malformed = await runCliCaptured(["review", TASK, "--dir", dir, "--expect-digest", "not-a-digest"]);
    expect(malformed.code).toBe(ExitCode.ConfigError);
    expect(malformed.stderr).toMatch(/64/);

    const noBaseline = await runCliCaptured(["context", TASK, "--dir", dir, "--expect-digest", digest]);
    expect(noBaseline.code).toBe(ExitCode.ConfigError);
    expect(noBaseline.stdout).toBe("");
  });
});

describe("focus validation", () => {
  const PROJECT = { "src/a.ts": "export function sessionAlpha(): number {\n  return 1;\n}\n" };

  const run = async (options: { focusPaths?: string[]; focusSymbols?: string[] }) =>
    buildTaskContext({ targetDir: await scratch(PROJECT), task: "session", ...options });

  it("exports the documented caps", () => {
    expect(MAX_FOCUS_ENTRIES).toBe(20);
    expect(MAX_FOCUS_PATH_LENGTH).toBe(300);
    expect(MAX_FOCUS_SYMBOL_LENGTH).toBe(200);
  });

  it.each([
    ["an absolute POSIX path", ["/etc/passwd"]],
    ["a Windows drive path", ["C:\\Windows\\system32"]],
    ["a Windows rooted path", ["\\Windows"]],
    ["parent traversal", ["../secrets"]],
    ["embedded parent traversal", ["src/../../secrets"]],
    ["backslash traversal", ["src\\..\\..\\x"]],
    ["a bare parent segment", [".."]],
    ["a null byte", ["src/a\u0000.ts"]],
    ["an empty path", [""]],
    ["the project root itself", ["."]],
    ["a path over 300 characters", [`src/${"a".repeat(297)}`]],
    ["more than 20 paths", Array.from({ length: 21 }, (_, i) => `src/p${i}`)],
  ])("rejects focusPaths with %s", async (_name, focusPaths) => {
    const failure = await run({ focusPaths }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).exitCode).toBe(ExitCode.ConfigError);
  });

  it.each([
    ["an empty symbol", [""]],
    ["a whitespace-only symbol", ["   "]],
    ["a symbol over 200 characters", ["s".repeat(201)]],
    ["more than 20 symbols", Array.from({ length: 21 }, (_, i) => `sym${i}`)],
    ["a null byte", ["sym\u0000bol"]],
  ])("rejects focusSymbols with %s", async (_name, focusSymbols) => {
    const failure = await run({ focusSymbols }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).exitCode).toBe(ExitCode.ConfigError);
  });

  it("accepts exactly 20 entries and boundary lengths", async () => {
    const result = await run({
      focusPaths: [...Array.from({ length: 19 }, (_, i) => `src/p${i}`), `src/${"a".repeat(296)}`],
      focusSymbols: [...Array.from({ length: 19 }, (_, i) => `sym${i}`), "s".repeat(200)],
    });
    expect(TaskContextResultV1Schema.safeParse(result).success).toBe(true);
  });
});

describe("focus ranking", () => {
  const PROJECT = {
    "src/auth/tokens.ts":
      "export function sessionAlpha(): number {\n  return 1;\n}\n\nexport class SessionStore {\n  rotate(): number {\n    return 2;\n  }\n}\n",
    "src/auth/sub/deep.ts": "export function sessionDeep(): number {\n  return 3;\n}\n",
    "src/authentication/other.ts": "export function sessionOther(): number {\n  return 4;\n}\n",
    "src/routes/login.ts": "export function sessionRoute(): number {\n  return 5;\n}\n",
  };
  const TASK = "session";

  async function ranked(
    focus: { focusPaths?: string[]; focusSymbols?: string[] } = {},
    task = TASK,
  ): Promise<TaskContextResultV1> {
    return buildTaskContext({ targetDir: await scratch(PROJECT), task, budgetTokens: "max", ...focus });
  }

  const scoreOf = (result: TaskContextResultV1, id: string): number => {
    const found = result.selected.find((candidate) => candidate.id === id);
    expect(found, id).toBeDefined();
    return found!.score;
  };
  const reasonCodes = (result: TaskContextResultV1, id: string): string[] =>
    result.selected.find((candidate) => candidate.id === id)!.reasons.map((reason) => reason.code);

  it("uses fixed, transparent integer weights", () => {
    expect(WEIGHTS.FOCUS_PATH_MATCH).toBe(6);
    expect(WEIGHTS.FOCUS_SYMBOL_MATCH).toBe(8);
  });

  it("adds the path weight to files under a focus directory, not to sibling-prefixed directories", async () => {
    const base = await ranked();
    const focused = await ranked({ focusPaths: ["src/auth"] });
    for (const id of ["symbol:src/auth/tokens.ts#sessionAlpha", "symbol:src/auth/sub/deep.ts#sessionDeep"]) {
      expect(scoreOf(focused, id) - scoreOf(base, id), id).toBe(6);
      expect(reasonCodes(focused, id), id).toContain("FOCUS_PATH_MATCH");
    }
    for (const id of ["symbol:src/authentication/other.ts#sessionOther", "symbol:src/routes/login.ts#sessionRoute"]) {
      expect(scoreOf(focused, id) - scoreOf(base, id), id).toBe(0);
      expect(reasonCodes(focused, id), id).not.toContain("FOCUS_PATH_MATCH");
    }
    const detail = focused.selected
      .find((c) => c.id === "symbol:src/auth/tokens.ts#sessionAlpha")!
      .reasons.find((r) => r.code === "FOCUS_PATH_MATCH")!.detail;
    expect(detail).toContain("src/auth");
    expect(detail).toContain("+6");
  });

  it("matches a focus file exactly and normalizes ./ prefixes, trailing slashes and backslashes", async () => {
    const base = await ranked();
    for (const spelling of ["src/auth/tokens.ts", "./src/auth/tokens.ts", "src\\auth\\tokens.ts"]) {
      const focused = await ranked({ focusPaths: [spelling] });
      expect(scoreOf(focused, "symbol:src/auth/tokens.ts#sessionAlpha") - scoreOf(base, "symbol:src/auth/tokens.ts#sessionAlpha"), spelling).toBe(6);
      expect(scoreOf(focused, "symbol:src/auth/sub/deep.ts#sessionDeep"), spelling).toBe(
        scoreOf(base, "symbol:src/auth/sub/deep.ts#sessionDeep"),
      );
    }
    const dirSpelling = await ranked({ focusPaths: ["./src/auth/sub/"] });
    expect(scoreOf(dirSpelling, "symbol:src/auth/sub/deep.ts#sessionDeep") - scoreOf(base, "symbol:src/auth/sub/deep.ts#sessionDeep")).toBe(6);
  });

  it("adds the symbol weight for an exact name or qualified-name match only", async () => {
    const base = await ranked();
    const byName = await ranked({ focusSymbols: ["sessionRoute"] });
    const id = "symbol:src/routes/login.ts#sessionRoute";
    expect(scoreOf(byName, id) - scoreOf(base, id)).toBe(8);
    expect(reasonCodes(byName, id)).toContain("FOCUS_SYMBOL_MATCH");
    expect(byName.selected[0]!.id).toBe(id); // boosted above same-scored symbols that sort earlier by path

    const qualified = await ranked({ focusSymbols: ["SessionStore.rotate"] });
    const rotate = "symbol:src/auth/tokens.ts#SessionStore.rotate";
    expect(scoreOf(qualified, rotate) - scoreOf(base, rotate)).toBe(8);
    expect(scoreOf(qualified, "symbol:src/auth/tokens.ts#SessionStore")).toBe(
      scoreOf(base, "symbol:src/auth/tokens.ts#SessionStore"),
    );

    for (const miss of ["sessionroute", "sessionRout", "Route", "session"]) {
      const none = await ranked({ focusSymbols: [miss] });
      expect(none.selected.map((c) => [c.id, c.score]), miss).toEqual(base.selected.map((c) => [c.id, c.score]));
    }
  });

  it("stacks path and symbol focus and records each as its own reason", async () => {
    const base = await ranked();
    const both = await ranked({ focusPaths: ["src/auth"], focusSymbols: ["sessionAlpha"] });
    const id = "symbol:src/auth/tokens.ts#sessionAlpha";
    expect(scoreOf(both, id) - scoreOf(base, id)).toBe(14);
    expect(reasonCodes(both, id).filter((code) => code.startsWith("FOCUS_")).sort()).toEqual([
      "FOCUS_PATH_MATCH",
      "FOCUS_SYMBOL_MATCH",
    ]);
  });

  it("never excludes candidates: the focused ranking is a reordering of the unfocused one", async () => {
    const base = await ranked();
    expect(base.selected[0]!.id).not.toBe("symbol:src/routes/login.ts#sessionRoute");
    const focused = await ranked({ focusPaths: ["src/auth"], focusSymbols: ["sessionRoute"] });
    expect(focused.selected.map((c) => c.id).sort()).toEqual(base.selected.map((c) => c.id).sort());
    expect(focused.selected[0]!.id).toBe("symbol:src/routes/login.ts#sessionRoute"); // 3 + 8 beats 3 + 6
  });

  it("does not turn a path focus into task relevance", async () => {
    const result = await ranked({ focusPaths: ["src/routes", "src/auth"] }, "kubernetes helm autoscaling");
    expect(result.noMatch).toBe(true);
    expect(result.selected).toEqual([]);
    expect(result.warnings.some((w) => w.startsWith("NO_TASK_MATCH"))).toBe(true);
  });

  it("selects an explicitly focused symbol even when no task term matches, labeled as focus only", async () => {
    const result = await ranked({ focusSymbols: ["sessionRoute"] }, "kubernetes helm autoscaling");
    expect(result.noMatch).toBe(false);
    expect(result.selected.map((c) => c.id)).toEqual(["symbol:src/routes/login.ts#sessionRoute"]);
    expect(result.selected[0]!.reasons.map((r) => r.code)).toEqual(["FOCUS_SYMBOL_MATCH"]);
    expect(result.selected[0]!.score).toBe(8);
  });

  it("boosts changed-symbol ranking in review mode and orders findings by it", async () => {
    const created = await createFixtureWorkspace("ts-auth", "base");
    dirs.push(created.dir);
    await applyAfter(created.dir, "ts-auth");
    const task = "Review changes to login token refresh and session validation";
    const base = await buildTaskContext({ targetDir: created.dir, task, baselineName: "base", budgetTokens: "max" });
    const focused = await buildTaskContext({
      targetDir: created.dir,
      task,
      baselineName: "base",
      budgetTokens: "max",
      focusSymbols: ["revokeSession"],
    });
    expect(focused.selected.map((c) => c.id).sort()).toEqual(base.selected.map((c) => c.id).sort());
    const id = "symbol:src/auth/session.ts#revokeSession";
    const before = base.selected.find((c) => c.id === id)!;
    const after = focused.selected.find((c) => c.id === id)!;
    expect(after.score - before.score).toBe(8);
    expect(focused.selected.findIndex((c) => c.id === id)).toBeLessThan(base.selected.findIndex((c) => c.id === id));
    expect(focused.findings.findIndex((f) => f.symbol === "revokeSession")).toBeLessThanOrEqual(
      base.findings.findIndex((f) => f.symbol === "revokeSession"),
    );
  });

  it("is deterministic and forwarded by reviewChanges", async () => {
    const a = await ranked({ focusPaths: ["src/auth"], focusSymbols: ["sessionRoute"] });
    const b = await ranked({ focusPaths: ["src/auth"], focusSymbols: ["sessionRoute"] });
    expect(withoutMeta(a)).toEqual(withoutMeta(b));

    const created = await createFixtureWorkspace("ts-auth", "base");
    dirs.push(created.dir);
    await applyAfter(created.dir, "ts-auth");
    const review = await reviewChanges({
      targetDir: created.dir,
      baselineName: "base",
      task: "session",
      focusSymbols: ["revokeSession"],
    });
    expect(review.selected.find((c) => c.symbol === "revokeSession")!.reasons.map((r) => r.code)).toContain(
      "FOCUS_SYMBOL_MATCH",
    );
  });

  it("keeps schemaVersion 1 readable: new codes are additive and unknown codes are still rejected", async () => {
    expect(SelectionReasonCodeSchema.options).toEqual(
      expect.arrayContaining(["EXACT_SYMBOL_MATCH", "PATH_MATCH", "FALLBACK", "FOCUS_PATH_MATCH", "FOCUS_SYMBOL_MATCH"]),
    );
    const plain = await ranked();
    expect(plain.schemaVersion).toBe(1);
    expect(TaskContextResultV1Schema.safeParse(JSON.parse(JSON.stringify(plain))).success).toBe(true);
    const focused = await ranked({ focusSymbols: ["sessionRoute"] });
    expect(TaskContextResultV1Schema.safeParse(JSON.parse(JSON.stringify(focused))).success).toBe(true);
    const forged = JSON.parse(JSON.stringify(plain)) as TaskContextResultV1;
    forged.selected[0]!.reasons[0]!.code = "FOCUS_EVERYTHING" as never;
    expect(TaskContextResultV1Schema.safeParse(forged).success).toBe(false);
  });
});

describe("focus CLI flags", () => {
  async function project(): Promise<string> {
    const dir = await makeTempDir("memolog-focus-cli-");
    dirs.push(dir);
    await copyTree(fixtureDir("ts-auth", "after"), dir);
    return dir;
  }

  const parse = (stdout: string) => JSON.parse(stdout) as TaskContextResultV1;
  const score = (r: TaskContextResultV1, symbol: string) => r.selected.find((c) => c.symbol === symbol)!.score;
  const COMMON = ["-f", "json", "--budget", "max"];

  it("accepts repeated --focus-path / --focus-symbol on context", async () => {
    const dir = await project();
    const baseline = parse((await runCliCaptured(["context", "session", "--dir", dir, ...COMMON])).stdout);
    const repeated = await runCliCaptured([
      "context", "session", "--dir", dir, ...COMMON,
      "--focus-symbol", "revokeSession", "--focus-symbol", "buildSessionPayload",
      "--focus-path", "src/auth",
    ]);
    expect(repeated.code).toBe(0);
    const focused = parse(repeated.stdout);
    expect(score(focused, "revokeSession")).toBe(score(baseline, "revokeSession") + 8 + 6);
    expect(score(focused, "buildSessionPayload")).toBe(score(baseline, "buildSessionPayload") + 8 + 6);
  });

  it("keeps the positional task when it follows a focus flag", async () => {
    const dir = await project();
    const afterFlag = await runCliCaptured([
      "context", "--dir", dir, ...COMMON, "--focus-path", "src/auth", "--focus-symbol", "revokeSession", "session",
    ]);
    expect(afterFlag.code).toBe(0);
    const result = parse(afterFlag.stdout);
    expect(result.task).toBe("session");
    expect(score(result, "revokeSession")).toBeGreaterThan(0);
    expect(result.selected.find((c) => c.symbol === "revokeSession")!.reasons.map((r) => r.code)).toEqual(
      expect.arrayContaining(["FOCUS_PATH_MATCH", "FOCUS_SYMBOL_MATCH"]),
    );
  });

  it("keeps the positional task after a focus flag on review too", async () => {
    const dir = await makeTempDir("memolog-focus-cli-review-");
    dirs.push(dir);
    await copyTree(fixtureDir("ts-auth", "before"), dir);
    expect((await runCliCaptured(["baseline", dir, "--name", "pre"])).code).toBe(0);
    await applyAfter(dir, "ts-auth");
    const run = await runCliCaptured([
      "review", "--dir", dir, "-b", "pre", "-f", "json", "--focus-path", "src/auth", "Review login token refresh",
    ]);
    expect(run.code).toBe(0);
    const result = parse(run.stdout);
    expect(result.task).toBe("Review login token refresh");
    expect(result.mode).toBe("review");
    expect(result.selected.some((c) => c.reasons.some((r) => r.code === "FOCUS_PATH_MATCH"))).toBe(true);
  });

  it("is not variadic: a second bare value after --focus-symbol is not swallowed as a focus entry", async () => {
    const dir = await project();
    const run = await runCliCaptured([
      "context", "session", "--dir", dir, ...COMMON, "--focus-symbol", "revokeSession", "buildSessionPayload",
    ]);
    expect(run.code).not.toBe(0);
    expect(run.stdout).toBe("");
  });

  it("documents repeatable, non-variadic flags in --help", async () => {
    const help = await runCliCaptured(["review", "--help"]);
    expect(help.stdout).toMatch(/--focus-path <path>[\s\S]{0,200}?repeat/i);
    expect(help.stdout).toMatch(/--focus-symbol <name>[\s\S]{0,200}?repeat/i);
    expect(help.stdout).not.toContain("<path...>");
    expect(help.stdout).toMatch(/--cache\s/);
    expect(help.stdout).not.toContain("--no-cache");
  });

  it("works on review with a baseline", async () => {
    const dir = await makeTempDir("memolog-focus-cli-b-");
    dirs.push(dir);
    await copyTree(fixtureDir("ts-auth", "before"), dir);
    expect((await runCliCaptured(["baseline", dir, "--name", "pre"])).code).toBe(0);
    await applyAfter(dir, "ts-auth");
    const run = await runCliCaptured([
      "review", "session", "--dir", dir, "-b", "pre", "-f", "json", "--focus-symbol", "revokeSession",
    ]);
    expect(run.code).toBe(0);
    expect(parse(run.stdout).selected.find((c) => c.symbol === "revokeSession")!.reasons.map((r) => r.code)).toContain(
      "FOCUS_SYMBOL_MATCH",
    );
  });

  it("rejects invalid focus values with exit code 2 and no output", async () => {
    const dir = await project();
    const twentyOne = Array.from({ length: 21 }, (_, i) => ["--focus-path", `src/p${i}`]).flat();
    for (const args of [
      ["--focus-path", "../outside"],
      ["--focus-path", "/etc/passwd"],
      ["--focus-symbol", ""],
      twentyOne,
    ]) {
      const run = await runCliCaptured(["context", "session", "--dir", dir, ...args]);
      expect(run.code, args.slice(0, 2).join(" ")).toBe(ExitCode.ConfigError);
      expect(run.stdout).toBe("");
      expect(run.stderr.length).toBeGreaterThan(0);
    }
  });
});
