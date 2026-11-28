// In-process tests of the MCP tool handlers, the approved-root guard and the concurrency limiter.
// The tools are a thin layer over buildTaskContext / reviewChanges: results are compared with the
// direct core call, and every test that runs a tool can also prove nothing on disk changed.
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { buildTaskContext, reviewChanges } from "../src/engine/context/index.js";
import { CliError, ExitCode } from "../src/engine/errors.js";
import { UNTRUSTED_NOTICE } from "../src/output/contextRenderer.js";
import { ApprovedRootGuard, ConcurrencyLimiter, McpToolError } from "../src/mcp/security.js";
import {
  createMcpRuntime,
  createMemoLogTools,
  toToolError,
  type McpRuntime,
  type McpToolDefinition,
  type McpToolResult,
} from "../src/mcp/tools.js";
import { makeEmptyDir, makeReviewWorkspace, snapshotTree, withoutMeta } from "./helpers/mcpFixtures.js";
import { writeProjectFiles } from "./helpers/reviewFixtures.js";

interface Harness {
  runtime: McpRuntime;
  tools: McpToolDefinition[];
  call: (name: string, args?: Record<string, unknown>) => Promise<McpToolResult>;
}

async function harness(roots: string[], limits: { maxConcurrent?: number; maxQueue?: number } = {}): Promise<Harness> {
  const runtime = await createMcpRuntime({ roots, ...limits });
  const tools = createMemoLogTools(runtime);
  return {
    runtime,
    tools,
    call: async (name, args = {}) => {
      const tool = tools.find((candidate) => candidate.name === name);
      if (tool === undefined) {
        throw new Error(`no such tool ${name}`);
      }
      return tool.handler(args);
    },
  };
}

function errorOf(result: McpToolResult): { code: string; message: string } {
  expect(result.isError).toBe(true);
  const error = (result.structuredContent as { error?: { code: string; message: string } } | undefined)?.error;
  expect(error).toBeDefined();
  return error as { code: string; message: string };
}

function structured<T = Record<string, unknown>>(result: McpToolResult): T {
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}

const REVIEW_TASK = "Review the login token refresh change";

describe("MCP tool surface", () => {
  it("exposes exactly three read-only tools with accurate descriptions", async () => {
    const { tools } = await harness([os.tmpdir()]);
    expect(tools.map((tool) => tool.name)).toEqual(["build_task_context", "review_changes", "get_project_status"]);
    for (const tool of tools) {
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(tool.title.length).toBeGreaterThan(3);
      expect(tool.description).toMatch(/read-only/i);
    }
    for (const name of ["build_task_context", "review_changes"]) {
      const description = tools.find((tool) => tool.name === name)?.description ?? "";
      expect(description).toMatch(/static (analysis|evidence)/i);
      expect(description).toMatch(/not proof/i);
      expect(description).toMatch(/untrusted/i);
    }
  });
});

