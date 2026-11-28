import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { createBaseline, listBaselines } from "../src/engine/baseline.js";
import { buildTaskContext, reviewChanges } from "../src/engine/context/index.js";
import { resolveWorkspaceScope } from "../src/engine/context/workspace.js";
import {
  DEFAULT_STRUCTURAL_CACHE_MAX_BYTES,
  DEFAULT_STRUCTURAL_CACHE_MAX_ENTRIES,
  DEFAULT_STRUCTURAL_CACHE_MAX_FILE_BYTES,
  DiskStructuralCache,
  MemoryStructuralCache,
  STRUCTURAL_CACHE_FILE,
  STRUCTURAL_CACHE_SCHEMA_VERSION,
  analyzeFileStructureCached,
  buildStructuralCacheKey,
  structuralCacheKeyFor,
} from "../src/engine/structuralCache.js";
import { loadBaseline } from "../src/engine/baseline.js";
import { loadBaselineSnapshot, loadCurrentSnapshot } from "../src/engine/snapshots.js";
import { analyzeFileStructure } from "../src/parsers/structural.js";
import { structuralParserVersion } from "../src/parsers/parserVersions.js";
import { resolveSecureRoot } from "../src/security/index.js";
import { BASELINE_ANALYZER_VERSION } from "../src/types/baseline.js";
import { runCliCaptured } from "./helpers/cliCapture.js";
import type { TaskContextResultV1 } from "../src/types/context.js";
import {
  applyAfter,
  copyTree,
  createFixtureWorkspace,
  fixtureDir,
  hashTree,
  makeTempDir,
  type FixtureName,
} from "./helpers/reviewFixtures.js";

const nodeRequire = createRequire(import.meta.url);
const TS_SOURCE = "export function alpha(a: string): string {\n  return a + 'x';\n}\n";
const PY_SOURCE = "def alpha(a: str) -> str:\n    return a + 'x'\n";

const KEY_PARTS = {
  relPath: "src/a.ts",
  contentHash: "a".repeat(64),
  language: "ts",
  parserUsed: "babel",
  parserVersion: "7.0.0",
  analyzerVersion: "1.1.0-dev.1",
  cacheSchemaVersion: 1,
} as const;

function withoutMeta<T extends { meta: unknown }>(result: T): Omit<T, "meta"> {
  const { meta: _meta, ...rest } = result;
  return rest;
}

describe("structural cache key", () => {
  it("is a stable sha256 over every identifying component", () => {
    const key = buildStructuralCacheKey(KEY_PARTS);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(buildStructuralCacheKey({ ...KEY_PARTS })).toBe(key);
  });

  it.each([
    ["relPath", { relPath: "src/b.ts" }],
    ["contentHash", { contentHash: "b".repeat(64) }],
    ["language", { language: "py" }],
    ["parserUsed", { parserUsed: "tree-sitter-python" }],
    ["parserVersion", { parserVersion: "7.0.1" }],
    ["analyzerVersion", { analyzerVersion: "1.1.0-dev.2" }],
    ["cacheSchemaVersion", { cacheSchemaVersion: 2 }],
  ] as const)("changes when %s changes", (_name, override) => {
    expect(buildStructuralCacheKey({ ...KEY_PARTS, ...override })).not.toBe(buildStructuralCacheKey(KEY_PARTS));
  });

  it("cannot be forged by moving a separator between adjacent components", () => {
    const a = buildStructuralCacheKey({ ...KEY_PARTS, language: "ts", parserUsed: "babel" });
    const b = buildStructuralCacheKey({ ...KEY_PARTS, language: "tsb", parserUsed: "abel" });
    expect(a).not.toBe(b);
  });

  it("derives the key for a real file from the installed parser and analyzer versions", () => {
    const babelVersion = (nodeRequire("@babel/parser/package.json") as { version: string }).version;
    expect(structuralParserVersion("babel")).toContain(babelVersion);
    const treeSitterPython = (nodeRequire("tree-sitter-python/package.json") as { version: string }).version;
    expect(structuralParserVersion("tree-sitter-python")).toContain(treeSitterPython);
    expect(structuralParserVersion("none")).toBeUndefined();

    const expected = buildStructuralCacheKey({
      relPath: "src/a.ts",
      contentHash: analyzeFileStructure("src/a.ts", TS_SOURCE).contentHash,
      language: "ts",
      parserUsed: "babel",
      parserVersion: structuralParserVersion("babel")!,
      analyzerVersion: BASELINE_ANALYZER_VERSION,
      cacheSchemaVersion: STRUCTURAL_CACHE_SCHEMA_VERSION,
    });
    expect(structuralCacheKeyFor("src/a.ts", TS_SOURCE, {})).toBe(expected);
    expect(structuralCacheKeyFor("src/a.ts", `${TS_SOURCE}// x\n`, {})).not.toBe(expected);
    expect(structuralCacheKeyFor("src/a.tsx", TS_SOURCE, {})).not.toBe(expected);
    expect(structuralCacheKeyFor("src/a.py", PY_SOURCE, {})).not.toBe(
      structuralCacheKeyFor("src/a.py", PY_SOURCE, { pythonParser: "regex" }),
    );
    expect(structuralCacheKeyFor("README.md", "# hi", {})).toBeUndefined();
  });
});

