import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import {
  validateBaselineName,
  createBaseline,
  loadBaseline,
  readBaselineBlob,
  listBaselines,
  deleteBaseline,
} from "../src/engine/baseline.js";
import {
  CliError,
  ExitCode,
  clearState,
  loadEffectiveConfig,
  runScanCommand,
} from "../src/engine/index.js";
import { runCli } from "../src/cli/runCli.js";

const SYNTHETIC_SECRET = "SYNTHETIC_SECRET_DO_NOT_LEAK_99182";

describe("baseline engine and CLI (Day 1 gate)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "memolog-baseline-test-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  describe("validateBaselineName", () => {
    it("accepts safe alphanumeric names with dashes, underscores, and dots", () => {
      expect(validateBaselineName("auth-fix")).toBe("auth-fix");
      expect(validateBaselineName("v1.1_before-agent")).toBe("v1.1_before-agent");
      expect(validateBaselineName("A1")).toBe("A1");
      expect(validateBaselineName("a".repeat(64))).toBe("a".repeat(64));
    });

    it("rejects empty, traversal, hidden, path-separated, oversized, or whitespace names", () => {
      const invalidNames = [
        "",
        "   ",
        ".hidden",
        "..",
        "../escape",
        "foo/../bar",
        "a/b",
        "a\\b",
        "has space",
        "bad\u0000name",
        "-leading-dash",
        "_leading-underscore",
        "a".repeat(65),
      ];

      for (const bad of invalidNames) {
        expect(() => validateBaselineName(bad)).toThrow(CliError);
      }
    });
  });

  describe("baseline capture lifecycle (Non-Git and Git workspaces)", () => {
    it("captures eligible TS and Python files in a non-Git workspace and preserves before-blobs after edits/deletions", async () => {
      await fsp.mkdir(path.join(tmpDir, "src", "auth"), { recursive: true });
      const tsFile = path.join(tmpDir, "src", "auth", "session.ts");
      const pyFile = path.join(tmpDir, "src", "auth", "helper.py");
      const originalTs = 'export function login(user: string): string {\n  return `ok:${user}`;\n}\n';
      const originalPy = 'def check_token(tok: str) -> bool:\n    return tok.startswith("tok_")\n';

      await fsp.writeFile(tsFile, originalTs, "utf8");
      await fsp.writeFile(pyFile, originalPy, "utf8");

      const created = await createBaseline({
        targetDir: tmpDir,
        name: "before-agent",
      });

      expect(created.manifest.schemaVersion).toBe(1);
      expect(created.manifest.name).toBe("before-agent");
      expect(created.manifest.fileCount).toBe(2);
      expect(created.manifest.files.map((f) => f.path)).toEqual([
        "src/auth/helper.py",
        "src/auth/session.ts",
      ]);

      // Mutate session.ts and delete helper.py to simulate agent work
      await fsp.writeFile(tsFile, "export function login(): string { return 'changed'; }\n", "utf8");
      await fsp.unlink(pyFile);

      const loaded = await loadBaseline(tmpDir, "before-agent");
      expect(loaded.manifest.manifestDigest).toBe(created.manifest.manifestDigest);

      const blobTs = await readBaselineBlob(loaded, "src/auth/session.ts");
      const blobPy = await readBaselineBlob(loaded, "src/auth/helper.py");
      expect(blobTs).toBe(originalTs);
      expect(blobPy).toBe(originalPy);
    });

    it("captures tracked, dirty modified, and eligible untracked files in a Git repository", async () => {
      execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpDir, stdio: "ignore" });

      const trackedFile = path.join(tmpDir, "tracked.ts");
      const untrackedFile = path.join(tmpDir, "untracked.py");
      await fsp.writeFile(trackedFile, "export const v = 1;\n", "utf8");
      execFileSync("git", ["add", "tracked.ts"], { cwd: tmpDir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, stdio: "ignore" });

      // Make tracked file dirty + add untracked file
      await fsp.writeFile(trackedFile, "export const v = 2;\n", "utf8");
      await fsp.writeFile(untrackedFile, "def run() -> int:\n    return 42\n", "utf8");

      const result = await createBaseline({
        targetDir: tmpDir,
        name: "git-dirty",
      });

      expect(result.manifest.files.map((f) => f.path)).toEqual(["tracked.ts", "untracked.py"]);
      const loaded = await loadBaseline(tmpDir, "git-dirty");
      expect(await readBaselineBlob(loaded, "tracked.ts")).toBe("export const v = 2;\n");
      expect(await readBaselineBlob(loaded, "untracked.py")).toBe("def run() -> int:\n    return 42\n");
    });

    it("refuses to overwrite an existing baseline unless replace is explicitly true", async () => {
      const file = path.join(tmpDir, "app.ts");
      await fsp.writeFile(file, "export const a = 1;\n", "utf8");

      const first = await createBaseline({ targetDir: tmpDir, name: "immutable-check" });

      await fsp.writeFile(file, "export const a = 999;\n", "utf8");

      await expect(
        createBaseline({ targetDir: tmpDir, name: "immutable-check" }),
      ).rejects.toThrow(/already exists.*--replace/i);

      // Verify original baseline was NOT modified
      const stillOriginal = await loadBaseline(tmpDir, "immutable-check");
      expect(stillOriginal.manifest.manifestDigest).toBe(first.manifest.manifestDigest);
      expect(await readBaselineBlob(stillOriginal, "app.ts")).toBe("export const a = 1;\n");

      // Now explicitly replace
      const replaced = await createBaseline({
        targetDir: tmpDir,
        name: "immutable-check",
        replace: true,
      });
      expect(replaced.manifest.manifestDigest).not.toBe(first.manifest.manifestDigest);
      const afterReplace = await loadBaseline(tmpDir, "immutable-check");
      expect(await readBaselineBlob(afterReplace, "app.ts")).toBe("export const a = 999;\n");
    });

    it("survives ordinary scan and clearState without advancing or mutating the baseline", async () => {
      await fsp.mkdir(path.join(tmpDir, "src"), { recursive: true });
      const file = path.join(tmpDir, "src", "index.ts");
      await fsp.writeFile(file, "export function greet(name: string): string { return name; }\n", "utf8");

      const created = await createBaseline({ targetDir: tmpDir, name: "scan-safe" });
      const manifestRawBefore = await fsp.readFile(created.manifestPath, "utf8");

      // Modify workspace and run scan + clearState
      await fsp.writeFile(
        file,
        "export function greet(name: string, title: string): string { return `${title} ${name}`; }\n",
        "utf8",
      );

      const effectiveConfig = loadEffectiveConfig({ targetDir: tmpDir });
      await runScanCommand({ targetDir: tmpDir, effectiveConfig, quiet: true });
      await runScanCommand({ targetDir: tmpDir, effectiveConfig, quiet: true });
      clearState(tmpDir);

      const manifestRawAfter = await fsp.readFile(created.manifestPath, "utf8");
      expect(manifestRawAfter).toBe(manifestRawBefore);

      const loaded = await loadBaseline(tmpDir, "scan-safe");
      expect(await readBaselineBlob(loaded, "src/index.ts")).toBe(
        "export function greet(name: string): string { return name; }\n",
      );
    });
  });

  describe("security exclusions, binary/oversize handling, and integrity verification", () => {
    it("excludes hidden paths, sensitive secret files, and .memo-log without leaking secret contents", async () => {
      await fsp.mkdir(path.join(tmpDir, "src"), { recursive: true });
      await fsp.mkdir(path.join(tmpDir, ".hidden"), { recursive: true });

      await fsp.writeFile(path.join(tmpDir, "src", "safe.ts"), "export const ok = true;\n", "utf8");
      await fsp.writeFile(path.join(tmpDir, ".hidden", "secret.ts"), `export const s = "${SYNTHETIC_SECRET}";\n`, "utf8");
      await fsp.writeFile(path.join(tmpDir, ".env"), `API_KEY=${SYNTHETIC_SECRET}\n`, "utf8");
      await fsp.writeFile(path.join(tmpDir, ".env.local"), `TOKEN=${SYNTHETIC_SECRET}\n`, "utf8");
      await fsp.writeFile(path.join(tmpDir, "secrets.json"), `{"key":"${SYNTHETIC_SECRET}"}\n`, "utf8");
      await fsp.writeFile(path.join(tmpDir, "private.key"), SYNTHETIC_SECRET, "utf8");

      const result = await createBaseline({ targetDir: tmpDir, name: "sec-check" });

      expect(result.manifest.files.map((f) => f.path)).toEqual(["src/safe.ts"]);

      const manifestText = await fsp.readFile(result.manifestPath, "utf8");
      expect(manifestText).not.toContain(SYNTHETIC_SECRET);
      expect(result.manifest.warnings.join("\n")).not.toContain(SYNTHETIC_SECRET);
    });

    it("records binary files, oversized files, and escaping symlinks in skipped and warnings", async () => {
      await fsp.mkdir(path.join(tmpDir, "src"), { recursive: true });
      await fsp.writeFile(path.join(tmpDir, "src", "good.ts"), "export const x = 1;\n", "utf8");

      // Binary file with null bytes
      const binaryBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01]);
      await fsp.writeFile(path.join(tmpDir, "src", "binary.ts"), binaryBuf);

      // Oversized file (> 1024 bytes when custom maxFileSizeBytes=1024 via .memolog.json)
      await fsp.writeFile(
        path.join(tmpDir, ".memolog.json"),
        JSON.stringify({
          languages: ["ts", "py"],
          exclude: [".git", "node_modules", "dist", "build", ".memo-log"],
          output: { markdown: "MEMO_LOG.md", json: "MEMO_LOG.json" },
          maxDepth: 10,
          maxFileSizeBytes: 512,
          mode: "dual",
        }),
        "utf8",
      );
      await fsp.writeFile(path.join(tmpDir, "src", "huge.ts"), "x".repeat(1024), "utf8");

      // Symlink escaping root
      const outsideFile = path.join(os.tmpdir(), `outside-target-${Date.now()}.ts`);
      await fsp.writeFile(outsideFile, "export const escaped = true;\n", "utf8");
      try {
        await fsp.symlink(outsideFile, path.join(tmpDir, "src", "escape.ts"));

        const result = await createBaseline({ targetDir: tmpDir, name: "skip-audit" });
        expect(result.manifest.files.map((f) => f.path)).toEqual(["src/good.ts"]);

        const reasons = new Map(result.manifest.skipped.map((s) => [s.path, s.reason]));
        expect(reasons.get("src/binary.ts")).toBe("BINARY");
        expect(reasons.get("src/huge.ts")).toBe("OVERSIZE");
        expect(reasons.get("src/escape.ts")).toBe("SYMLINK_ESCAPE");
      } finally {
        await fsp.rm(outsideFile, { force: true });
      }
    });

    it("enforces maxTotalBytes cap and leaves no partial baseline on failure", async () => {
      await fsp.writeFile(path.join(tmpDir, "a.ts"), "export const a = '1234567890';\n", "utf8");
      await fsp.writeFile(path.join(tmpDir, "b.ts"), "export const b = '1234567890';\n", "utf8");

      await expect(
        createBaseline({
          targetDir: tmpDir,
          name: "too-big",
          maxTotalBytes: 20,
        }),
      ).rejects.toThrow(/exceeds maximum total baseline size/i);

      const list = await listBaselines(tmpDir);
      expect(list).toEqual([]);
    });

    it("detects tampered blobs and manifests, ignores .tmp-* directories, and produces actionable missing-baseline errors", async () => {
      await expect(loadBaseline(tmpDir, "missing-base")).rejects.toThrow(
        /Baseline "missing-base" not found.*memo-log baseline/i,
      );

      await fsp.writeFile(path.join(tmpDir, "index.ts"), "export const ok = 1;\n", "utf8");
      const created = await createBaseline({ targetDir: tmpDir, name: "integrity" });

      // Simulate interrupted write directory alongside valid baseline
      const bogusTmp = path.join(path.dirname(created.baselineDir), ".tmp-bogus-12345");
      await fsp.mkdir(bogusTmp, { recursive: true });
      await fsp.writeFile(path.join(bogusTmp, "manifest.json"), "{}", "utf8");

      const listed = await listBaselines(tmpDir);
      expect(listed.map((b) => b.name)).toEqual(["integrity"]);

      // Tamper with blob content
      const blobRecord = created.manifest.files[0]!;
      const blobPath = path.join(created.baselineDir, "blobs", blobRecord.blobKey);
      await fsp.writeFile(blobPath, "export const tampered = 999;\n", "utf8");

      await expect(loadBaseline(tmpDir, "integrity")).rejects.toThrow(/integrity|hash mismatch/i);
    });

    it("produces deterministic manifest files, skipped lists, and digests across repeated captures", async () => {
      await fsp.mkdir(path.join(tmpDir, "src"), { recursive: true });
      await fsp.writeFile(path.join(tmpDir, "src", "z.ts"), "export const z = 1;\n", "utf8");
      await fsp.writeFile(path.join(tmpDir, "src", "a.py"), "def a() -> int:\n    return 1\n", "utf8");

      const first = await createBaseline({ targetDir: tmpDir, name: "det-1" });
      const second = await createBaseline({ targetDir: tmpDir, name: "det-2" });

      expect(first.manifest.files).toEqual(second.manifest.files);
      expect(first.manifest.skipped).toEqual(second.manifest.skipped);
      expect(first.manifest.configDigest).toBe(second.manifest.configDigest);
      expect(first.manifest.totalBytes).toBe(second.manifest.totalBytes);

      await deleteBaseline(tmpDir, "det-2");
      expect((await listBaselines(tmpDir)).map((b) => b.name)).toEqual(["det-1"]);
      await expect(deleteBaseline(tmpDir, "det-2")).rejects.toThrow(/does not exist/i);
    });
  });

  describe("CLI memo-log baseline subcommand", () => {
    it("supports create, duplicate failure, --replace, --list, and --delete with clean stdout/stderr", async () => {
      await fsp.writeFile(path.join(tmpDir, "main.ts"), "export const cli = true;\n", "utf8");

      const logs: string[] = [];
      const errors: string[] = [];
      vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
      vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      });

      const codeCreate = await runCli([
        "baseline",
        tmpDir,
        "--name",
        "cli-base",
        "--format",
        "json",
      ]);
      expect(codeCreate).toBe(0);
      const createdJson = JSON.parse(logs.join("\n")) as { name: string; fileCount: number };
      expect(createdJson.name).toBe("cli-base");
      expect(createdJson.fileCount).toBe(1);

      // Duplicate without --replace fails
      logs.length = 0;
      errors.length = 0;
      const codeDup = await runCli(["baseline", tmpDir, "--name", "cli-base"]);
      expect(codeDup).toBe(ExitCode.ConfigError);
      expect(errors.join("\n")).toMatch(/already exists/i);

      // Explicit --replace succeeds
      logs.length = 0;
      errors.length = 0;
      const codeReplace = await runCli([
        "baseline",
        tmpDir,
        "--name",
        "cli-base",
        "--replace",
        "--format",
        "json",
      ]);
      expect(codeReplace).toBe(0);

      // --list
      logs.length = 0;
      const codeList = await runCli(["baseline", tmpDir, "--list", "--format", "json"]);
      expect(codeList).toBe(0);
      const listPayload = JSON.parse(logs.join("\n")) as { baselines: Array<{ name: string }> };
      expect(listPayload.baselines.map((b) => b.name)).toEqual(["cli-base"]);

      // --delete
      logs.length = 0;
      const codeDelete = await runCli(["baseline", tmpDir, "--delete", "cli-base"]);
      expect(codeDelete).toBe(0);
      expect(await listBaselines(tmpDir)).toEqual([]);
      expect(fs.existsSync(path.join(tmpDir, ".memo-log", "baselines", "cli-base"))).toBe(false);
    });
  });
});