describe("build_task_context", () => {
  it("prepare mode returns the core result as structuredContent and JSON text", async () => {
    const { dir } = await makeReviewWorkspace();
    const h = await harness([dir]);
    const result = await h.call("build_task_context", { task: "refresh a user session token" });
    const data = structured<{ schemaVersion: number; mode: string; findings: unknown[]; selected: unknown[] }>(result);
    expect(data.schemaVersion).toBe(1);
    expect(data.mode).toBe("prepare");
    expect(data.findings).toEqual([]);
    expect(data.selected.length).toBeGreaterThan(0);

    const direct = await buildTaskContext({ targetDir: dir, task: "refresh a user session token" });
    expect(withoutMeta(data as never)).toEqual(withoutMeta(direct));

    expect(result.content).toHaveLength(1);
    expect(result.content[0]?.type).toBe("text");
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual(data);
  });

  it("with baseline_id reviews changes and keeps excerpts marked untrusted", async () => {
    const { dir } = await makeReviewWorkspace();
    const h = await harness([dir]);
    const result = await h.call("build_task_context", { task: REVIEW_TASK, baseline_id: "base" });
    const data = structured<{
      mode: string;
      snapshotIdentity: { baselineName: string };
      findings: Array<{ kind: string; symbol?: string; baselineEvidence?: { untrustedSource: boolean }; currentEvidence?: { untrustedSource: boolean } }>;
    }>(result);
    expect(data.mode).toBe("review");
    expect(data.snapshotIdentity.baselineName).toBe("base");
    const refresh = data.findings.find((finding) => finding.symbol === "refreshSession");
    expect(refresh?.kind).toBe("signature_changed");
    const evidence = data.findings.flatMap((finding) => [finding.baselineEvidence, finding.currentEvidence]).filter((e) => e !== undefined);
    expect(evidence.length).toBeGreaterThan(0);
    expect(evidence.every((entry) => entry.untrustedSource === true)).toBe(true);

    const direct = await buildTaskContext({ targetDir: dir, task: REVIEW_TASK, baselineName: "base" });
    expect(withoutMeta(data as never)).toEqual(withoutMeta(direct));
  });

  it("format md renders the shared Markdown renderer and still returns structuredContent", async () => {
    const { dir } = await makeReviewWorkspace();
    const h = await harness([dir]);
    const result = await h.call("build_task_context", { task: REVIEW_TASK, baseline_id: "base", format: "md" });
    const data = structured<{ mode: string }>(result);
    expect(data.mode).toBe("review");
    const text = result.content[0]?.text ?? "";
    expect(text.startsWith("# Memo-log change review")).toBe(true);
    expect(text).toContain(UNTRUSTED_NOTICE);
    expect(text).toContain("refreshSession");
  });

  it("honours budget and focus options exactly as the core does", async () => {
    const { dir } = await makeReviewWorkspace();
    const h = await harness([dir]);
    const result = await h.call("build_task_context", {
      task: "session payload",
      budget: 6000,
      focus_symbols: ["formatSessionAudit"],
      focus_paths: ["src/routes"],
    });
    const data = structured<{ budget: { requestedTokens: number } }>(result);
    expect(data.budget.requestedTokens).toBe(6000);
    const direct = await buildTaskContext({
      targetDir: dir,
      task: "session payload",
      budgetTokens: 6000,
      focusSymbols: ["formatSessionAudit"],
      focusPaths: ["src/routes"],
    });
    expect(withoutMeta(data as never)).toEqual(withoutMeta(direct));
    expect(JSON.stringify(data)).toContain("FOCUS_SYMBOL_MATCH");

    const max = structured<{ budget: { requestedTokens: number } }>(
      await h.call("build_task_context", { task: "session payload", budget: "max" }),
    );
    expect(max.budget.requestedTokens).toBeGreaterThan(6000);
  });

  it("rejects invalid input with typed codes before any analysis", async () => {
    const { dir } = await makeReviewWorkspace();
    const h = await harness([dir]);
    const invalid: Array<[string, Record<string, unknown>]> = [
      ["empty task", { task: "" }],
      ["blank task", { task: "   " }],
      ["missing task", {}],
      ["task over 1000 chars", { task: "a".repeat(1001) }],
      ["NUL in task", { task: "fix\u0000it" }],
      ["non-string task", { task: 5 }],
      ["bad baseline name (traversal)", { task: "x", baseline_id: "../etc" }],
      ["bad baseline name (space)", { task: "x", baseline_id: "a b" }],
      ["bad baseline name (too long)", { task: "x", baseline_id: "a".repeat(65) }],
      ["short digest", { task: "x", baseline_id: "base", expect_digest: "abc" }],
      ["non-hex digest", { task: "x", baseline_id: "base", expect_digest: "g".repeat(64) }],
      ["digest without baseline", { task: "x", expect_digest: "a".repeat(64) }],
      ["bad format", { task: "x", format: "xml" }],
      ["21 focus paths", { task: "x", focus_paths: Array.from({ length: 21 }, (_, i) => `src/f${i}`) }],
      ["21 focus symbols", { task: "x", focus_symbols: Array.from({ length: 21 }, (_, i) => `s${i}`) }],
      ["focus path traversal", { task: "x", focus_paths: ["../secret"] }],
      ["absolute focus path", { task: "x", focus_paths: ["/etc/passwd"] }],
      ["focus path over 300 chars", { task: "x", focus_paths: ["a".repeat(301)] }],
      ["focus symbol over 200 chars", { task: "x", focus_symbols: ["s".repeat(201)] }],
      ["focus symbol control char", { task: "x", focus_symbols: ["a\nb"] }],
      ["focus path NUL", { task: "x", focus_paths: ["src/\u0000"] }],
      ["project_root not a string", { task: "x", project_root: 7 }],
    ];
    for (const [label, args] of invalid) {
      const result = await h.call("build_task_context", args);
      const error = errorOf(result);
      expect(error.code, label).toBe("INVALID_INPUT");
      expect(error.message.length, label).toBeGreaterThan(0);
      expect(error.message, label).not.toContain(dir);
      expect(result.content[0]?.text, label).toContain("INVALID_INPUT");
    }
  });

  it("rejects invalid budgets with INVALID_BUDGET", async () => {
    const { dir } = await makeReviewWorkspace();
    const h = await harness([dir]);
    for (const budget of [0, -5, 1.5, 10_000_001, Number.NaN, "huge", "", null, true]) {
      const error = errorOf(await h.call("build_task_context", { task: "x", budget }));
      expect(error.code, String(budget)).toBe("INVALID_BUDGET");
    }
    const ok = structured<{ budget: { requestedTokens: number } }>(
      await h.call("build_task_context", { task: "x", budget: 10_000_000 }),
    );
    expect(ok.budget.requestedTokens).toBe(10_000_000);
  });

  it("a tiny budget keeps the CLI behaviour: metadata only, with a BUDGET_TOO_SMALL warning", async () => {
    const { dir } = await makeReviewWorkspace();
    const h = await harness([dir]);
    const data = structured<{ selected: unknown[]; findings: unknown[]; warnings: string[] }>(
      await h.call("build_task_context", { task: "session", budget: 1 }),
    );
    expect(data.selected).toEqual([]);
    expect(data.findings).toEqual([]);
    expect(data.warnings.some((warning) => warning.startsWith("BUDGET_TOO_SMALL"))).toBe(true);
  });

  it("reports a missing baseline as BASELINE_NOT_FOUND without leaking the host path", async () => {
    const { dir } = await makeReviewWorkspace();
    const h = await harness([dir]);
    const result = await h.call("build_task_context", { task: "x", baseline_id: "nope" });
    const error = errorOf(result);
    expect(error.code).toBe("BASELINE_NOT_FOUND");
    expect(error.message).toContain("nope");
    expect(error.message).not.toContain(dir);
    expect(error.message).not.toContain(path.dirname(dir));
    expect(JSON.stringify(result)).not.toContain(path.dirname(dir));
  });

  it("maps a wrong pinned digest to BASELINE_DIGEST_MISMATCH and accepts the right one", async () => {
    const { dir, baseline } = await makeReviewWorkspace();
    const h = await harness([dir]);
    const wrong = await h.call("build_task_context", { task: "x", baseline_id: "base", expect_digest: "0".repeat(64) });
    expect(errorOf(wrong).code).toBe("BASELINE_DIGEST_MISMATCH");
    const right = await h.call("build_task_context", {
      task: REVIEW_TASK,
      baseline_id: "base",
      expect_digest: baseline.manifest.manifestDigest.toUpperCase(),
    });
    expect(structured<{ mode: string }>(right).mode).toBe("review");
  });
});