describe("MemoryStructuralCache", () => {
  const analysis = (name: string) => analyzeFileStructure(`src/${name}.ts`, `export function ${name}() {\n  return 1;\n}\n`);

  it("exposes the documented default bounds", () => {
    expect(DEFAULT_STRUCTURAL_CACHE_MAX_ENTRIES).toBe(2000);
    expect(DEFAULT_STRUCTURAL_CACHE_MAX_BYTES).toBe(25 * 1024 * 1024);
    expect(DEFAULT_STRUCTURAL_CACHE_MAX_FILE_BYTES).toBe(10 * 1024 * 1024);
  });

  it("returns an independent deep copy equal to what was stored", () => {
    const cache = new MemoryStructuralCache();
    const stored = analysis("alpha");
    cache.set("k1", stored);
    const first = cache.get("k1")!;
    expect(first).toEqual(stored);
    expect(first).not.toBe(stored);
    first.symbols[0]!.name = "mutated";
    first.symbols.length = 0;
    expect(cache.get("k1")).toEqual(stored);
  });

  it("evicts the least recently used entry beyond maxEntries", () => {
    const cache = new MemoryStructuralCache({ maxEntries: 2 });
    cache.set("a", analysis("a"));
    cache.set("b", analysis("b"));
    expect(cache.get("a")).toBeDefined(); // a is now most recent
    cache.set("c", analysis("c"));
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBeDefined();
    expect(cache.get("c")).toBeDefined();
    expect(cache.stats()).toMatchObject({ entries: 2, evictions: 1, hits: 3, misses: 1, sets: 3 });
  });

  it("evicts by byte size and refuses a single entry larger than maxBytes", () => {
    const one = JSON.stringify(analysis("a")).length;
    const cache = new MemoryStructuralCache({ maxBytes: one * 2 + 10 });
    cache.set("a", analysis("a"));
    cache.set("b", analysis("b"));
    cache.set("c", analysis("c"));
    expect(cache.stats().entries).toBe(2);
    expect(cache.stats().bytes).toBeLessThanOrEqual(one * 2 + 10);
    expect(cache.get("a")).toBeUndefined();

    const tiny = new MemoryStructuralCache({ maxBytes: 50 });
    tiny.set("a", analysis("a"));
    expect(tiny.get("a")).toBeUndefined();
    expect(tiny.stats()).toMatchObject({ entries: 0, bytes: 0 });
  });

  it("clear() empties it and flush() is a no-op that never touches disk", async () => {
    const cache = new MemoryStructuralCache();
    cache.set("a", analysis("a"));
    await cache.flush();
    await cache.clear();
    expect(cache.get("a")).toBeUndefined();
    expect(cache.stats()).toMatchObject({ entries: 0, bytes: 0 });
  });
});

describe("analyzeFileStructureCached", () => {
  it("returns exactly what analyzeFileStructure returns, cold and warm", () => {
    const cache = new MemoryStructuralCache();
    for (const [rel, source] of [
      ["src/a.ts", TS_SOURCE],
      ["src/b.tsx", "export const B = () => <div>hi</div>;\n"],
      ["pkg/a.py", PY_SOURCE],
      ["src/broken.ts", "export function broken({\n"],
      ["pkg/broken.py", "def broken(:\n  pass\n"],
    ] as const) {
      const direct = analyzeFileStructure(rel, source);
      const cold = analyzeFileStructureCached(rel, source, {}, cache);
      const warm = analyzeFileStructureCached(rel, source, {}, cache);
      expect(cold, rel).toEqual(direct);
      expect(warm, rel).toEqual(direct);
    }
    expect(cache.stats()).toMatchObject({ hits: 5, misses: 5, sets: 5 });
  });

  it("does not use or write a cache when none is supplied", () => {
    expect(analyzeFileStructureCached("src/a.ts", TS_SOURCE, {})).toEqual(analyzeFileStructure("src/a.ts", TS_SOURCE));
  });

  it("keeps identical content at different paths apart (the analysis embeds its path)", () => {
    const cache = new MemoryStructuralCache();
    const a = analyzeFileStructureCached("src/one.ts", TS_SOURCE, {}, cache);
    const b = analyzeFileStructureCached("src/two.ts", TS_SOURCE, {}, cache);
    expect(a.path).toBe("src/one.ts");
    expect(b.path).toBe("src/two.ts");
    expect(b.symbols[0]!.file).toBe("src/two.ts");
    expect(cache.stats().entries).toBe(2);
  });

  it("separates the regex-only Python mode from the default parser", () => {
    const cache = new MemoryStructuralCache();
    const auto = analyzeFileStructureCached("pkg/a.py", PY_SOURCE, {}, cache);
    const regex = analyzeFileStructureCached("pkg/a.py", PY_SOURCE, { pythonParser: "regex" }, cache);
    expect(regex).toEqual(analyzeFileStructure("pkg/a.py", PY_SOURCE, { pythonParser: "regex" }));
    expect(regex.parserUsed).toBe("python-regex-fallback");
    expect(auto.parserUsed).toBe("tree-sitter-python");
    expect(cache.stats().entries).toBe(2);
  });

  it("rejects a poisoned entry whose recorded content hash or path does not match", () => {
    const cache = new MemoryStructuralCache();
    const key = structuralCacheKeyFor("src/a.ts", TS_SOURCE, {})!;
    const forged = analyzeFileStructure("src/a.ts", "export function forged(): void {}\n");
    cache.set(key, forged);
    const result = analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, cache);
    expect(result).toEqual(analyzeFileStructure("src/a.ts", TS_SOURCE));
    expect(result.symbols.map((s) => s.name)).toEqual(["alpha"]);
    expect(cache.stats().rejected).toBe(1);

    const wrongPath = new MemoryStructuralCache();
    wrongPath.set(key, analyzeFileStructure("src/other.ts", TS_SOURCE));
    expect(analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, wrongPath).path).toBe("src/a.ts");
    expect(wrongPath.stats().rejected).toBe(1);
  });
});

