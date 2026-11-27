import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveSafeWritePath } from "../src/security/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("resolveSafeWritePath", () => {
  it("accepts a new file nested inside the project root", async () => {
    const root = await makeTempDir("memolog-write-ok-");
    const resolved = await resolveSafeWritePath(root, "src/nested/new.ts");
    expect(resolved).toBe(path.join(root, "src", "nested", "new.ts"));
  });

  it("rejects parent traversal and absolute paths outside the root", async () => {
    const root = await makeTempDir("memolog-write-escape-");
    const outside = await makeTempDir("memolog-write-outside-");

    await expect(resolveSafeWritePath(root, "../escape.json")).rejects.toThrow(
      /escapes|traversal|outside/i,
    );
    await expect(resolveSafeWritePath(root, "sub/../inside.json")).rejects.toThrow(
      /traversal/i,
    );
    await expect(
      resolveSafeWritePath(root, path.join(outside, "escape.json")),
    ).rejects.toThrow(/escapes|traversal|outside/i);
  });

  it("rejects a missing root instead of checking only a lexical path", async () => {
    const root = path.join(await makeTempDir("memolog-write-no-root-"), "missing");
    await expect(resolveSafeWritePath(root, "out.json")).rejects.toThrow(/root.*not readable/i);
  });

  it("rejects writing through a symlinked directory", async () => {
    const root = await makeTempDir("memolog-write-symdir-");
    const outside = await makeTempDir("memolog-write-symdir-out-");
    await fs.symlink(outside, path.join(root, ".memo-log"));

    await expect(
      resolveSafeWritePath(root, ".memo-log/baselines/candidate"),
    ).rejects.toThrow(/symlink|escape/i);
  });

  it("rejects overwriting a symlinked file", async () => {
    const root = await makeTempDir("memolog-write-symfile-");
    const outside = await makeTempDir("memolog-write-symfile-out-");
    const target = path.join(outside, "target.md");
    await fs.writeFile(target, "outside\n", "utf8");
    await fs.symlink(target, path.join(root, "MEMO_LOG.md"));

    await expect(resolveSafeWritePath(root, "MEMO_LOG.md")).rejects.toThrow(/symlink/i);
  });
});
