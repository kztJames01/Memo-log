import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli/runCli.js";
import { createBaseline } from "../src/engine/baseline.js";
import { createDefaultConfig } from "../src/engine/init.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("output containment for scan and audit", () => {
  it("scan refuses a symlinked state directory before persisting any state", async () => {
    const root = await makeTempDir("memolog-scan-state-");
    const outside = await makeTempDir("memolog-scan-state-out-");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.writeFile(path.join(root, "src", "a.ts"), "export const a = 1;\n");
    await fs.symlink(outside, path.join(root, ".memo-log"));

    expect(await runCli(["scan", root, "--format", "json"])).not.toBe(0);
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it("scan --out refuses to write outside the project root", async () => {
    const root = await makeTempDir("memolog-scan-out-");
    const outside = await makeTempDir("memolog-scan-outside-");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.writeFile(path.join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");

    const escaped = path.join(outside, "pwned.json");
    const exitCode = await runCli(["scan", root, "--format", "json", "--out", escaped]);

    expect(exitCode).not.toBe(0);
    await expect(fs.access(escaped)).rejects.toThrow();
  });

  it("scan --out refuses a parent-traversal target", async () => {
    const root = await makeTempDir("memolog-scan-traversal-");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.writeFile(path.join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");

    const exitCode = await runCli(["scan", root, "--format", "json", "--out", "../escape.json"]);

    expect(exitCode).not.toBe(0);
  });

  it("scan --out refuses a symlinked output directory", async () => {
    const root = await makeTempDir("memolog-scan-out-symlink-");
    const outside = await makeTempDir("memolog-scan-out-symlink-dest-");
    await fs.mkdir(path.join(root, "src"));
    await fs.writeFile(path.join(root, "src", "a.ts"), "export const a = 1;\n");
    await fs.symlink(outside, path.join(root, "results"));

    expect(
      await runCli(["scan", root, "--format", "json", "--out", "results/pwned.json"]),
    ).not.toBe(0);
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it("audit --out refuses to write outside the project root", async () => {
    const root = await makeTempDir("memolog-audit-out-");
    const outside = await makeTempDir("memolog-audit-outside-");
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.writeFile(path.join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
    await runCli(["scan", root, "--format", "json"]);

    const escaped = path.join(outside, "audit.json");
    const exitCode = await runCli(["audit", root, "--out", escaped]);

    expect(exitCode).not.toBe(0);
    await expect(fs.access(escaped)).rejects.toThrow();
  });

  it("audit --out refuses a symlinked output directory", async () => {
    const root = await makeTempDir("memolog-audit-out-symlink-");
    const outside = await makeTempDir("memolog-audit-out-symlink-dest-");
    await fs.symlink(outside, path.join(root, "results"));

    expect(
      await runCli(["audit", root, "--out", "results/pwned.json"]),
    ).not.toBe(0);
    expect(await fs.readdir(outside)).toEqual([]);
  });
});

describe("baseline and init write containment", () => {
  it("createBaseline refuses a symlinked .memo-log instead of writing outside", async () => {
    const root = await makeTempDir("memolog-baseline-symlink-");
    const outside = await makeTempDir("memolog-baseline-symlink-out-");
    await fs.writeFile(path.join(root, "a.ts"), "export const a = 1;\n", "utf8");
    await fs.symlink(outside, path.join(root, ".memo-log"));

    await expect(createBaseline({ targetDir: root, name: "escape" })).rejects.toThrow(
      /symlink|escape/i,
    );
    await expect(fs.access(path.join(outside, "baselines"))).rejects.toThrow();
  });

  it("init refuses to overwrite a symlinked config file", async () => {
    const root = await makeTempDir("memolog-init-symlink-");
    const outside = await makeTempDir("memolog-init-symlink-out-");
    const outsideConfig = path.join(outside, "config.json");
    await fs.writeFile(outsideConfig, "{}\n", "utf8");
    await fs.symlink(outsideConfig, path.join(root, ".memolog.json"));

    await expect(createDefaultConfig(root, true)).rejects.toThrow(/symlink/i);
    expect(await fs.readFile(outsideConfig, "utf8")).toBe("{}\n");
  });
});