describe("review_changes", () => {
  it("without baseline_id selects the latest baseline and says so", async () => {
    const { dir } = await makeReviewWorkspace();
    const h = await harness([dir]);
    const result = await h.call("review_changes", {});
    const data = structured<{ mode: string; task: string; warnings: string[]; findings: Array<{ symbol?: string }> }>(result);
    expect(data.mode).toBe("review");
    expect(data.task).toBe("Review changes since baseline");
    expect(data.warnings.some((warning) => warning.startsWith("BASELINE_AUTO_SELECTED: "))).toBe(true);
    expect(data.findings.some((finding) => finding.symbol === "refreshSession")).toBe(true);
    const direct = await reviewChanges({ targetDir: dir });
    expect(withoutMeta(data as never)).toEqual(withoutMeta(direct));
  });

  it("verifies expect_digest: right digest passes, wrong digest is BASELINE_DIGEST_MISMATCH", async () => {
    const { dir, baseline } = await makeReviewWorkspace();
    const h = await harness([dir]);
    const right = await h.call("review_changes", { baseline_id: "base", expect_digest: baseline.manifest.manifestDigest, task: REVIEW_TASK });
    expect(structured<{ snapshotIdentity: { baselineManifestDigest: string } }>(right).snapshotIdentity.baselineManifestDigest).toBe(
      baseline.manifest.manifestDigest,
    );
    const wrong = await h.call("review_changes", { baseline_id: "base", expect_digest: "f".repeat(64) });
    expect(errorOf(wrong).code).toBe("BASELINE_DIGEST_MISMATCH");
  });

  it("is BASELINE_NOT_FOUND when the project has no baseline and when the named one is missing", async () => {
    const dir = await makeEmptyDir("memolog-mcp-nobase-");
    await writeProjectFiles(dir, { "a.ts": "export const a = 1;\n" });
    const h = await harness([dir]);
    const none = errorOf(await h.call("review_changes", {}));
    expect(none.code).toBe("BASELINE_NOT_FOUND");
    expect(none.message).not.toContain(dir);
    expect(errorOf(await h.call("review_changes", { baseline_id: "ghost" })).code).toBe("BASELINE_NOT_FOUND");
  });

  it("reports a tampered baseline blob as BASELINE_INTEGRITY_FAILED", async () => {
    const { dir } = await makeReviewWorkspace();
    const blobs = path.join(dir, ".memo-log", "baselines", "base", "blobs");
    const [first] = await fsp.readdir(blobs);
    await fsp.writeFile(path.join(blobs, first as string), "tampered\n", "utf8");
    const h = await harness([dir]);
    const result = await h.call("review_changes", { baseline_id: "base" });
    const error = errorOf(result);
    expect(error.code).toBe("BASELINE_INTEGRITY_FAILED");
    expect(error.message).not.toContain(dir);
  });

  it("validates its inputs and honours focus_paths and format", async () => {
    const { dir } = await makeReviewWorkspace();
    const h = await harness([dir]);
    expect(errorOf(await h.call("review_changes", { baseline_id: "../x" })).code).toBe("INVALID_INPUT");
    expect(errorOf(await h.call("review_changes", { task: "a".repeat(1001) })).code).toBe("INVALID_INPUT");
    expect(errorOf(await h.call("review_changes", { budget: 0 })).code).toBe("INVALID_BUDGET");
    expect(errorOf(await h.call("review_changes", { expect_digest: "zz" })).code).toBe("INVALID_INPUT");
    expect(errorOf(await h.call("review_changes", { focus_paths: ["../x"] })).code).toBe("INVALID_INPUT");
    const md = await h.call("review_changes", { format: "md", focus_paths: ["src/auth"] });
    expect(structured<{ mode: string }>(md).mode).toBe("review");
    expect(md.content[0]?.text.startsWith("# Memo-log change review")).toBe(true);
    expect(JSON.stringify(md.structuredContent)).toContain("FOCUS_PATH_MATCH");
  });
});

