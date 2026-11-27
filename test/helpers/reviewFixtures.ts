import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createBaseline, type CreateBaselineResult } from "../../src/engine/baseline.js";

export const FIXTURES_ROOT = path.resolve("test/fixtures/day1-review");

export type FixtureName = "ts-auth" | "py-auth";

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function makeTempDir(prefix: string): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function listFiles(root: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  const entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true });
  for (const entry of entries) {
    const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...(await listFiles(root, childRel)));
    } else if (entry.isFile()) {
      out.push(childRel);
    }
  }
  return out.sort();
}

export async function copyTree(src: string, dest: string): Promise<void> {
  for (const rel of await listFiles(src)) {
    const target = path.join(dest, rel);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.copyFile(path.join(src, rel), target);
  }
}

export function fixtureDir(fixture: FixtureName, side: "before" | "after"): string {
  return path.join(FIXTURES_ROOT, fixture, side);
}

export async function readFixtureFile(
  fixture: FixtureName,
  side: "before" | "after",
  rel: string,
): Promise<string> {
  return fsp.readFile(path.join(fixtureDir(fixture, side), rel), "utf8");
}

/** Text of 1-based inclusive lines, joined with "\n" (the evidence hash input). */
export function lineRangeText(content: string, startLine: number, endLine: number): string {
  return content.split(/\r\n|\n|\r/).slice(startLine - 1, endLine).join("\n");
}

/** Copies `before/` into a fresh temp dir and captures a baseline from it. */
export async function createFixtureWorkspace(
  fixture: FixtureName,
  baselineName = "base",
): Promise<{ dir: string; baseline: CreateBaselineResult }> {
  const dir = await makeTempDir(`memolog-${fixture}-`);
  await copyTree(fixtureDir(fixture, "before"), dir);
  const baseline = await createBaseline({ targetDir: dir, name: baselineName });
  return { dir, baseline };
}

/** Simulates agent edits: deletes files absent from `after/`, then overwrites with `after/`. */
export async function applyAfter(dir: string, fixture: FixtureName): Promise<void> {
  const before = await listFiles(fixtureDir(fixture, "before"));
  const after = new Set(await listFiles(fixtureDir(fixture, "after")));
  for (const rel of before) {
    if (!after.has(rel)) {
      await fsp.rm(path.join(dir, rel), { force: true });
    }
  }
  await copyTree(fixtureDir(fixture, "after"), dir);
}

export async function writeProjectFiles(dir: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, content, "utf8");
  }
}

/** Hashes every file under `root` (relative path -> sha256) to detect any mutation. */
export async function hashTree(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const rel of await listFiles(root)) {
    result[rel] = sha256(await fsp.readFile(path.join(root, rel), "utf8"));
  }
  return result;
}