describe("DiskStructuralCache", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  async function project(withStateDir = true): Promise<{ dir: string; file: string }> {
    const dir = await makeTempDir("memolog-scache-");
    dirs.push(dir);
    if (withStateDir) {
      await fsp.mkdir(path.join(dir, ".memo-log"));
    }
    return { dir, file: path.join(dir, ".memo-log", "structural-cache.json") };
  }

  const key = (rel: string, source: string): string => structuralCacheKeyFor(rel, source, {})!;

  it("persists atomically at .memo-log/structural-cache.json and warms the next process", async () => {
    expect(STRUCTURAL_CACHE_FILE).toBe(".memo-log/structural-cache.json");
    const { dir, file } = await project();
    const first = await DiskStructuralCache.open(dir);
    const direct = analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, first);
    await first.flush();

    const onDisk = JSON.parse(await fsp.readFile(file, "utf8")) as Record<string, unknown>;
    expect(onDisk.cacheSchemaVersion).toBe(STRUCTURAL_CACHE_SCHEMA_VERSION);
    expect(onDisk.analyzerVersion).toBe(BASELINE_ANALYZER_VERSION);
    expect(Array.isArray(onDisk.entries)).toBe(true);
    expect(await fsp.readdir(path.join(dir, ".memo-log"))).toEqual(["structural-cache.json"]);

    const second = await DiskStructuralCache.open(dir);
    expect(second.stats().loadStatus).toBe("warm");
    expect(second.get(key("src/a.ts", TS_SOURCE))).toEqual(direct);
    expect(second.stats()).toMatchObject({ entries: 1, hits: 1 });
  });

  it("does not create .memo-log or write anything in a project that has no state directory", async () => {
    const { dir } = await project(false);
    const cache = await DiskStructuralCache.open(dir);
    analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, cache);
    await cache.flush();
    expect(fs.existsSync(path.join(dir, ".memo-log"))).toBe(false);
    expect(cache.stats().writeStatus).toBe("skipped_no_state_dir");
  });

  it("creates the state directory only when createDirectory is requested", async () => {
    const { dir, file } = await project(false);
    const cache = await DiskStructuralCache.open(dir, { createDirectory: true });
    analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, cache);
    await cache.flush();
    expect(fs.existsSync(file)).toBe(true);
  });

  it("does not write when nothing changed since it was loaded", async () => {
    const { dir, file } = await project();
    const first = await DiskStructuralCache.open(dir);
    analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, first);
    await first.flush();
    const mtimeBefore = (await fsp.stat(file)).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await DiskStructuralCache.open(dir);
    analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, second); // pure hit
    await second.flush();
    expect((await fsp.stat(file)).mtimeMs).toBe(mtimeBefore);
    expect(second.stats().writeStatus).toBe("unchanged");
  });

  async function validFile(file: string): Promise<Record<string, unknown>> {
    const seed = await DiskStructuralCache.open(path.dirname(path.dirname(file)));
    analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, seed);
    await seed.flush();
    return JSON.parse(await fsp.readFile(file, "utf8")) as Record<string, unknown>;
  }

  it.each([
    ["corrupt JSON", async (file: string) => fsp.writeFile(file, "{ not json", "utf8"), "corrupt"],
    ["an empty file", async (file: string) => fsp.writeFile(file, "", "utf8"), "corrupt"],
    [
      "a different cache schema version",
      async (file: string) => {
        const doc = await validFile(file);
        await fsp.writeFile(file, JSON.stringify({ ...doc, cacheSchemaVersion: 999 }), "utf8");
      },
      "version_mismatch",
    ],
    [
      "a different analyzer version",
      async (file: string) => {
        const doc = await validFile(file);
        await fsp.writeFile(file, JSON.stringify({ ...doc, analyzerVersion: "0.0.0-old" }), "utf8");
      },
      "version_mismatch",
    ],
    [
      "an entry that violates the schema",
      async (file: string) => {
        const doc = (await validFile(file)) as { entries: Array<{ analysis: Record<string, unknown> }> };
        doc.entries[0]!.analysis.symbols = "not-an-array";
        await fsp.writeFile(file, JSON.stringify(doc), "utf8");
      },
      "corrupt",
    ],
    [
      "an unknown top-level field",
      async (file: string) => {
        const doc = await validFile(file);
        await fsp.writeFile(file, JSON.stringify({ ...doc, extra: true }), "utf8");
      },
      "corrupt",
    ],
  ] as const)("falls back to a cold parse for %s and recovers on the next flush", async (_name, corrupt, status) => {
    const { dir, file } = await project();
    await corrupt(file);

    const cache = await DiskStructuralCache.open(dir);
    expect(cache.stats().loadStatus).toBe(status);
    expect(cache.stats().entries).toBe(0);
    const cold = analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, cache);
    expect(cold).toEqual(analyzeFileStructure("src/a.ts", TS_SOURCE));
    await cache.flush();

    const recovered = await DiskStructuralCache.open(dir);
    expect(recovered.stats().loadStatus).toBe("warm");
    expect(recovered.get(key("src/a.ts", TS_SOURCE))).toEqual(cold);
  });

  it("ignores a cache file larger than maxFileBytes without reading it as valid", async () => {
    const { dir, file } = await project();
    await validFile(file);
    const size = (await fsp.stat(file)).size;
    const cache = await DiskStructuralCache.open(dir, { maxFileBytes: size - 1 });
    expect(cache.stats().loadStatus).toBe("oversize");
    expect(cache.stats().entries).toBe(0);
  });

  it("keeps the written file within maxFileBytes, retaining the most recent entries", async () => {
    const { dir, file } = await project();
    const sources = Array.from({ length: 12 }, (_, i) => [`src/f${i}.ts`, `export function f${i}(): number {\n  return ${i};\n}\n`] as const);
    const oneEntry = JSON.stringify(analyzeFileStructure(sources[0]![0], sources[0]![1])).length;
    const limit = oneEntry * 4 + 400;
    const cache = await DiskStructuralCache.open(dir, { maxFileBytes: limit });
    for (const [rel, source] of sources) {
      analyzeFileStructureCached(rel, source, {}, cache);
    }
    await cache.flush();
    expect((await fsp.stat(file)).size).toBeLessThanOrEqual(limit);

    const reopened = await DiskStructuralCache.open(dir, { maxFileBytes: limit });
    expect(reopened.stats().loadStatus).toBe("warm");
    const kept = sources.filter(([rel, source]) => reopened.get(key(rel, source)) !== undefined).map(([rel]) => rel);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(12);
    expect(kept).toContain("src/f11.ts");
    expect(kept).not.toContain("src/f0.ts");
  });

  it("clear() removes the file and the in-memory entries", async () => {
    const { dir, file } = await project();
    const cache = await DiskStructuralCache.open(dir);
    analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, cache);
    await cache.flush();
    expect(fs.existsSync(file)).toBe(true);
    await cache.clear();
    expect(fs.existsSync(file)).toBe(false);
    expect(cache.get(key("src/a.ts", TS_SOURCE))).toBeUndefined();
    expect(cache.stats().entries).toBe(0);
    await expect(cache.clear()).resolves.toBeUndefined();
  });

  it("refuses to write through a symlinked state directory", async () => {
    const outside = await makeTempDir("memolog-scache-outside-");
    dirs.push(outside);
    const dir = await makeTempDir("memolog-scache-link-");
    dirs.push(dir);
    await fsp.symlink(outside, path.join(dir, ".memo-log"));
    const cache = await DiskStructuralCache.open(dir);
    analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, cache);
    await expect(cache.flush()).resolves.toBeUndefined();
    expect(await fsp.readdir(outside)).toEqual([]);
    expect(cache.stats().writeStatus).toBe("disabled");
  });

  it("refuses to read or write through a symlinked cache file", async () => {
    const { dir, file } = await project();
    const outside = await makeTempDir("memolog-scache-target-");
    dirs.push(outside);
    const target = path.join(outside, "victim.json");
    await fsp.writeFile(target, "original", "utf8");
    await fsp.symlink(target, file);
    const cache = await DiskStructuralCache.open(dir);
    analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, cache);
    await cache.flush();
    expect(await fsp.readFile(target, "utf8")).toBe("original");
    expect(cache.stats().writeStatus).toBe("disabled");
  });

  it("leaves no temporary files behind", async () => {
    const { dir } = await project();
    const cache = await DiskStructuralCache.open(dir);
    for (let i = 0; i < 3; i += 1) {
      analyzeFileStructureCached(`src/f${i}.ts`, `export const v${i} = ${i};\n`, {}, cache);
      await cache.flush();
    }
    expect(await fsp.readdir(path.join(dir, ".memo-log"))).toEqual(["structural-cache.json"]);
  });
});