describe("get_project_status", () => {
  it("returns scope, baselines, language coverage and hints and no source text", async () => {
    const { dir, baseline } = await makeReviewWorkspace();
    const h = await harness([dir]);
    const result = await h.call("get_project_status", {});
    const data = structured<{
      schemaVersion: number;
      server: { name: string; version: string; readOnly: boolean };
      projectRoot: { name: string; approvedRootCount: number };
      baselines: Array<{ name: string; manifestDigest: string; fileCount: number; createdAt: string }>;
      latestBaseline: string | null;
      languages: { filesWalked: number; analyzed: { typescriptJavaScript: number; python: number }; detectedUnsupported: Record<string, number> };
      hints: string[];
    }>(result);
    expect(data.schemaVersion).toBe(1);
    expect(data.server).toEqual({ name: "memo-log", version: pkg.version, readOnly: true });
    expect(data.projectRoot).toEqual({ name: path.basename(dir), approvedRootCount: 1 });
    expect(data.baselines).toHaveLength(1);
    expect(data.baselines[0]?.name).toBe("base");
    expect(data.baselines[0]?.manifestDigest).toBe(baseline.manifest.manifestDigest);
    expect(data.baselines[0]?.fileCount).toBe(baseline.manifest.fileCount);
    expect(data.latestBaseline).toBe("base");

    const tsFiles = (await listRelative(dir)).filter((rel) => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(rel) && !rel.startsWith(".memo-log/"));
    expect(tsFiles.length).toBeGreaterThan(3);
    expect(data.languages.analyzed.typescriptJavaScript).toBe(tsFiles.length);
    expect(data.languages.analyzed.python).toBe(0);
    expect(Array.isArray(data.hints)).toBe(true);

    // Zero source code and no host paths anywhere in the response.
    const serialized = JSON.stringify(result);
    for (const rel of await listRelative(dir)) {
      if (rel.startsWith(".memo-log/")) {
        continue;
      }
      const source = await fsp.readFile(path.join(dir, rel), "utf8");
      for (const line of source.split("\n").map((l) => l.trim())) {
        if (line.length >= 12) {
          expect(serialized, `${rel}: ${line}`).not.toContain(JSON.stringify(line).slice(1, -1));
        }
      }
    }
    expect(serialized).not.toContain(path.dirname(dir));
  });

  it("gives setup hints when there is no baseline and no supported source", async () => {
    const dir = await makeEmptyDir("memolog-mcp-status-empty-");
    await writeProjectFiles(dir, { "notes.txt": "hello\n", "main.rs": "fn main() {}\n", "x.go": "package x\n" });
    const h = await harness([dir]);
    const data = structured<{
      baselines: unknown[];
      latestBaseline: string | null;
      languages: { analyzed: { typescriptJavaScript: number; python: number }; detectedUnsupported: Record<string, number> };
      hints: string[];
    }>(await h.call("get_project_status", {}));
    expect(data.baselines).toEqual([]);
    expect(data.latestBaseline).toBeNull();
    expect(data.languages.analyzed).toEqual({ typescriptJavaScript: 0, python: 0 });
    expect(data.languages.detectedUnsupported).toEqual({ rust: 1, go: 1, other: 1 });
    expect(data.hints.some((hint) => hint.includes("memo-log baseline"))).toBe(true);
    expect(data.hints.some((hint) => /TypeScript|JavaScript|Python/.test(hint))).toBe(true);
  });

  it("verifies a named baseline and reports its digest, or BASELINE_NOT_FOUND", async () => {
    const { dir, baseline } = await makeReviewWorkspace();
    const h = await harness([dir]);
    const ok = structured<{ baseline?: { name: string; manifestDigest: string; verified: boolean } }>(
      await h.call("get_project_status", { baseline_id: "base" }),
    );
    expect(ok.baseline).toEqual({ name: "base", manifestDigest: baseline.manifest.manifestDigest, verified: true });
    expect(errorOf(await h.call("get_project_status", { baseline_id: "ghost" })).code).toBe("BASELINE_NOT_FOUND");
    expect(errorOf(await h.call("get_project_status", { baseline_id: "../x" })).code).toBe("INVALID_INPUT");
  });
});

