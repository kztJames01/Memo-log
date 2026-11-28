// End-to-end tests of the COMPILED stdio server (dist/mcp.js and `memo-log mcp`) driven by the
// real MCP SDK client. Raw child-process tests prove stdout carries only JSON-RPC frames.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { DIST_CLI, DIST_MCP, ensureBuilt, makeEmptyDir, makeReviewWorkspace, snapshotTree } from "./helpers/mcpFixtures.js";

interface TextResult {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

const opened: Array<() => Promise<void>> = [];

async function connect(cwd: string, entry: string[] = [DIST_MCP]): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: entry,
    cwd,
    stderr: "pipe",
  });
  const client = new Client({ name: "memo-log-test", version: "0.0.0" });
  const callTool = client.callTool.bind(client);
  client.callTool = ((params, schema, requestOptions) => callTool(params, schema, { timeout: 30_000, ...requestOptions })) as typeof client.callTool;
  const listTools = client.listTools.bind(client);
  client.listTools = ((params, requestOptions) => listTools(params, { timeout: 30_000, ...requestOptions })) as typeof client.listTools;
  await client.connect(transport, { timeout: 30_000 });
  opened.push(() => client.close());
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<TextResult> {
  return (await client.callTool({ name, arguments: args })) as unknown as TextResult;
}

function errorCode(result: TextResult): string | undefined {
  return (result.structuredContent as { error?: { code?: string } } | undefined)?.error?.code;
}

beforeAll(async () => {
  await ensureBuilt();
}, 300_000);

afterEach(async () => {
  while (opened.length > 0) {
    await opened.pop()?.().catch(() => undefined);
  }
});