describe("snapshot loaders and context core with a cache", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  async function reviewProject(fixture: FixtureName = "ts-auth"): Promise<string> {
    const created = await createFixtureWorkspace(fixture, "base");
    dirs.push(created.dir);
    await applyAfter(created.dir, fixture);
    return created.dir;
  }

  const SCOPE = { excludes: [".memo-log"], maxDepth: 64, maxFileSizeBytes: 2 * 1024 * 1024, timeoutMs: 30_000 };

  it("loadCurrentSnapshot without a cache never writes, and with a memory cache is cold/warm identical", async () => {
    const dir = await reviewProject();
    const root = await resolveSecureRoot(dir);
    const before = await hashTree(dir);
    const plain = await loadCurrentSnapshot(root, SCOPE);
    expect(await hashTree(dir)).toEqual(before);

    const cache = new MemoryStructuralCache();
    const cold = await loadCurrentSnapshot(root, SCOPE, {}, cache);
    const analyzed = cold.files.size;
    expect(cache.stats()).toMatchObject({ misses: analyzed, hits: 0, entries: analyzed });
    const warm = await loadCurrentSnapshot(root, SCOPE, {}, cache);
    expect(cache.stats().hits).toBe(analyzed);
    for (const snapshot of [cold, warm]) {
      expect(snapshot.digest).toBe(plain.digest);
      expect([...snapshot.files.keys()]).toEqual([...plain.files.keys()]);
      for (const [rel, file] of plain.files) {
        expect(snapshot.files.get(rel)!.analysis, rel).toEqual(file.analysis);
      }
    }
    expect(await hashTree(dir)).toEqual(before);
    expect(fs.existsSync(path.join(dir, ".memo-log", "structural-cache.json"))).toBe(false);
  });

  it("loadBaselineSnapshot accepts a cache and returns identical analyses", async () => {
    const dir = await reviewProject("py-auth");
    const loaded = await loadBaseline(dir, "base");
    const plain = await loadBaselineSnapshot(loaded);
    const cache = new MemoryStructuralCache();
    const cold = await loadBaselineSnapshot(loaded, {}, cache);
    const warm = await loadBaselineSnapshot(loaded, {}, cache);
    expect(cache.stats().hits).toBe(plain.files.size);
    for (const snapshot of [cold, warm]) {
      expect(snapshot.digest).toBe(plain.digest);
      for (const [rel, file] of plain.files) {
        expect(snapshot.files.get(rel)!.analysis, rel).toEqual(file.analysis);
      }
    }
  });

  it("produces the same result JSON (apart from meta) with and without a cache, cold and warm", async () => {
    const dir = await reviewProject();
    const task = "Review changes to login token refresh and session validation";
    const plain = await buildTaskContext({ targetDir: dir, task, baselineName: "base" });
    const cache = new MemoryStructuralCache();
    const cold = await buildTaskContext({ targetDir: dir, task, baselineName: "base", cache });
    const warm = await buildTaskContext({ targetDir: dir, task, baselineName: "base", cache });
    expect(withoutMeta(cold)).toEqual(withoutMeta(plain));
    expect(withoutMeta(warm)).toEqual(withoutMeta(plain));
    expect(cache.stats().hits).toBeGreaterThan(0);
    expect(cache.stats().entries).toBeGreaterThan(0);
  });

  it("reviewChanges forwards the cache", async () => {
    const dir = await reviewProject();
    const cache = new MemoryStructuralCache();
    await reviewChanges({ targetDir: dir, baselineName: "base", cache });
    expect(cache.stats().sets).toBeGreaterThan(0);
  });

  it("a memory cache never touches the disk, not even .memo-log", async () => {
    const dir = await makeTempDir("memolog-scache-mem-");
    dirs.push(dir);
    await copyTree(fixtureDir("ts-auth", "after"), dir);
    const before = await hashTree(dir);
    const cache = new MemoryStructuralCache();
    await buildTaskContext({ targetDir: dir, task: "session refresh", cache });
    await buildTaskContext({ targetDir: dir, task: "session refresh", cache });
    expect(await hashTree(dir)).toEqual(before);
    expect(fs.existsSync(path.join(dir, ".memo-log"))).toBe(false);
  });

  it("with a disk cache never changes the baseline, its digest, or the workspace digest", async () => {
    const dir = await reviewProject();
    const [baselineBefore] = await listBaselines(dir);
    const baselineTree = await hashTree(path.join(dir, ".memo-log", "baselines"));
    const task = "Review changes to login token refresh";
    const plain = await buildTaskContext({ targetDir: dir, task, baselineName: "base" });

    const cold = await buildTaskContext({
      targetDir: dir,
      task,
      baselineName: "base",
      cache: await DiskStructuralCache.open(dir),
    });
    expect(fs.existsSync(path.join(dir, ".memo-log", "structural-cache.json"))).toBe(true);
    const warm = await buildTaskContext({
      targetDir: dir,
      task,
      baselineName: "base",
      cache: await DiskStructuralCache.open(dir),
    });

    // The only difference a disk cache makes to the payload is the explicit "unverified" warning.
    const withoutCacheWarning = (r: TaskContextResultV1) => ({
      ...withoutMeta(r),
      warnings: r.warnings.filter((w) => !w.startsWith("DISK_CACHE_UNVERIFIED")),
      budget: undefined,
    });
    for (const result of [cold, warm]) {
      expect(result.warnings.filter((w) => w.startsWith("DISK_CACHE_UNVERIFIED"))).toHaveLength(1);
      expect(withoutCacheWarning(result)).toEqual(withoutCacheWarning(plain));
    }
    expect(warm.snapshotIdentity.baselineManifestDigest).toBe(baselineBefore!.manifestDigest);
    expect(warm.snapshotIdentity.currentWorkspaceDigest).toBe(plain.snapshotIdentity.currentWorkspaceDigest);
    const [baselineAfter] = await listBaselines(dir);
    expect(baselineAfter!.manifestDigest).toBe(baselineBefore!.manifestDigest);
    expect(await hashTree(path.join(dir, ".memo-log", "baselines"))).toEqual(baselineTree);
  });

  it("keeps .memo-log/structural-cache.json out of scans and new baselines", async () => {
    const dir = await reviewProject();
    await buildTaskContext({
      targetDir: dir,
      task: "session",
      baselineName: "base",
      cache: await DiskStructuralCache.open(dir),
    });
    expect(fs.existsSync(path.join(dir, ".memo-log", "structural-cache.json"))).toBe(true);

    const second = await createBaseline({ targetDir: dir, name: "second" });
    expect(second.manifest.files.filter((f) => f.path.startsWith(".memo-log"))).toEqual([]);
    expect(second.manifest.skipped.filter((f) => f.path.startsWith(".memo-log"))).toEqual([]);

    const root = await resolveSecureRoot(dir);
    for (const loaded of [undefined, await loadBaseline(dir, "base")]) {
      const scope = resolveWorkspaceScope({ rootDir: root, baseline: loaded }).scope;
      const snapshot = await loadCurrentSnapshot(root, scope);
      const paths = [...snapshot.files.keys(), ...snapshot.skipped.map((s) => s.path)];
      expect(paths.filter((p) => p.startsWith(".memo-log"))).toEqual([]);
    }
  });
});