async function listRelative(root: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fsp.readdir(path.join(root, rel), { withFileTypes: true })) {
    const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...(await listRelative(root, child)));
    } else {
      out.push(child);
    }
  }
  return out.sort();
}

describe("approved-root guard", () => {
  it("accepts the root itself, subdirectories and the default (first root)", async () => {
    const { dir } = await makeReviewWorkspace();
    const guard = await ApprovedRootGuard.create([dir]);
    expect(await guard.resolveProjectRoot()).toBe(dir);
    expect(await guard.resolveProjectRoot(dir)).toBe(dir);
    expect(await guard.resolveProjectRoot(".")).toBe(dir);
    expect(await guard.resolveProjectRoot("src")).toBe(path.join(dir, "src"));
    expect(await guard.resolveProjectRoot(path.join(dir, "src", "auth"))).toBe(path.join(dir, "src", "auth"));
  });

  it("supports several roots and uses the first as the default", async () => {
    const a = await makeEmptyDir("memolog-mcp-root-a-");
    const b = await makeEmptyDir("memolog-mcp-root-b-");
    const guard = await ApprovedRootGuard.create([a, b]);
    expect(guard.roots).toEqual([a, b]);
    expect(await guard.resolveProjectRoot()).toBe(a);
    expect(await guard.resolveProjectRoot(b)).toBe(b);
  });

  it("rejects everything that is not inside an approved root, without leaking host paths", async () => {
    const dir = await makeEmptyDir("memolog-mcp-guard-");
    const outside = await makeEmptyDir("memolog-mcp-outside-");
    const sibling = `${dir}-evil`;
    await fsp.mkdir(sibling);
    await fsp.mkdir(path.join(dir, "sub"));
    await fsp.writeFile(path.join(dir, "file.txt"), "x");
    await fsp.symlink(outside, path.join(dir, "escape"));
    await fsp.symlink(path.join(dir, "sub"), path.join(dir, "inside-link"));
    const guard = await ApprovedRootGuard.create([dir]);

    const bad: Array<[string, string]> = [
      ["absolute outside", outside],
      ["sibling with the same prefix", sibling],
      ["filesystem root", path.parse(dir).root],
      ["parent directory", path.dirname(dir)],
      ["dot-dot", ".."],
      ["dot-dot inside", "sub/../.."],
      ["dot-dot absolute", `${dir}/sub/../../${path.basename(outside)}`],
      ["dot-dot that stays inside", "sub/../sub"],
      ["escaping symlink", "escape"],
      ["path through escaping symlink", "escape/../x"],
      ["null byte", `${dir}\u0000/etc`],
      ["null byte relative", "sub\u0000"],
      ["a file, not a directory", "file.txt"],
      ["missing directory", "does-not-exist"],
      ["empty string", ""],
      ["very long", "a".repeat(5000)],
    ];
    for (const [label, input] of bad) {
      const failure = await guard.resolveProjectRoot(input).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure, label).toBeInstanceOf(McpToolError);
      expect((failure as McpToolError).code, label).toBe("INVALID_ROOT");
      expect((failure as McpToolError).message, label).not.toContain(dir);
      expect((failure as McpToolError).message, label).not.toContain(outside);
    }
    // The reason is specific, not just the code: a NUL byte is reported as such.
    for (const input of [`${dir}\u0000/etc`, "sub\u0000"]) {
      const failure = await guard.resolveProjectRoot(input).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect((failure as McpToolError).message, JSON.stringify(input)).toMatch(/null byte/);
    }
    // A symlink that stays inside the approved root resolves to its real target, inside the root.
    expect(await guard.resolveProjectRoot("inside-link")).toBe(path.join(dir, "sub"));
  });

  it("rejects an approved root that does not exist or is not a directory at startup", async () => {
    const dir = await makeEmptyDir("memolog-mcp-badroot-");
    await fsp.writeFile(path.join(dir, "f"), "x");
    await expect(ApprovedRootGuard.create([path.join(dir, "missing")])).rejects.toBeInstanceOf(Error);
    await expect(ApprovedRootGuard.create([path.join(dir, "f")])).rejects.toBeInstanceOf(Error);
    await expect(ApprovedRootGuard.create([`${dir}\u0000`])).rejects.toBeInstanceOf(Error);
  });

  it("scrubs approved-root paths out of text", async () => {
    const dir = await makeEmptyDir("memolog-mcp-scrub-");
    const guard = await ApprovedRootGuard.create([dir]);
    expect(guard.scrub(`failed at ${dir}/src/a.ts and ${dir}`)).toBe("failed at <project_root>/src/a.ts and <project_root>");
  });

  it("tools reject escaping roots with INVALID_ROOT and never analyze them", async () => {
    const { dir } = await makeReviewWorkspace();
    const outside = await makeEmptyDir("memolog-mcp-victim-");
    await writeProjectFiles(outside, { "secret.ts": "export const secretToken = 'abc';\n" });
    await fsp.symlink(outside, path.join(dir, "escape"));
    const h = await harness([dir]);
    for (const name of ["build_task_context", "review_changes", "get_project_status"]) {
      for (const project_root of [outside, "../", "escape", `${dir}\u0000`, path.join(dir, "..")]) {
        const result = await h.call(name, { task: "secretToken", project_root });
        const error = errorOf(result);
        expect(error.code, `${name} ${JSON.stringify(project_root)}`).toBe("INVALID_ROOT");
        if (project_root.includes("\u0000")) {
          expect(error.message).toMatch(/null byte/);
        }
        expect(JSON.stringify(result)).not.toContain("secretToken");
        expect(JSON.stringify(result)).not.toContain(outside);
      }
    }
  });

  it("tools accept an explicit project_root inside the approved root", async () => {
    const { dir } = await makeReviewWorkspace();
    const h = await harness([dir]);
    const data = structured<{ coverage: { filesAnalyzed: number } }>(
      await h.call("build_task_context", { task: "session", project_root: "src/auth" }),
    );
    expect(data.coverage.filesAnalyzed).toBe(3);
  });
});

