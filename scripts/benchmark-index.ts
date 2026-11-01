// Index benchmark harness (spec section 6).
//
// Usage:
//   npx tsx scripts/benchmark-index.ts [--sizes 1000,10000] [--shape wide|deep|both]
//                                      [--repo <dir>] [--warmups 3] [--samples 7] [--json]
//
// Each scenario runs `warmups` untimed iterations, then `samples` timed ones,
// and reports median and p95 wall time. Synthetic repos are generated into a
// temp directory with a fixed layout and fixed contents, so two runs index
// identical bytes. Run the whole script under `/usr/bin/time -l` (macOS) or
// `/usr/bin/time -v` (Linux) to capture peak RSS; per-scenario RSS growth is
// also reported from `process.memoryUsage()`.
//
// Scenarios: cold (empty index), warm (nothing changed), and incremental
// (one file edited). Profile first with: node --cpu-prof --import tsx <script>
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { IndexStore } from "../src/engine/indexStore.js";
import { TsIndexEngine } from "../src/engine/tsIndexEngine.js";

type Shape = "wide" | "deep";

interface Args {
  sizes: number[];
  shapes: Shape[];
  repo: string | undefined;
  warmups: number;
  samples: number;
  json: boolean;
}

interface ScenarioResult {
  repo: string;
  files: number;
  scenario: "cold" | "warm" | "incremental";
  median_ms: number;
  p95_ms: number;
  samples_ms: number[];
  rss_growth_mb: number;
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = {
    sizes: [1000],
    shapes: ["wide", "deep"],
    repo: undefined,
    warmups: 3,
    samples: 7,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    switch (flag) {
      case "--sizes":
        args.sizes = (value ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
        i += 1;
        break;
      case "--shape":
        args.shapes = value === "both" || value === undefined ? ["wide", "deep"] : [value as Shape];
        i += 1;
        break;
      case "--repo":
        args.repo = value;
        i += 1;
        break;
      case "--warmups":
        args.warmups = Number(value);
        i += 1;
        break;
      case "--samples":
        args.samples = Number(value);
        i += 1;
        break;
      case "--json":
        args.json = true;
        break;
      default:
        throw new Error(`Unknown argument: ${String(flag)}`);
    }
  }
  return args;
}

function fileBody(index: number, previous: number | null): string {
  const lines: string[] = [];
  if (previous !== null) {
    lines.push(`import { fn${String(previous)} } from "./f${String(previous)}.js";`);
  }
  lines.push(
    `export function fn${String(index)}(value: number): number { return value + ${String(index)}${
      previous !== null ? ` + fn${String(previous)}(value)` : ""
    }; }`,
    `export const c${String(index)} = ${String(index)};`,
    "",
  );
  return lines.join("\n");
}

async function generateRepo(root: string, count: number, shape: Shape): Promise<string> {
  // wide: 100 files per directory, one level. deep: 5 files per directory,
  // directories nested so depth grows with the file count.
  const perDir = shape === "wide" ? 100 : 5;
  let first = "";
  for (let i = 0; i < count; i += 1) {
    const dirIndex = Math.floor(i / perDir);
    const dir =
      shape === "wide"
        ? path.join(root, `d${String(dirIndex)}`)
        : path.join(root, ...Array.from({ length: (dirIndex % 20) + 1 }, (_, n) => `l${String(n)}`), `g${String(dirIndex)}`);
    await mkdir(dir, { recursive: true });
    const previous = i % perDir === 0 ? null : i - 1;
    const file = path.join(dir, `f${String(i)}.ts`);
    await writeFile(file, fileBody(i, previous), "utf8");
    if (i === 0) {
      first = file;
    }
  }
  return first;
}

function percentile(sorted: readonly number[], p: number): number {
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[rank] ?? 0;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

async function time(fn: () => Promise<unknown>): Promise<number> {
  const started = process.hrtime.bigint();
  await fn();
  return Number(process.hrtime.bigint() - started) / 1_000_000;
}

async function measure(
  label: string,
  files: number,
  scenario: ScenarioResult["scenario"],
  args: Args,
  prepare: () => Promise<void>,
  run: () => Promise<unknown>,
): Promise<ScenarioResult> {
  const rssBefore = process.memoryUsage().rss;
  const samples: number[] = [];
  for (let i = 0; i < args.warmups + args.samples; i += 1) {
    await prepare();
    const elapsed = await time(run);
    if (i >= args.warmups) {
      samples.push(elapsed);
    }
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    repo: label,
    files,
    scenario,
    median_ms: round(percentile(sorted, 50)),
    p95_ms: round(percentile(sorted, 95)),
    samples_ms: samples.map(round),
    rss_growth_mb: round(Math.max(0, process.memoryUsage().rss - rssBefore) / 1024 / 1024),
  };
}

async function benchRepo(
  root: string,
  label: string,
  files: number,
  editable: string | null,
  args: Args,
): Promise<ScenarioResult[]> {
  const engine = new TsIndexEngine();
  const dbDir = path.join(root, ".memo-log");
  let edits = 0;

  const results: ScenarioResult[] = [];
  results.push(
    await measure(label, files, "cold", args, () => rm(dbDir, { recursive: true, force: true }), () =>
      engine.index(root),
    ),
  );

  await engine.index(root);
  let resolvedFiles = files;
  if (resolvedFiles === 0) {
    const store = await IndexStore.open(root);
    if (store !== null) {
      resolvedFiles = store.status().files;
      store.close();
    }
    for (const r of results) {
      r.files = resolvedFiles;
    }
  }
  results.push(await measure(label, resolvedFiles, "warm", args, () => Promise.resolve(), () => engine.index(root)));

  if (editable !== null) {
    results.push(
      await measure(
        label,
        resolvedFiles,
        "incremental",
        args,
        async () => {
          edits += 1;
          await writeFile(editable, `${fileBody(0, null)}// edit ${String(edits)}\n`, "utf8");
        },
        () => engine.index(root),
      ),
    );
  }
  return results;
}

function environment(): Record<string, string | number> {
  const cpus = os.cpus();
  let git = "unknown";
  try {
    git = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    // Not a git checkout; leave as unknown.
  }
  return {
    os: `${os.platform()} ${os.release()} ${os.arch()}`,
    cpu: cpus[0]?.model ?? "unknown",
    cores: cpus.length,
    node: process.version,
    engine: "ts",
    commit: git,
  };
}

const args = parseArgs(process.argv.slice(2));
const results: ScenarioResult[] = [];
const temps: string[] = [];

try {
  if (args.repo !== undefined) {
    results.push(...(await benchRepo(path.resolve(args.repo), path.basename(path.resolve(args.repo)), 0, null, args)));
  } else {
    for (const size of args.sizes) {
      for (const shape of args.shapes) {
        const root = await mkdtemp(path.join(os.tmpdir(), "memolog-bench-"));
        temps.push(root);
        const editable = await generateRepo(root, size, shape);
        results.push(...(await benchRepo(root, `synthetic-${shape}`, size, editable, args)));
      }
    }
  }
} finally {
  await Promise.all(temps.map((dir) => rm(dir, { recursive: true, force: true })));
}

const report = { environment: environment(), warmups: args.warmups, samples: args.samples, results };
if (args.json) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  console.log(JSON.stringify(report.environment));
  console.log("repo | files | scenario | median ms | p95 ms | rss +MB");
  for (const r of results) {
    console.log(`${r.repo} | ${String(r.files)} | ${r.scenario} | ${String(r.median_ms)} | ${String(r.p95_ms)} | ${String(r.rss_growth_mb)}`);
  }
}