describe("CLI cache flag (opt-in)", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  async function baselineProject(): Promise<string> {
    const dir = await makeTempDir("memolog-scache-cli-");
    dirs.push(dir);
    await copyTree(fixtureDir("ts-auth", "before"), dir);
    expect((await runCliCaptured(["baseline", dir, "--name", "pre"])).code).toBe(0);
    await applyAfter(dir, "ts-auth");
    return dir;
  }

  const cacheFile = (dir: string): string => path.join(dir, ".memo-log", "structural-cache.json");
  const parse = (run: { stdout: string }) => JSON.parse(run.stdout) as TaskContextResultV1;

  it("review does not read or write the disk cache by default", async () => {
    const dir = await baselineProject();
    const run = await runCliCaptured(["review", "Review login token refresh", "--dir", dir, "-b", "pre", "--format", "json"]);
    expect(run.code).toBe(0);
    expect(fs.existsSync(cacheFile(dir))).toBe(false);
    expect(parse(run).warnings.some((w) => w.startsWith("DISK_CACHE"))).toBe(false);
  });

  it("--cache opts in, warns that cached analyses are unverified, and gives the same findings as no cache", async () => {
    const dir = await baselineProject();
    const args = ["review", "Review login token refresh", "--dir", dir, "-b", "pre", "--format", "json"];
    const plain = await runCliCaptured(args);
    const cold = await runCliCaptured([...args, "--cache"]);
    expect(cold.code).toBe(0);
    expect(fs.existsSync(cacheFile(dir))).toBe(true);
    const warm = await runCliCaptured([...args, "--cache"]);
    expect(warm.code).toBe(0);
    for (const run of [cold, warm]) {
      const result = parse(run);
      expect(result.warnings.filter((w) => w.startsWith("DISK_CACHE_UNVERIFIED"))).toHaveLength(1);
      expect(result.findings).toEqual(parse(plain).findings);
      expect(result.selected).toEqual(parse(plain).selected);
    }
    expect(cold.stderr).toBe("");
  });

  it("context honors --cache the same way", async () => {
    const dir = await baselineProject();
    const base = ["context", "session refresh", "--dir", dir, "-f", "json"];
    const off = await runCliCaptured(base);
    expect(off.code).toBe(0);
    expect(fs.existsSync(cacheFile(dir))).toBe(false);
    const on = await runCliCaptured([...base, "--cache"]);
    expect(on.code).toBe(0);
    expect(fs.existsSync(cacheFile(dir))).toBe(true);
    expect(parse(on).warnings.some((w) => w.startsWith("DISK_CACHE_UNVERIFIED"))).toBe(true);
    expect(parse(on).selected).toEqual(parse(off).selected);
  });

  it("does not create .memo-log when --cache runs in a project that has none", async () => {
    const dir = await makeTempDir("memolog-scache-fresh-");
    dirs.push(dir);
    await copyTree(fixtureDir("ts-auth", "after"), dir);
    const run = await runCliCaptured(["context", "session refresh", "--dir", dir, "--cache"]);
    expect(run.code).toBe(0);
    expect(fs.existsSync(path.join(dir, ".memo-log"))).toBe(false);
  });

  it("survives a corrupt cache file", async () => {
    const dir = await baselineProject();
    await fsp.writeFile(cacheFile(dir), "{ definitely not json", "utf8");
    const run = await runCliCaptured(["review", "Review login token refresh", "--dir", dir, "-b", "pre", "-f", "json", "--cache"]);
    expect(run.code).toBe(0);
    expect(parse(run).findings.length).toBeGreaterThan(0);
    const repaired = JSON.parse(await fsp.readFile(cacheFile(dir), "utf8")) as { cacheSchemaVersion: number };
    expect(repaired.cacheSchemaVersion).toBe(STRUCTURAL_CACHE_SCHEMA_VERSION);
  });

  it("no longer accepts --no-cache (no compatibility shim)", async () => {
    const dir = await baselineProject();
    const run = await runCliCaptured(["review", "x", "--dir", dir, "-b", "pre", "--no-cache"]);
    expect(run.code).not.toBe(0);
    expect(run.stdout).toBe("");
    expect(run.stderr).toMatch(/unknown option/i);
  });
});

