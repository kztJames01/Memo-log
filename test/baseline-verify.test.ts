import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createBaseline, verifyBaseline } from "../src/engine/baseline.js";
import { runCli } from "../src/cli/runCli.js";
import { BaselineManifestV1Schema } from "../src/types/baseline.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("baseline digest pinning", () => {
  it("returns the manifest digest for an intact baseline", async () => {
    const root = await makeTempDir("memolog-verify-ok-");
    await fs.writeFile(path.join(root, "auth.ts"), "export const policy = 'deny';\n", "utf8");

    const created = await createBaseline({ targetDir: root, name: "pinned" });
    const verified = await verifyBaseline(root, "pinned");

    expect(verified.manifestDigest).toBe(created.manifest.manifestDigest);
    expect(verified.verified).toBe(true);
  });

  it("rejects a digest that no longer matches the baseline", async () => {
    const root = await makeTempDir("memolog-verify-mismatch-");
    await fs.writeFile(path.join(root, "auth.ts"), "export const policy = 'deny';\n", "utf8");

    const created = await createBaseline({ targetDir: root, name: "pinned" });
    const pinned = created.manifest.manifestDigest;

    // A replacement baseline is explicit and therefore changes the digest.
    await fs.writeFile(path.join(root, "auth.ts"), "export const policy = 'allow';\n", "utf8");
    await createBaseline({ targetDir: root, name: "pinned", replace: true });

    await expect(verifyBaseline(root, "pinned", pinned)).rejects.toThrow(/digest mismatch/i);
  });

  it("documents that a fully re-digested rewrite needs a pinned digest to detect", async () => {
    const root = await makeTempDir("memolog-verify-redigest-");
    await fs.writeFile(path.join(root, "auth.ts"), "export const policy = 'deny';\n", "utf8");

    const created = await createBaseline({ targetDir: root, name: "pinned" });
    const pinned = created.manifest.manifestDigest;
    const record = created.manifest.files[0]!;

    // Simulate an agent that rewrites both the blob and the manifest digest.
    // The digest is unkeyed, so this is accepted unless the original digest is
    // pinned outside the agent's write scope.
    const rewritten = "export const policy = 'allow';\n";
    const rewrittenSha = createHash("sha256").update(rewritten, "utf8").digest("hex");
    await fs.writeFile(
      path.join(created.baselineDir, "blobs", `${rewrittenSha}.blob`),
      rewritten,
      "utf8",
    );

    const parsed = BaselineManifestV1Schema.parse(
      JSON.parse(await fs.readFile(created.manifestPath, "utf8")) as unknown,
    );
    const { manifestDigest: _ignored, ...rest } = parsed;
    const tampered = {
      ...rest,
      files: rest.files.map((file) =>
        file.path === record.path
          ? { ...file, sha256: rewrittenSha, blobKey: `${rewrittenSha}.blob` }
          : file,
      ),
    };
    const tamperedDigest = createHash("sha256")
      .update(JSON.stringify(tampered), "utf8")
      .digest("hex");
    await fs.writeFile(
      created.manifestPath,
      `${JSON.stringify({ ...tampered, manifestDigest: tamperedDigest }, null, 2)}\n`,
      "utf8",
    );

    // Unpinned verification cannot distinguish this from a legitimate baseline.
    const unpinned = await verifyBaseline(root, "pinned");
    expect(unpinned.manifestDigest).toBe(tamperedDigest);

    // A digest pinned outside the repo does detect it.
    await expect(verifyBaseline(root, "pinned", pinned)).rejects.toThrow(/digest mismatch/i);
  });

  it("rejects a malformed expected digest", async () => {
    const root = await makeTempDir("memolog-verify-format-");
    await fs.writeFile(path.join(root, "auth.ts"), "export const policy = 'deny';\n", "utf8");
    await createBaseline({ targetDir: root, name: "pinned" });

    await expect(verifyBaseline(root, "pinned", "not-a-digest")).rejects.toThrow(
      /invalid expected digest/i,
    );
  });
});

describe("baseline --verify CLI", () => {
  it("prints the digest and fails when --expect does not match", async () => {
    const root = await makeTempDir("memolog-verify-cli-");
    await fs.writeFile(path.join(root, "auth.ts"), "export const policy = 'deny';\n", "utf8");
    const created = await createBaseline({ targetDir: root, name: "cli" });

    const okExit = await runCli(["baseline", root, "--verify", "cli"]);
    expect(okExit).toBe(0);

    const badExit = await runCli([
      "baseline",
      root,
      "--verify",
      "cli",
      "--expect",
      "0".repeat(64),
    ]);
    expect(badExit).not.toBe(0);

    const goodExit = await runCli([
      "baseline",
      root,
      "--verify",
      "cli",
      "--expect",
      created.manifest.manifestDigest,
    ]);
    expect(goodExit).toBe(0);
  });

  it("rejects --expect without --verify", async () => {
    const root = await makeTempDir("memolog-verify-cli-arg-");
    await fs.writeFile(path.join(root, "auth.ts"), "export const policy = 'deny';\n", "utf8");

    const exitCode = await runCli([
      "baseline",
      root,
      "--name",
      "x",
      "--expect",
      "0".repeat(64),
    ]);

    expect(exitCode).not.toBe(0);
  });
});