describe("stdio MCP server (dist/mcp.js)", () => {
  it("is declared as the memo-log-mcp bin and ships in the package files", async () => {
    const manifest = pkg as { bin: Record<string, string>; files: string[]; dependencies: Record<string, string> };
    expect(manifest.bin["memo-log"]).toBe("dist/index.js");
    expect(manifest.bin["memo-log-mcp"]).toBe("dist/mcp.js");
    expect(manifest.files).toContain("dist/**/*.js");
    expect(manifest.dependencies["@modelcontextprotocol/sdk"]).toMatch(/^\^1\.32\.2$/);
    const header = (await fsp.readFile(DIST_MCP, "utf8")).split("\n")[0];
    expect(header).toBe("#!/usr/bin/env node");
  });

  it("discovers exactly three read-only tools and reports the package version", async () => {
    const { dir } = await makeReviewWorkspace();
    const client = await connect(dir);
    expect(client.getServerVersion()).toMatchObject({ name: "memo-log", version: pkg.version });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["build_task_context", "get_project_status", "review_changes"]);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.description ?? "").toMatch(/untrusted/i);
    }
    const build = tools.find((tool) => tool.name === "build_task_context");
    expect((build?.inputSchema.required as string[] | undefined) ?? []).toEqual(["task"]);
    expect(Object.keys(build?.inputSchema.properties ?? {}).sort()).toEqual(
      ["baseline_id", "budget", "expect_digest", "focus_paths", "focus_symbols", "format", "project_root", "task"].sort(),
    );
  });

  it("build_task_context prepare and review, review_changes auto-baseline, expect_digest, status", async () => {
    const { dir, baseline } = await makeReviewWorkspace();
    const client = await connect(dir);

    const prepare = await call(client, "build_task_context", { task: "refresh a user session token" });
    expect(prepare.isError).not.toBe(true);
    expect(prepare.structuredContent).toMatchObject({ schemaVersion: 1, mode: "prepare" });

    const review = await call(client, "build_task_context", { task: "Review login token refresh", baseline_id: "base" });
    const reviewData = review.structuredContent as { mode: string; findings: Array<{ symbol?: string; kind: string }> };
    expect(reviewData.mode).toBe("review");
    expect(reviewData.findings.find((finding) => finding.symbol === "refreshSession")?.kind).toBe("signature_changed");

    const auto = await call(client, "review_changes", {});
    expect((auto.structuredContent as { warnings: string[] }).warnings.some((w) => w.startsWith("BASELINE_AUTO_SELECTED"))).toBe(true);

    const pinned = await call(client, "review_changes", { baseline_id: "base", expect_digest: baseline.manifest.manifestDigest });
    expect(pinned.isError).not.toBe(true);
    const wrong = await call(client, "review_changes", { baseline_id: "base", expect_digest: "a".repeat(64) });
    expect(wrong.isError).toBe(true);
    expect(errorCode(wrong)).toBe("BASELINE_DIGEST_MISMATCH");

    const md = await call(client, "review_changes", { format: "md" });
    expect(md.content[0]?.text?.startsWith("# Memo-log change review")).toBe(true);

    const status = await call(client, "get_project_status", {});
    expect(status.structuredContent).toMatchObject({
      server: { name: "memo-log", readOnly: true },
      latestBaseline: "base",
    });
  });

  it("rejects path escapes and missing baselines with typed errors, and bad input at the protocol layer", async () => {
    const { dir } = await makeReviewWorkspace();
    const outside = await makeEmptyDir("memolog-mcp-stdio-outside-");
    await fsp.writeFile(path.join(outside, "secret.ts"), "export const secretValue = 1;\n");
    await fsp.symlink(outside, path.join(dir, "escape"));
    const client = await connect(dir);

    for (const project_root of [outside, "..", "escape", "src/../.."]) {
      const result = await call(client, "build_task_context", { task: "secretValue", project_root });
      expect(result.isError, project_root).toBe(true);
      expect(errorCode(result), project_root).toBe("INVALID_ROOT");
      expect(JSON.stringify(result)).not.toContain("secretValue");
    }
    const missing = await call(client, "build_task_context", { task: "x", baseline_id: "nope" });
    expect(errorCode(missing)).toBe("BASELINE_NOT_FOUND");
    expect(JSON.stringify(missing)).not.toContain(dir);
    const tooLong = await call(client, "build_task_context", { task: "x".repeat(1001) });
    expect(errorCode(tooLong)).toBe("INVALID_INPUT");

    // A wrong argument type is rejected by the protocol layer before the handler runs.
    const wrongType = await call(client, "build_task_context", { task: 42 });
    expect(wrongType.isError).toBe(true);
    const unknownTool = await call(client, "write_file", { path: "x" });
    expect(unknownTool.isError).toBe(true);
  });

  it("handles repeated and concurrent requests and leaves the workspace untouched", async () => {
    const { dir } = await makeReviewWorkspace();
    const before = await snapshotTree(dir);
    const client = await connect(dir);

    const repeated: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const result = await call(client, "build_task_context", { task: "Review login token refresh", baseline_id: "base" });
      repeated.push(JSON.stringify({ ...result.structuredContent, meta: undefined }));
    }
    expect(new Set(repeated).size).toBe(1);

    const concurrent = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        index % 3 === 0
          ? call(client, "get_project_status", {})
          : index % 3 === 1
            ? call(client, "review_changes", { baseline_id: "base" })
            : call(client, "build_task_context", { task: `session ${index}` }),
      ),
    );
    // 12 requests against a cap of 2 running + 8 queued: every one is answered, none corrupted.
    for (const result of concurrent) {
      expect([undefined, false, true]).toContain(result.isError);
      if (result.isError === true) {
        expect(errorCode(result)).toBe("BUSY");
      } else {
        expect(result.structuredContent).toBeDefined();
      }
    }
    expect(concurrent.filter((result) => result.isError !== true).length).toBeGreaterThanOrEqual(10);

    expect(await snapshotTree(dir)).toEqual(before);
    await expect(fsp.stat(path.join(dir, ".memo-log", "structural-cache.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("works through the `memo-log mcp` subcommand with --root and refuses roots outside it", async () => {
    const { dir } = await makeReviewWorkspace();
    const elsewhere = await makeEmptyDir("memolog-mcp-cwd-");
    const client = await connect(elsewhere, [DIST_CLI, "mcp", "--root", dir]);
    const result = await call(client, "review_changes", {});
    expect(result.isError).not.toBe(true);
    expect((result.structuredContent as { mode: string }).mode).toBe("review");
    const escaped = await call(client, "get_project_status", { project_root: elsewhere });
    expect(errorCode(escaped)).toBe("INVALID_ROOT");
  });
});

interface RawServer {
  child: ChildProcessWithoutNullStreams;
  stdout: string[];
  stderr: string[];
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function spawnRaw(cwd: string, args: string[] = [DIST_MCP]): RawServer {
  const child = spawn(process.execPath, args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
  const server: RawServer = {
    child,
    stdout: [],
    stderr: [],
    exit: new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`process ${args.join(" ")} did not exit within 60 s`)), 60_000);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    }),
  };
  server.exit.catch(() => undefined);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => server.stdout.push(chunk));
  child.stderr.on("data", (chunk: string) => server.stderr.push(chunk));
  opened.push(async () => {
    child.kill("SIGKILL");
    await server.exit;
  });
  return server;
}