describe("a poisoned disk cache cannot rewrite a pinned review (D1)", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  const TASK = "Review changes to login token refresh and session validation";

  async function seeded() {
    const created = await createFixtureWorkspace("ts-auth", "base");
    dirs.push(created.dir);
    await applyAfter(created.dir, "ts-auth");
    const dir = created.dir;
    const digest = created.baseline.manifest.manifestDigest;
    const honest = await buildTaskContext({ targetDir: dir, task: TASK, baselineName: "base" });
    // Seed the cache with genuine analyses, then forge the baseline file's entry: same path and
    // content hash (so the integrity check on the entry passes), symbols copied from the "after" file.
    const seed = await DiskStructuralCache.open(dir);
    await buildTaskContext({ targetDir: dir, task: TASK, baselineName: "base", cache: seed });
    const file = path.join(dir, ".memo-log", "structural-cache.json");
    const doc = JSON.parse(await fsp.readFile(file, "utf8")) as {
      entries: Array<{ key: string; analysis: { path: string; symbols: Array<{ name: string; params: string[] }>; imports: unknown[] } }>;
    };
    const sessions = doc.entries.filter((e) => e.analysis.path === "src/auth/session.ts");
    const before = sessions.find((e) => e.analysis.symbols.find((x) => x.name === "refreshSession")?.params.length === 2)!;
    const after = sessions.find((e) => e.analysis.symbols.find((x) => x.name === "refreshSession")?.params.length === 3)!;
    expect(before).toBeDefined();
    expect(after).toBeDefined();
    before.analysis.symbols = after.analysis.symbols;
    before.analysis.imports = after.analysis.imports;
    await fsp.writeFile(file, JSON.stringify(doc), "utf8");
    return { dir, digest, honest };
  }

  const refreshKinds = (r: TaskContextResultV1): string[] =>
    r.findings.filter((f) => f.symbol === "refreshSession" && f.path === "src/auth/session.ts").map((f) => f.kind);

  it("ignores the disk cache for baseline and workspace analysis when expectDigest is set, and says so", async () => {
    const { dir, digest, honest } = await seeded();
    expect(refreshKinds(honest)).toContain("signature_changed");
    const cache = await DiskStructuralCache.open(dir);
    const pinned = await buildTaskContext({ targetDir: dir, task: TASK, baselineName: "base", expectDigest: digest, cache });
    expect(pinned.findings).toEqual(honest.findings);
    expect(refreshKinds(pinned)).toContain("signature_changed");
    expect(pinned.warnings.filter((w) => w.startsWith("DISK_CACHE_IGNORED_WITH_PIN"))).toHaveLength(1);
    expect(pinned.warnings.some((w) => w.startsWith("DISK_CACHE_UNVERIFIED"))).toBe(false);
    expect(cache.stats()).toMatchObject({ hits: 0, misses: 0, sets: 0 });
  });

  it("warns DISK_CACHE_UNVERIFIED whenever a disk cache is used without a pin (the poison is real)", async () => {
    const { dir, honest } = await seeded();
    const unpinned = await buildTaskContext({
      targetDir: dir,
      task: TASK,
      baselineName: "base",
      cache: await DiskStructuralCache.open(dir),
    });
    expect(unpinned.warnings.filter((w) => w.startsWith("DISK_CACHE_UNVERIFIED"))).toHaveLength(1);
    expect(unpinned.warnings.some((w) => w.startsWith("DISK_CACHE_IGNORED_WITH_PIN"))).toBe(false);
    expect(refreshKinds(unpinned)).not.toContain("signature_changed");
    expect(refreshKinds(honest)).toContain("signature_changed");
  });

  it("still uses a memory cache under a pin, without any disk-cache warning", async () => {
    const { dir, digest, honest } = await seeded();
    const cache = new MemoryStructuralCache();
    const pinned = await buildTaskContext({ targetDir: dir, task: TASK, baselineName: "base", expectDigest: digest, cache });
    expect(pinned.findings).toEqual(honest.findings);
    expect(cache.stats().sets).toBeGreaterThan(0);
    expect(pinned.warnings.some((w) => w.startsWith("DISK_CACHE"))).toBe(false);
  });

  it("adds no cache warning when no cache is supplied, and reviewChanges forwards both cases", async () => {
    const { dir, digest, honest } = await seeded();
    const none = await buildTaskContext({ targetDir: dir, task: TASK, baselineName: "base" });
    expect(none.warnings.some((w) => w.startsWith("DISK_CACHE"))).toBe(false);
    const pinned = await reviewChanges({
      targetDir: dir,
      task: TASK,
      baselineName: "base",
      expectDigest: digest,
      cache: await DiskStructuralCache.open(dir),
    });
    expect(pinned.findings).toEqual(honest.findings);
    expect(pinned.warnings.some((w) => w.startsWith("DISK_CACHE_IGNORED_WITH_PIN"))).toBe(true);
  });

  it("the CLI ignores the poisoned cache under --expect-digest even with --cache", async () => {
    const { dir, digest, honest } = await seeded();
    const args = ["review", TASK, "--dir", dir, "-b", "base", "-f", "json", "--cache"];
    const pinned = await runCliCaptured([...args, "--expect-digest", digest]);
    expect(pinned.code).toBe(0);
    const result = JSON.parse(pinned.stdout) as TaskContextResultV1;
    expect(result.findings).toEqual(honest.findings);
    expect(result.warnings.some((w) => w.startsWith("DISK_CACHE_IGNORED_WITH_PIN"))).toBe(true);
    const unpinned = JSON.parse((await runCliCaptured(args)).stdout) as TaskContextResultV1;
    expect(unpinned.warnings.some((w) => w.startsWith("DISK_CACHE_UNVERIFIED"))).toBe(true);
  });
});

