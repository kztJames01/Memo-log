// Dev-only evaluation report (not published, not bundled): runs the labelled examples in
// test/fixtures/eval-set and prints recall next to output size, so a smaller output is never
// reported without the recall it costs. Usage: npx tsx scripts/eval-context.ts
import { execFileSync } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { runCli } from "../src/cli/runCli.js";
import {
  applyAfterDirs,
  loadEvalSet,
  prepareWorkspace,
  runExample,
  scoreExample,
  type EvalLabel,
} from "../test/helpers/evalHarness.js";
import { copyTree, makeTempDir } from "../test/helpers/reviewFixtures.js";

const FIXTURES = path.resolve("test/fixtures");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=eval", "-c", "user.email=eval@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** Bytes of a raw `git diff` (including new files via intent-to-add) for the example's edit, or undefined. */
async function rawGitDiffBytes(label: EvalLabel): Promise<number | undefined> {
  if (label.setup !== "baseline_then_after") {
    return undefined;
  }
  const dir = await makeTempDir("memolog-eval-git-");
  try {
    const projectDir = path.join(FIXTURES, label.project);
    await copyTree(path.join(projectDir, "before"), dir);
    git(dir, ["init", "-q"]);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "before"]);
    await applyAfterDirs(dir, path.join(projectDir, "before"), path.join(projectDir, "after"));
    git(dir, ["add", "-N", "."]);
    return Buffer.byteLength(git(dir, ["diff"]), "utf8");
  } catch {
    return undefined; // git unavailable
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

/** Bytes of the legacy MEMO_LOG_CONTEXT.json that `scan --export-context` writes for the workspace. */
async function legacyContextBytes(label: EvalLabel): Promise<number | undefined> {
  const dir = await makeTempDir("memolog-eval-legacy-");
  try {
    await copyTree(path.join(FIXTURES, label.project, "after"), dir);
    const quiet = { log: console.log, warn: console.warn, error: console.error };
    console.log = () => undefined;
    console.warn = () => undefined;
    console.error = () => undefined;
    let code: number;
    try {
      code = await runCli(["scan", dir, "--export-context", "--format", "both", "--quiet"]);
    } finally {
      Object.assign(console, quiet);
    }
    if (code !== 0) {
      return undefined;
    }
    return (await fsp.stat(path.join(dir, "MEMO_LOG_CONTEXT.json"))).size;
  } catch {
    return undefined;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

const pad = (value: string | number, width: number): string => String(value).padEnd(width);
const pct = (value: number | null): string => (value === null ? "n/a" : value.toFixed(2));
const ratio = (ours: number, theirs: number | undefined): string =>
  theirs === undefined || theirs === 0 ? "n/a" : `${((ours / theirs) * 100).toFixed(0)}%`;

const evalSet = await loadEvalSet();
const rows: string[][] = [];
const cleanup: string[] = [];
let recallSum = 0;
let recallCount = 0;
let unsupportedTotal = 0;

for (const label of evalSet.examples) {
  const workspace = await prepareWorkspace(label);
  cleanup.push(workspace.dir);
  const startedAt = performance.now();
  const result = await runExample(label, workspace);
  const elapsedMs = Math.round(performance.now() - startedAt);
  const score = scoreExample(label, result);
  const gitBytes = await rawGitDiffBytes(label);
  const legacyBytes = await legacyContextBytes(label);
  if (score.recall !== null) {
    recallSum += score.recall;
    recallCount += 1;
  }
  unsupportedTotal += score.unsupportedClaims.length;
  rows.push([
    label.id,
    pct(score.recall),
    `${score.requiredFound}/${score.requiredTotal}`,
    String(score.irrelevantSelections),
    String(score.omittedTotal),
    String(score.coverageWarnings.length),
    String(score.estimatedTokens),
    String(score.serializedBytes),
    String(elapsedMs),
    gitBytes === undefined ? "n/a" : String(gitBytes),
    ratio(score.serializedBytes, gitBytes),
    legacyBytes === undefined ? "n/a" : String(legacyBytes),
    ratio(score.serializedBytes, legacyBytes),
    String(score.unsupportedClaims.length + score.expectationFailures.length),
  ]);
}

const header = ["example", "recall", "found", "irrel", "omit", "covWarn", "estTok", "bytes", "ms", "gitDiffB", "vsGit", "legacyB", "vsLegacy", "violations"];
const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
console.log(header.map((h, i) => pad(h, widths[i] ?? 0)).join("  "));
for (const row of rows) {
  console.log(row.map((cell, i) => pad(cell, widths[i] ?? 0)).join("  "));
}
console.log("");
console.log(
  `mean promised-evidence recall: ${recallCount === 0 ? "n/a" : (recallSum / recallCount).toFixed(3)} over ${recallCount} examples that promise evidence; unsupported claims: ${unsupportedTotal}`,
);
console.log(
  "vsGit / vsLegacy = serialized context bytes as a percentage of the raw `git diff` / legacy MEMO_LOG_CONTEXT.json bytes (n/a when not measurable).",
);
console.log(
  "Size ratios are not savings claims: the outputs carry different information (ranked evidence, omissions, coverage) and recall is shown beside them.",
);

for (const dir of cleanup) {
  await fsp.rm(dir, { recursive: true, force: true });
}