describe("broad approved roots", () => {
  it("warn on stderr (via the log) for the filesystem root and the home directory, not for a project directory", async () => {
    const lines: string[] = [];
    const log = (line: string): void => void lines.push(line);
    const project = await makeEmptyDir("memolog-mcp-narrow-");
    await createMcpRuntime({ roots: [project], log });
    expect(lines).toEqual([]);

    const runtime = await createMcpRuntime({ roots: [path.parse(project).root], log });
    expect(runtime.guard.roots).toEqual([path.parse(project).root]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Warning: .*filesystem root/);
    expect(lines[0]).not.toContain(project);

    lines.length = 0;
    await createMcpRuntime({ roots: [os.homedir()], log });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Warning: .*home directory/);
    expect(lines[0]).not.toContain(os.homedir());

    lines.length = 0;
    await createMcpRuntime({ roots: [project, os.homedir()], log });
    expect(lines).toHaveLength(1);
  });
});

describe("error mapping", () => {
  const dir = "/some/where/project";
  it("maps core messages to stable codes and never leaks stacks or unknown messages", async () => {
    const runtime = await createMcpRuntime({ roots: [os.tmpdir()] });
    const code = (error: unknown): string => errorOf(toToolError(error, runtime)).code;
    expect(code(new CliError("BUDGET_TOO_SMALL: The mandatory metadata alone needs 999 bytes", ExitCode.ConfigError))).toBe("BUDGET_TOO_SMALL");
    expect(code(new CliError("BASELINE_DIGEST_MISMATCH: baseline \"b\" has manifest digest x", ExitCode.ConfigError))).toBe("BASELINE_DIGEST_MISMATCH");
    expect(code(new CliError(`Baseline "b" not found in ${dir}. Create one first`, ExitCode.ConfigError))).toBe("BASELINE_NOT_FOUND");
    expect(code(new CliError("No baseline found. Capture one", ExitCode.ConfigError))).toBe("BASELINE_NOT_FOUND");
    expect(code(new CliError("The token budget must be a positive integer.", ExitCode.ConfigError))).toBe("INVALID_BUDGET");
    expect(code(new CliError("Baseline \"b\" integrity check failed: blob hash mismatch for \"a.ts\".", ExitCode.SecurityError))).toBe("BASELINE_INTEGRITY_FAILED");
    expect(code(new CliError("Some other config problem", ExitCode.ConfigError))).toBe("INVALID_INPUT");
    expect(code(new McpToolError("BUSY", "later"))).toBe("BUSY");

    const internal = errorOf(toToolError(new TypeError(`secret detail at ${dir}/x.ts`), runtime));
    expect(internal.code).toBe("INTERNAL");
    expect(internal.message).not.toContain("secret detail");
    expect(internal.message).not.toContain(dir);
    const text = toToolError(new Error("boom\n    at Object.<anonymous> (/x/y.js:1:1)"), runtime).content[0]?.text ?? "";
    expect(text).not.toContain("    at ");
    expect(text).toContain("INTERNAL");
  });
});