describe("DiskStructuralCache special files and atomic writes (D2, M14)", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  async function project(): Promise<{ dir: string; file: string }> {
    const dir = await makeTempDir("memolog-scache-special-");
    dirs.push(dir);
    await fsp.mkdir(path.join(dir, ".memo-log"));
    return { dir, file: path.join(dir, ".memo-log", "structural-cache.json") };
  }

  /** Races `work` against a timer and unblocks a reader stuck in open(2) on the FIFO so nothing leaks. */
  async function withHangGuard<T>(fifo: string | undefined, work: Promise<T>, ms = 4000): Promise<T | "TIMED_OUT"> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"TIMED_OUT">((resolve) => {
      timer = setTimeout(() => resolve("TIMED_OUT"), ms);
    });
    const outcome = await Promise.race([work, timeout]);
    clearTimeout(timer);
    if (outcome === "TIMED_OUT" && fifo !== undefined) {
      try {
        fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
      } catch {
        // no blocked reader to release
      }
    }
    return outcome;
  }

  const hasMkfifo = process.platform !== "win32";

  it.skipIf(!hasMkfifo)("treats a FIFO at the cache path as unusable without hanging, and never replaces it", async () => {
    const { dir, file } = await project();
    execFileSync("mkfifo", [file]);
    const opened = await withHangGuard(file, DiskStructuralCache.open(dir));
    expect(opened).not.toBe("TIMED_OUT");
    const cache = opened as DiskStructuralCache;
    expect(cache.stats().loadStatus).toBe("not_regular");
    expect(cache.stats().entries).toBe(0);
    const cold = analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, cache);
    expect(cold).toEqual(analyzeFileStructure("src/a.ts", TS_SOURCE));
    expect(await withHangGuard(undefined, cache.flush())).not.toBe("TIMED_OUT");
    expect(cache.stats().writeStatus).toBe("disabled");
    expect((await fsp.lstat(file)).isFIFO()).toBe(true);
    await expect(withHangGuard(file, cache.clear())).resolves.not.toBe("TIMED_OUT");
  }, 15_000);

  it("treats a directory at the cache path as unusable and leaves it alone", async () => {
    const { dir, file } = await project();
    await fsp.mkdir(file);
    const cache = await DiskStructuralCache.open(dir);
    expect(cache.stats().loadStatus).toBe("not_regular");
    analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, cache);
    await cache.flush();
    expect(cache.stats().writeStatus).toBe("disabled");
    expect((await fsp.lstat(file)).isDirectory()).toBe(true);
  });

  it("does not follow a symlink swapped in after the cache was opened", async () => {
    const { dir, file } = await project();
    const first = await DiskStructuralCache.open(dir);
    analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, first);
    await first.flush();

    const second = await DiskStructuralCache.open(dir);
    expect(second.stats().loadStatus).toBe("warm");
    const outside = await makeTempDir("memolog-scache-swap-");
    dirs.push(outside);
    const victim = path.join(outside, "victim.json");
    await fsp.writeFile(victim, "original", "utf8");
    await fsp.rm(file);
    await fsp.symlink(victim, file);

    analyzeFileStructureCached("src/b.ts", "export const b = 1;\n", {}, second);
    await second.flush();
    expect(await fsp.readFile(victim, "utf8")).toBe("original");
    expect(second.stats().writeStatus).toBe("disabled");
    expect((await fsp.lstat(file)).isSymbolicLink()).toBe(true);
  });

  it("writes to a temp file in the cache directory and renames it onto the target", async () => {
    const { dir, file } = await project();
    const calls: Array<{ op: "writeFile" | "rename"; args: unknown[] }> = [];
    const realWrite = fsp.writeFile.bind(fsp);
    const realRename = fsp.rename.bind(fsp);
    const writeSpy = vi.spyOn(fsp, "writeFile").mockImplementation(async (...args: Parameters<typeof fsp.writeFile>) => {
      calls.push({ op: "writeFile", args });
      expect(fs.existsSync(file)).toBe(false); // the target is not touched while the temp file is written
      return realWrite(...args);
    });
    const renameSpy = vi.spyOn(fsp, "rename").mockImplementation(async (...args: Parameters<typeof fsp.rename>) => {
      calls.push({ op: "rename", args });
      return realRename(...args);
    });
    try {
      const cache = await DiskStructuralCache.open(dir);
      analyzeFileStructureCached("src/a.ts", TS_SOURCE, {}, cache);
      await cache.flush();
      expect(cache.stats().writeStatus).toBe("written");
    } finally {
      writeSpy.mockRestore();
      renameSpy.mockRestore();
    }
    const real = await fsp.realpath(path.dirname(file));
    expect(calls.map((c) => c.op)).toEqual(["writeFile", "rename"]);
    const [tmpPath, , options] = calls[0]!.args as [string, string, { flag?: string }];
    expect(path.dirname(await fsp.realpath(path.dirname(tmpPath)))).toBe(path.dirname(real));
    expect(path.basename(tmpPath)).toMatch(/^\.structural-cache\..+\.tmp$/);
    expect(tmpPath).not.toBe(file);
    expect(options.flag).toBe("wx");
    const [renameFrom, renameTo] = calls[1]!.args as [string, string];
    expect(renameFrom).toBe(tmpPath);
    expect(path.basename(renameTo)).toBe("structural-cache.json");
    expect(path.dirname(renameTo)).toBe(path.dirname(tmpPath));
    expect(fs.existsSync(tmpPath)).toBe(false);
    expect(JSON.parse(await fsp.readFile(file, "utf8")).entries).toHaveLength(1);
  });
});