function send(server: RawServer, message: unknown): void {
  server.child.stdin.write(`${JSON.stringify(message)}\n`);
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("stdio protocol hygiene (raw child process)", () => {
  it("writes only JSON-RPC frames to stdout and diagnostics, if any, to stderr", async () => {
    const { dir } = await makeReviewWorkspace();
    const server = spawnRaw(dir);
    send(server, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw", version: "0" } } });
    send(server, { jsonrpc: "2.0", method: "notifications/initialized" });
    send(server, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    send(server, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "build_task_context", arguments: { task: "Review login", baseline_id: "base" } } });
    send(server, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "build_task_context", arguments: { task: "x", baseline_id: "missing" } } });
    send(server, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_project_status", arguments: { project_root: "/" } } });
    send(server, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "nope", arguments: {} } });
    send(server, { jsonrpc: "2.0", id: 7, method: "no/such/method" });
    server.child.stdin.write("this is not json\n");
    await waitFor(() => server.stdout.join("").split("\n").filter(Boolean).length >= 7, "7 responses");

    const lines = server.stdout.join("").split("\n").filter((line) => line.length > 0);
    expect(lines.length).toBeGreaterThanOrEqual(7);
    const ids = new Set<unknown>();
    for (const line of lines) {
      const frame = JSON.parse(line) as { jsonrpc?: string; id?: unknown; result?: unknown; error?: unknown; method?: string };
      expect(frame.jsonrpc, line.slice(0, 80)).toBe("2.0");
      expect(frame.result !== undefined || frame.error !== undefined || frame.method !== undefined, line.slice(0, 80)).toBe(true);
      ids.add(frame.id);
    }
    for (const id of [1, 2, 3, 4, 5, 6, 7]) {
      expect(ids.has(id), `response for id ${id}`).toBe(true);
    }
    const stderr = server.stderr.join("");
    expect(stderr).not.toContain("{\"jsonrpc\"");
    server.child.stdin.end();
    await server.exit;
  });

  it("exits cleanly with code 0 when stdin closes, and on SIGTERM and SIGINT", async () => {
    const { dir } = await makeReviewWorkspace();
    const closing = spawnRaw(dir);
    send(closing, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw", version: "0" } } });
    await waitFor(() => closing.stdout.join("").includes("\"id\":1"), "initialize response");
    closing.child.stdin.end();
    const closed = await closing.exit;
    expect(closed.code).toBe(0);
    expect(closing.stdout.join("").split("\n").filter(Boolean).every((line) => JSON.parse(line).jsonrpc === "2.0")).toBe(true);

    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const server = spawnRaw(dir);
      send(server, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw", version: "0" } } });
      await waitFor(() => server.stdout.join("").includes("\"id\":1"), "initialize response");
      server.child.kill(signal);
      const exit = await server.exit;
      expect(exit, signal).toEqual({ code: 0, signal: null });
    }
  });

  it("warns on stderr, but still starts, when an approved --root is the home directory or the filesystem root", async () => {
    const elsewhere = await makeEmptyDir("memolog-mcp-broad-cwd-");
    for (const [root, pattern] of [
      [os.homedir(), /^Warning: .*home directory/m],
      [path.parse(elsewhere).root, /^Warning: .*filesystem root/m],
    ] as const) {
      const server = spawnRaw(elsewhere, [DIST_CLI, "mcp", "--root", root]);
      await waitFor(() => server.stderr.join("").includes("ready"), "startup message");
      server.child.stdin.end();
      expect(await server.exit).toEqual({ code: 0, signal: null });
      expect(server.stderr.join("")).toMatch(pattern);
      expect(server.stdout.join("")).toBe("");
    }
  });

  it("refuses an unusable --root with a non-zero exit and a stderr message, stdout stays empty", async () => {
    const elsewhere = await makeEmptyDir("memolog-mcp-badroot-cwd-");
    const server = spawnRaw(elsewhere, [DIST_CLI, "mcp", "--root", path.join(elsewhere, "missing")]);
    const exit = await server.exit;
    expect(exit.code).not.toBe(0);
    expect(server.stdout.join("")).toBe("");
    expect(server.stderr.join("")).toMatch(/root/i);
  });
});