describe("shared in-memory cache", () => {
  it("the second identical call parses nothing new, and an edit invalidates exactly that file", async () => {
    const { dir } = await makeReviewWorkspace();
    const h = await harness([dir]);
    const args = { task: REVIEW_TASK, baseline_id: "base" };

    const first = structured(await h.call("build_task_context", args));
    const afterFirst = h.runtime.cache.stats();
    expect(afterFirst.misses).toBeGreaterThan(0);
    expect(afterFirst.entries).toBeGreaterThan(0);

    const second = structured(await h.call("build_task_context", args));
    const afterSecond = h.runtime.cache.stats();
    expect(afterSecond.misses).toBe(afterFirst.misses);
    expect(afterSecond.hits - afterFirst.hits).toBe(afterFirst.misses + afterFirst.hits);
    expect(withoutMeta(second as never)).toEqual(withoutMeta(first as never));

    // review_changes shares the same cache instance.
    await h.call("review_changes", { baseline_id: "base" });
    expect(h.runtime.cache.stats().misses).toBe(afterFirst.misses);

    await fsp.appendFile(path.join(dir, "src", "auth", "validator.ts"), "\nexport const extra = 1;\n");
    const third = structured<{ coverage: { filesAnalyzed: number } }>(await h.call("build_task_context", args));
    expect(third.coverage.filesAnalyzed).toBe((first as { coverage: { filesAnalyzed: number } }).coverage.filesAnalyzed);
    expect(h.runtime.cache.stats().misses).toBe(afterFirst.misses + 1);
  });

  it("never persists a cache: the tree is untouched by every tool, including failing calls", async () => {
    const { dir, baseline } = await makeReviewWorkspace();
    const before = await snapshotTree(dir);
    const h = await harness([dir]);
    // Every successful call must really have analyzed (so an empty handler cannot pass this test).
    for (const [name, args] of [
      ["build_task_context", { task: "session" }],
      ["build_task_context", { task: REVIEW_TASK, baseline_id: "base", format: "md" }],
      ["build_task_context", { task: REVIEW_TASK, baseline_id: "base", expect_digest: baseline.manifest.manifestDigest }],
      ["review_changes", {}],
      ["review_changes", { baseline_id: "base", budget: "max", focus_paths: ["src"] }],
      ["get_project_status", {}],
      ["get_project_status", { baseline_id: "base" }],
    ] as const) {
      expect(structured<{ schemaVersion: number }>(await h.call(name, args)).schemaVersion, name).toBe(1);
    }
    expect(h.runtime.cache.stats().entries).toBeGreaterThan(0);
    expect(errorOf(await h.call("build_task_context", { task: "x", baseline_id: "missing" })).code).toBe("BASELINE_NOT_FOUND");
    expect(errorOf(await h.call("review_changes", { expect_digest: "0".repeat(64) })).code).toBe("BASELINE_DIGEST_MISMATCH");
    expect(errorOf(await h.call("build_task_context", { task: "x", project_root: "/" })).code).toBe("INVALID_ROOT");
    const after = await snapshotTree(dir);
    expect(after).toEqual(before);
    await expect(fsp.stat(path.join(dir, ".memo-log", "structural-cache.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(h.runtime.cache.kind).toBe("memory");
  });

  it("does not create .memo-log in a never-initialized project", async () => {
    const dir = await makeEmptyDir("memolog-mcp-fresh-");
    await writeProjectFiles(dir, { "src/alpha.ts": "export function alphaValue(): number { return 1; }\n" });
    const before = await snapshotTree(dir);
    const h = await harness([dir]);
    expect(structured<{ mode: string }>(await h.call("build_task_context", { task: "alpha value" })).mode).toBe("prepare");
    expect(structured<{ latestBaseline: string | null }>(await h.call("get_project_status", {})).latestBaseline).toBeNull();
    expect(errorOf(await h.call("review_changes", {})).code).toBe("BASELINE_NOT_FOUND");
    expect(await snapshotTree(dir)).toEqual(before);
  });
});

describe("concurrency limiter", () => {
  const gate = (): { promise: Promise<void>; open: () => void } => {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { promise, open };
  };

  it("runs at most maxConcurrent tasks, queues the rest in order, and fails fast when the queue is full", async () => {
    const limiter = new ConcurrencyLimiter({ maxConcurrent: 2, maxQueue: 2 });
    const gates = [gate(), gate(), gate(), gate()];
    const started: number[] = [];
    const run = (index: number): Promise<number> =>
      limiter.run(async () => {
        started.push(index);
        await gates[index]?.promise;
        return index;
      });
    const results = [run(0), run(1), run(2), run(3)];
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toEqual([0, 1]);
    expect(limiter.active).toBe(2);
    expect(limiter.queued).toBe(2);

    const overflow = await run(4).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(overflow).toBeInstanceOf(McpToolError);
    expect((overflow as McpToolError).code).toBe("BUSY");
    expect(started).toEqual([0, 1]);

    gates[0]?.open();
    await results[0];
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(started).toEqual([0, 1, 2]);
    gates[1]?.open();
    gates[2]?.open();
    gates[3]?.open();
    expect(await Promise.all(results)).toEqual([0, 1, 2, 3]);
    expect(limiter.active).toBe(0);
    expect(limiter.queued).toBe(0);
  });

  it("releases the slot when a task throws", async () => {
    const limiter = new ConcurrencyLimiter({ maxConcurrent: 1, maxQueue: 0 });
    await expect(limiter.run(() => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(limiter.active).toBe(0);
    expect(await limiter.run(() => Promise.resolve("ok"))).toBe("ok");
  });

  it("cancels a queued call that is aborted and keeps the slot of a running aborted call until it settles", async () => {
    const limiter = new ConcurrencyLimiter({ maxConcurrent: 1, maxQueue: 2 });
    const running = gate();
    const controller = new AbortController();
    const first = limiter.run(() => running.promise, controller.signal);
    const queuedController = new AbortController();
    let queuedRan = false;
    const queued = limiter.run(() => {
      queuedRan = true;
      return Promise.resolve();
    }, queuedController.signal);
    queuedController.abort();
    const queuedError = await queued.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((queuedError as McpToolError).code).toBe("CANCELLED");
    expect(queuedRan).toBe(false);
    expect(limiter.queued).toBe(0);

    controller.abort();
    const firstError = await first.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((firstError as McpToolError).code).toBe("CANCELLED");
    expect(limiter.active).toBe(1);
    running.open();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(limiter.active).toBe(0);

    const already = new AbortController();
    already.abort();
    const pre = await limiter.run(() => Promise.resolve(1), already.signal).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect((pre as McpToolError).code).toBe("CANCELLED");
  });

  it("tools answer BUSY when the shared limiter has no room", async () => {
    const { dir } = await makeReviewWorkspace();
    const h = await harness([dir], { maxConcurrent: 1, maxQueue: 0 });
    const blocker = gate();
    const holding = h.runtime.limiter.run(() => blocker.promise);
    for (const [name, args] of [
      ["build_task_context", { task: "session" }],
      ["review_changes", {}],
      ["get_project_status", {}],
    ] as const) {
      expect(errorOf(await h.call(name, args)).code, name).toBe("BUSY");
    }
    blocker.open();
    await holding;
    expect(structured<{ mode: string }>(await h.call("build_task_context", { task: "session" })).mode).toBe("prepare");
  });

  it("runs real analyses concurrently within the cap and returns identical results", async () => {
    const { dir } = await makeReviewWorkspace();
    const h = await harness([dir], { maxConcurrent: 2, maxQueue: 8 });
    const results = await Promise.all(
      Array.from({ length: 6 }, () => h.call("build_task_context", { task: REVIEW_TASK, baseline_id: "base" })),
    );
    const first = withoutMeta(structured(results[0] as McpToolResult) as never);
    for (const result of results) {
      expect(withoutMeta(structured(result) as never)).toEqual(first);
    }
    expect(h.runtime.limiter.active).toBe(0);
    expect(h.runtime.limiter.queued).toBe(0);
  });
});