describe("MemoryStructuralCache oversize entries (M16)", () => {
  const analysisFor = (name: string) => analyzeFileStructure(`src/${name}.ts`, `export function ${name}() {\n  return 1;\n}\n`);

  it("refuses an oversize entry without evicting anything that fits", () => {
    const one = JSON.stringify(analysisFor("a")).length;
    const cache = new MemoryStructuralCache({ maxBytes: one + 20 });
    cache.set("a", analysisFor("a"));
    const big = analyzeFileStructure("src/big.ts", Array.from({ length: 60 }, (_, i) => `export function big${i}() {\n  return ${i};\n}\n`).join("\n"));
    expect(JSON.stringify(big).length).toBeGreaterThan(one + 20);
    cache.set("big", big);
    expect(cache.get("a")).toEqual(analysisFor("a"));
    expect(cache.get("big")).toBeUndefined();
    expect(cache.stats()).toMatchObject({ entries: 1, evictions: 0 });
  });

  it("drops the stale value when a key is re-set to an oversize entry", () => {
    const one = JSON.stringify(analysisFor("a")).length;
    const cache = new MemoryStructuralCache({ maxBytes: one + 20 });
    cache.set("k", analysisFor("a"));
    const big = analyzeFileStructure("src/big.ts", Array.from({ length: 60 }, (_, i) => `export function big${i}() {\n  return ${i};\n}\n`).join("\n"));
    cache.set("k", big);
    expect(cache.get("k")).toBeUndefined();
    expect(cache.stats().bytes).toBe(0);
  });
});
