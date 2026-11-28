import { spawnSync } from "node:child_process";
import fsp from "node:fs/promises";
import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import type { CreateBaselineResult } from "../../src/engine/baseline.js";
import { applyAfter, createFixtureWorkspace } from "./reviewFixtures.js";

export interface ReviewWorkspace {
  dir: string;
  baseline: CreateBaselineResult;
}

/** ts-auth fixture: baseline "base" captured from `before/`, then the agent's `after/` edits applied. */
export async function makeReviewWorkspace(): Promise<ReviewWorkspace> {
  const { dir, baseline } = await createFixtureWorkspace("ts-auth", "base");
  await applyAfter(dir, "ts-auth");
  return { dir: await fsp.realpath(dir), baseline };
}

export async function makeEmptyDir(prefix: string): Promise<string> {
  return fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
}

export interface TreeEntry {
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mtimeMs: number;
  sha256: string | null;
}

/** Every entry under `root` (dot-directories such as .memo-log included): type, size, mtime, content hash. */
export async function snapshotTree(root: string): Promise<Record<string, TreeEntry>> {
  const result: Record<string, TreeEntry> = {};
  const visit = async (rel: string): Promise<void> => {
    const abs = rel === "" ? root : path.join(root, rel);
    const stat = await fsp.lstat(abs);
    const type = stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other";
    result[rel === "" ? "." : rel] = {
      type,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      sha256: type === "file" ? createHash("sha256").update(await fsp.readFile(abs)).digest("hex") : null,
    };
    if (type === "dir") {
      for (const name of (await fsp.readdir(abs)).sort()) {
        await visit(rel === "" ? name : `${rel}/${name}`);
      }
    }
  };
  await visit("");
  return result;
}

/** Strips the two volatile fields so two results for the same inputs compare equal. */
export function withoutMeta<T extends { meta?: unknown }>(value: T): Omit<T, "meta"> {
  const { meta: _meta, ...rest } = value;
  return rest;
}

export function newestMtimeMs(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestMtimeMs(full) : statSync(full).mtimeMs);
  }
  return newest;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DIST_MCP = path.join(REPO_ROOT, "dist", "mcp.js");
export const DIST_CLI = path.join(REPO_ROOT, "dist", "index.js");
const BUILD_LOCK = path.join(os.tmpdir(), "memolog-test-build.lock");

function distIsStale(): boolean {
  if (!existsSync(DIST_MCP) || !existsSync(DIST_CLI)) {
    return true;
  }
  const builtAt = Math.min(statSync(DIST_MCP).mtimeMs, statSync(DIST_CLI).mtimeMs);
  const sources = Math.max(
    newestMtimeMs(path.join(REPO_ROOT, "src")),
    statSync(path.join(REPO_ROOT, "package.json")).mtimeMs,
    statSync(path.join(REPO_ROOT, "tsup.config.ts")).mtimeMs,
  );
  return sources > builtAt;
}

/**
 * The stdio and process-level tests run the COMPILED server (dist/mcp.js). Rebuilds when dist is
 * missing or older than any source file. A lock directory keeps parallel test files from running
 * two builds at once (`tsup` cleans dist first).
 */
export async function ensureBuilt(): Promise<void> {
  const deadline = Date.now() + 240_000;
  for (;;) {
    if (!distIsStale()) {
      return;
    }
    try {
      await fsp.mkdir(BUILD_LOCK);
    } catch {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for another process to finish building dist/ (lock: ${BUILD_LOCK}).`);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      continue;
    }
    try {
      if (distIsStale()) {
        const build = spawnSync("npm", ["run", "build"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 200_000 });
        if (build.status !== 0 || distIsStale()) {
          throw new Error(
            `dist/mcp.js is missing or stale and \`npm run build\` failed (exit ${String(build.status)}). ` +
              `Run \`npm run build\` and inspect its output.\n${build.stdout}\n${build.stderr}`,
          );
        }
      }
    } finally {
      await fsp.rm(BUILD_LOCK, { recursive: true, force: true });
    }
    return;
  }
}
