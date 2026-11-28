// Streamable HTTP transport: real SDK client against a live 127.0.0.1 listener (stateful and
// stateless) plus raw node:http regressions for every hardening rule. Raw HTTP clients live only in
// test/: src/ has no outbound client (see test/forbidden-strings.test.ts and test/mcp-forbidden.test.ts).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import http, { type IncomingHttpHeaders } from "node:http";
import net from "node:net";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { McpStartupError } from "../src/mcp/security.js";
import { startMcpHttpServer, type McpHttpServerOptions, type RunningMcpHttpServer } from "../src/mcp/httpServer.js";
import { createMcpRuntime } from "../src/mcp/tools.js";
import { DIST_CLI, ensureBuilt, makeEmptyDir, makeReviewWorkspace, snapshotTree } from "./helpers/mcpFixtures.js";

// A broken server must fail a test quickly, never hang the suite: every wait below has its own
// timeout, and teardown cannot block on a misbehaving server either.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 20_000 });
const REQUEST_TIMEOUT_MS = 10_000;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    await Promise.race([cleanup?.().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5_000))]);
  }
});

/** Rejects instead of waiting forever. */
function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms: ${label}`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const TOKEN = randomBytes(24).toString("hex"); // 48 characters

async function start(options: Partial<McpHttpServerOptions> & { roots?: string[] } = {}): Promise<RunningMcpHttpServer> {
  const roots = options.roots ?? [(await makeReviewWorkspace()).dir];
  const server = await startMcpHttpServer({ port: 0, log: () => undefined, ...options, roots });
  cleanups.push(() => server.close());
  return server;
}

interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

interface RawOptions {
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Host header; defaults to 127.0.0.1:<port>. */
  host?: string;
}

function raw(server: { port: number }, options: RawOptions = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: options.host ?? `127.0.0.1:${server.port}`, ...options.headers };
    if (options.body !== undefined && headers["Content-Length"] === undefined) {
      headers["Content-Length"] = String(Buffer.byteLength(options.body));
    }
    const req = http.request({ host: "127.0.0.1", port: server.port, method: options.method ?? "GET", path: options.path ?? "/health", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error(`raw request timed out: ${options.method ?? "GET"} ${options.path ?? "/health"}`)));
    req.on("error", reject);
    req.end(options.body);
  });
}

/** POST with Transfer-Encoding: chunked and no Content-Length (the body is sent in `chunkBytes` pieces). */
function rawChunked(server: { port: number }, body: Buffer, chunkBytes = 8192): Promise<RawResponse | "reset"> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: server.port, method: "POST", path: "/mcp", headers: { ...MCP_HEADERS, Host: `127.0.0.1:${server.port}`, "Transfer-Encoding": "chunked" } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error("chunked request timed out")));
    req.on("error", (error: NodeJS.ErrnoException) => (error.code === "ECONNRESET" || error.code === "EPIPE" ? resolve("reset") : reject(error)));
    for (let offset = 0; offset < body.length; offset += chunkBytes) {
      req.write(body.subarray(offset, offset + chunkBytes));
    }
    req.end();
  });
}

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
};

function postMcp(server: { port: number }, body: unknown, extra: Record<string, string> = {}, options: RawOptions = {}): Promise<RawResponse> {
  return raw(server, {
    method: "POST",
    path: "/mcp",
    headers: { ...MCP_HEADERS, ...extra },
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...options,
  });
}

function sessionOf(response: RawResponse): string {
  const id = response.headers["mcp-session-id"];
  expect(typeof id).toBe("string");
  return id as string;
}

function expectNoCors(response: RawResponse): void {
  const cors = Object.keys(response.headers).filter((name) => name.toLowerCase().startsWith("access-control-"));
  expect(cors).toEqual([]);
}

function expectGenericError(response: RawResponse, markers: string[]): void {
  const parsed = JSON.parse(response.body) as { jsonrpc: string; error: { code: number; message: string }; id: unknown };
  expect(parsed.jsonrpc).toBe("2.0");
  expect(typeof parsed.error.code).toBe("number");
  expect(parsed.error.message.length).toBeGreaterThan(0);
  expect(parsed.id).toBeNull();
  for (const marker of markers) {
    expect(response.body).not.toContain(marker);
  }
  expect(response.body).not.toMatch(/\/(tmp|var|Users|private)\//);
  expect(response.body).not.toMatch(/\n\s+at /);
  expectNoCors(response);
}

async function sdkClient(server: RunningMcpHttpServer, headers: Record<string, string> = {}): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(server.mcpUrl), { requestInit: { headers } });
  const client = new Client({ name: "memo-log-http-test", version: "0.0.0" });
  const callTool = client.callTool.bind(client);
  client.callTool = ((params, schema, requestOptions) => callTool(params, schema, { timeout: REQUEST_TIMEOUT_MS, ...requestOptions })) as typeof client.callTool;
  const listTools = client.listTools.bind(client);
  client.listTools = ((params, requestOptions) => listTools(params, { timeout: REQUEST_TIMEOUT_MS, ...requestOptions })) as typeof client.listTools;
  await client.connect(transport, { timeout: REQUEST_TIMEOUT_MS });
  cleanups.push(() => client.close());
  return { client, transport };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await sleep(20);
  }
}

describe("streamable HTTP with the SDK client", () => {
  it("stateful: initializes a session, lists the three tools, calls them, and tears down", async () => {
    const { dir, baseline } = await makeReviewWorkspace();
    const before = await snapshotTree(dir);
    const server = await start({ roots: [dir] });
    const { client, transport } = await sdkClient(server);
    expect(transport.sessionId).toBeDefined();
    expect(server.sessionCount()).toBe(1);
    expect(client.getServerVersion()?.name).toBe("memo-log");
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["build_task_context", "get_project_status", "review_changes"]);

    const review = (await client.callTool({ name: "review_changes", arguments: { baseline_id: "base", expect_digest: baseline.manifest.manifestDigest } })) as {
      structuredContent?: { mode: string; findings: Array<{ symbol?: string }> };
      isError?: boolean;
    };
    expect(review.isError).not.toBe(true);
    expect(review.structuredContent?.mode).toBe("review");
    expect(review.structuredContent?.findings.some((finding) => finding.symbol === "refreshSession")).toBe(true);

    const escaped = (await client.callTool({ name: "get_project_status", arguments: { project_root: path.dirname(dir) } })) as {
      structuredContent?: { error?: { code: string } };
      isError?: boolean;
    };
    expect(escaped.isError).toBe(true);
    expect(escaped.structuredContent?.error?.code).toBe("INVALID_ROOT");

    const sessionId = transport.sessionId as string;
    await transport.terminateSession();
    expect(server.sessionCount()).toBe(0);
    const gone = await postMcp(server, { jsonrpc: "2.0", id: 9, method: "tools/list" }, { "Mcp-Session-Id": sessionId });
    expect(gone.status).toBe(404);
    expect(await snapshotTree(dir)).toEqual(before);
  });

  it("stateless: serves independent clients with no session state", async () => {
    const server = await start({ stateless: true });
    const first = await sdkClient(server);
    const second = await sdkClient(server);
    expect(first.transport.sessionId).toBeUndefined();
    expect(second.transport.sessionId).toBeUndefined();
    expect(server.sessionCount()).toBe(0);
    for (const { client } of [first, second]) {
      const result = (await client.callTool({ name: "get_project_status", arguments: {} })) as { structuredContent?: { latestBaseline: string } };
      expect(result.structuredContent?.latestBaseline).toBe("base");
    }
    const init = await postMcp(server, INITIALIZE);
    expect(init.status).toBe(200);
    expect(init.headers["mcp-session-id"]).toBeUndefined();
    expect(JSON.parse(init.body).result.serverInfo.name).toBe("memo-log");
    expect((await raw(server, { method: "GET", path: "/mcp", headers: { Accept: "text/event-stream" } })).status).toBe(405);
    expect((await raw(server, { method: "DELETE", path: "/mcp" })).status).toBe(405);
  });

  it("shares one cache across sessions and clients", async () => {
    const server = await start();
    const a = await sdkClient(server);
    const b = await sdkClient(server);
    await a.client.callTool({ name: "build_task_context", arguments: { task: "session" } });
    const afterA = server.runtime.cache.stats();
    await b.client.callTool({ name: "build_task_context", arguments: { task: "session" } });
    const afterB = server.runtime.cache.stats();
    expect(afterB.misses).toBe(afterA.misses);
    expect(afterB.hits).toBeGreaterThan(afterA.hits);
  });

  it("answers BUSY over HTTP when the shared analysis limiter is full, then recovers", async () => {
    const { dir } = await makeReviewWorkspace();
    const runtime = await createMcpRuntime({ roots: [dir], maxConcurrent: 1, maxQueue: 0 });
    const server = await start({ runtime });
    const { client } = await sdkClient(server);
    let release!: () => void;
    const held = runtime.limiter.run(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const busy = (await client.callTool({ name: "build_task_context", arguments: { task: "session" } })) as {
      isError?: boolean;
      structuredContent?: { error?: { code: string } };
    };
    expect(busy.isError).toBe(true);
    expect(busy.structuredContent?.error?.code).toBe("BUSY");
    release();
    await held;
    const ok = (await client.callTool({ name: "build_task_context", arguments: { task: "session" } })) as { isError?: boolean };
    expect(ok.isError).not.toBe(true);
  });

  it("serves many concurrent clients without corrupting results", async () => {
    const server = await start();
    const clients = await Promise.all(Array.from({ length: 4 }, () => sdkClient(server)));
    const results = await Promise.all(
      clients.flatMap(({ client }) =>
        [0, 1, 2].map(() => client.callTool({ name: "build_task_context", arguments: { task: "Review login", baseline_id: "base" } })),
      ),
    );
    const answers = results.map((result) => result as { isError?: boolean; structuredContent?: { error?: { code: string }; snapshotIdentity?: { baselineName: string } } });
    for (const answer of answers) {
      if (answer.isError === true) {
        expect(answer.structuredContent?.error?.code).toBe("BUSY");
      } else {
        expect(answer.structuredContent?.snapshotIdentity?.baselineName).toBe("base");
      }
    }
    expect(answers.filter((answer) => answer.isError !== true).length).toBeGreaterThanOrEqual(10);
  });
});

describe("GET /health, routing and response hygiene", () => {
  it("returns the exact health document and nothing else leaks", async () => {
    const server = await start();
    const response = await raw(server, { path: "/health" });
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toMatch(/^application\/json/);
    expect(JSON.parse(response.body)).toEqual({ status: "ok", mode: "read-only", transport: "streamable-http" });
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["cache-control"]).toBe("no-store");
    expectNoCors(response);
  });

  it("404s every other path and method combination with a generic body", async () => {
    const server = await start();
    for (const [method, pathname] of [
      ["GET", "/"],
      ["GET", "/mcp/extra"],
      ["GET", "/MCP"],
      ["GET", "/health/"],
      ["POST", "/health"],
      ["GET", "/%2e%2e/etc/passwd"],
      ["GET", "/<script>marker404</script>"],
    ] as const) {
      const response = await raw(server, { method, path: pathname, ...(method === "POST" ? { body: "{}" } : {}) });
      expect([404, 405], `${method} ${pathname}`).toContain(response.status);
      expectGenericError(response, ["marker404", "script"]);
    }
    const put = await raw(server, { method: "PUT", path: "/mcp", body: "{}" });
    expect(put.status).toBe(405);
  });

  it("sends no CORS headers and rejects OPTIONS, with or without an Origin", async () => {
    const server = await start();
    const plain = await raw(server, { method: "OPTIONS", path: "/mcp" });
    expect(plain.status).toBe(405);
    expectNoCors(plain);
    const preflight = await raw(server, {
      method: "OPTIONS",
      path: "/mcp",
      headers: { Origin: "http://evil.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" },
    });
    expect(preflight.status).toBe(403);
    expectNoCors(preflight);
    const sameOriginPreflight = await raw(server, {
      method: "OPTIONS",
      path: "/mcp",
      headers: { Origin: `http://127.0.0.1:${server.port}`, "Access-Control-Request-Method": "POST" },
    });
    expect([403, 405]).toContain(sameOriginPreflight.status);
    expectNoCors(sameOriginPreflight);
    for (const response of [await raw(server, { path: "/health" }), await postMcp(server, INITIALIZE), await raw(server, { path: "/nope" })]) {
      expectNoCors(response);
    }
  });
});

describe("DNS-rebinding defences: Host and Origin", () => {
  it("accepts loopback names for the listening port, case-insensitively", async () => {
    const server = await start();
    for (const host of [`127.0.0.1:${server.port}`, `localhost:${server.port}`, `[::1]:${server.port}`, `LOCALHOST:${server.port}`]) {
      expect((await raw(server, { host })).status, host).toBe(200);
    }
  });

  it("rejects any other Host with 403, including the right name on the wrong port", async () => {
    const server = await start();
    const otherPort = server.port === 1 ? 2 : 1;
    for (const host of [
      "evil.example",
      `evil.example:${server.port}`,
      `127.0.0.1:${otherPort}`,
      `localhost:${otherPort}`,
      "127.0.0.1",
      "localhost",
      `127.0.0.1:${server.port}@evil.example`,
      `127.0.0.1:${server.port}.evil.example`,
      `evil.example:${server.port}, 127.0.0.1:${server.port}`,
      `127.0.0.2:${server.port}`,
      "[::1]",
      "0.0.0.0:" + String(server.port),
    ]) {
      for (const probe of [() => raw(server, { host }), () => postMcp(server, INITIALIZE, {}, { host })]) {
        const response = await probe();
        expect(response.status, host).toBe(403);
        expectGenericError(response, [host]);
      }
    }
  });

  it("rejects duplicate Host headers with 400, whichever one is valid", async () => {
    const server = await start();
    const send = (hosts: string[]): Promise<string> =>
      within(
        new Promise<string>((resolve, reject) => {
          const socket = net.connect(server.port, "127.0.0.1", () => {
            socket.write(`GET /health HTTP/1.1\r\n${hosts.map((host) => `Host: ${host}\r\n`).join("")}Connection: close\r\n\r\n`);
          });
          const chunks: string[] = [];
          socket.setEncoding("utf8");
          socket.on("data", (chunk: string) => chunks.push(chunk));
          socket.on("close", () => resolve(chunks.join("")));
          socket.on("error", reject);
        }),
        REQUEST_TIMEOUT_MS,
        "duplicate Host request",
      );
    const good = `127.0.0.1:${server.port}`;
    for (const hosts of [[good, "evil.example"], ["evil.example", good], [good, good]]) {
      const response = await send(hosts);
      expect(response.startsWith("HTTP/1.1 400"), hosts.join(" | ")).toBe(true);
      expect(response).not.toContain("evil.example");
    }
    expect((await send([good])).startsWith("HTTP/1.1 200")).toBe(true);
  });

  it("honours explicit --allowed-host entries (with and without a port) and the bind host", async () => {
    const server = await start({ allowedHosts: ["mcp.internal.example", "other.example:9999", "[fd00::1]"] });
    expect((await raw(server, { host: `mcp.internal.example:${server.port}` })).status).toBe(200);
    expect((await raw(server, { host: "other.example:9999" })).status).toBe(200);
    expect((await raw(server, { host: `[fd00::1]:${server.port}` })).status).toBe(200);
    expect((await raw(server, { host: "mcp.internal.example:1" })).status).toBe(403);
    expect((await raw(server, { host: `other.example:${server.port}` })).status).toBe(403);
    expect((await raw(server, { host: `unlisted.example:${server.port}` })).status).toBe(403);
  });

  it("rejects malformed --allowed-host entries at startup", async () => {
    const { dir } = await makeReviewWorkspace();
    for (const entry of ["", "*", "*.example", "a b", "a/b", "user@host", "http://host", "host:notaport", "host:70000"]) {
      await expect(startMcpHttpServer({ roots: [dir], port: 0, allowedHosts: [entry], log: () => undefined }), entry).rejects.toBeInstanceOf(McpStartupError);
    }
  });

  it("rejects a cross-origin request with 403 on every route, and allows no Origin and the same origin", async () => {
    const server = await start();
    const own = `http://127.0.0.1:${server.port}`;
    for (const origin of ["http://evil.example", "https://evil.example", "null", `http://127.0.0.1:${server.port + 1}`, `http://localhost:${server.port + 1}`, "http://127.0.0.1", `${own}.evil.example`, `https://127.0.0.1:${server.port}`, ""]) {
      for (const probe of [
        () => raw(server, { path: "/health", headers: { Origin: origin } }),
        () => postMcp(server, INITIALIZE, { Origin: origin }),
        () => raw(server, { method: "GET", path: "/mcp", headers: { Accept: "text/event-stream", Origin: origin } }),
        () => raw(server, { method: "DELETE", path: "/mcp", headers: { Origin: origin } }),
      ]) {
        const response = await probe();
        expect(response.status, JSON.stringify(origin)).toBe(403);
        expectGenericError(response, origin.length > 4 ? [origin] : []);
      }
    }
    expect((await raw(server, { path: "/health", headers: { Origin: own } })).status).toBe(200);
    expect((await raw(server, { path: "/health", headers: { Origin: `http://localhost:${server.port}` } })).status).toBe(200);
    expect((await postMcp(server, INITIALIZE)).status).toBe(200);
  });
});

describe("startup rules and bearer-token authentication", () => {
  it("refuses a non-loopback bind without a token and does not listen", async () => {
    const { dir } = await makeReviewWorkspace();
    for (const host of ["0.0.0.0", "::", "192.168.1.10", "example.com"]) {
      const failure = await startMcpHttpServer({ roots: [dir], host, port: 0, log: () => undefined }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure, host).toBeInstanceOf(McpStartupError);
      expect((failure as Error).message, host).toContain("MEMO_LOG_MCP_TOKEN");
      expect((failure as Error).message, host).toContain("--auth-token-file");
    }
  });

  it("refuses a short token, even on loopback, and never echoes it", async () => {
    const { dir } = await makeReviewWorkspace();
    for (const authToken of ["", "abc123", "q".repeat(31)]) {
      const failure = await startMcpHttpServer({ roots: [dir], port: 0, authToken, log: () => undefined }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure, authToken).toBeInstanceOf(McpStartupError);
      expect((failure as Error).message).toMatch(/32/);
      if (authToken !== "") {
        expect((failure as Error).message).not.toContain(authToken);
      }
    }
    const ok = await start({ authToken: "x".repeat(32) });
    expect((await raw(ok, { path: "/health" })).status).toBe(200);
  });

  it("accepts a non-loopback bind when a token is configured, and then requires it", async () => {
    const server = await start({ host: "0.0.0.0", authToken: TOKEN });
    expect(server.port).toBeGreaterThan(0);
    expect((await postMcp(server, INITIALIZE)).status).toBe(401);
    expect((await postMcp(server, INITIALIZE, { Authorization: `Bearer ${TOKEN}` })).status).toBe(200);
  });

  it("requires the token on every route except GET /health", async () => {
    const server = await start({ authToken: TOKEN });
    const noToken = await postMcp(server, INITIALIZE);
    expect(noToken.status).toBe(401);
    expect(noToken.headers["www-authenticate"]).toMatch(/^Bearer/);
    expectGenericError(noToken, [TOKEN]);

    const bad: Array<[string, Record<string, string>]> = [
      ["wrong token", { Authorization: "Bearer wrong" }],
      ["wrong token, same length", { Authorization: `Bearer ${"a".repeat(TOKEN.length)}` }],
      ["token plus suffix", { Authorization: `Bearer ${TOKEN}x` }],
      ["token prefix", { Authorization: `Bearer ${TOKEN.slice(0, -1)}` }],
      ["empty bearer", { Authorization: "Bearer " }],
      ["basic scheme", { Authorization: `Basic ${TOKEN}` }],
      ["no scheme", { Authorization: TOKEN }],
      ["very long", { Authorization: `Bearer ${"z".repeat(8000)}` }],
    ];
    for (const [label, headers] of bad) {
      const response = await postMcp(server, INITIALIZE, headers);
      expect(response.status, label).toBe(401);
      expect(response.headers["www-authenticate"], label).toMatch(/^Bearer/);
      expectGenericError(response, [TOKEN, headers.Authorization ?? "\u0000"]);
    }
    for (const [method, pathname] of [
      ["GET", "/mcp"],
      ["DELETE", "/mcp"],
      ["GET", "/nope"],
      ["GET", "/"],
    ] as const) {
      expect((await raw(server, { method, path: pathname })).status, `${method} ${pathname}`).toBe(401);
    }

    const good = await postMcp(server, INITIALIZE, { Authorization: `Bearer ${TOKEN}` });
    expect(good.status).toBe(200);
    expect((await postMcp(server, INITIALIZE, { Authorization: `bearer ${TOKEN}` })).status).toBe(200);
    // Documented exception: liveness probe stays unauthenticated and reveals nothing but the mode.
    const health = await raw(server, { path: "/health" });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ status: "ok", mode: "read-only", transport: "streamable-http" });
  });

  it("the SDK client works with the token and fails without it", async () => {
    const server = await start({ authToken: TOKEN });
    const { client } = await sdkClient(server, { Authorization: `Bearer ${TOKEN}` });
    expect((await client.listTools()).tools).toHaveLength(3);
    const transport = new StreamableHTTPClientTransport(new URL(server.mcpUrl));
    const anonymous = new Client({ name: "anon", version: "0" });
    await expect(anonymous.connect(transport, { timeout: REQUEST_TIMEOUT_MS })).rejects.toBeDefined();
  });

  it("never writes the token to stdout, stderr or the log", async () => {
    const lines: string[] = [];
    const written: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    try {
      const server = await start({ authToken: TOKEN, log: (line) => lines.push(line) });
      await postMcp(server, INITIALIZE, { Authorization: `Bearer ${TOKEN}` });
      await postMcp(server, INITIALIZE, { Authorization: "Bearer wrong-token-value" });
      await raw(server, { path: "/nope" });
      await server.close();
    } finally {
      stderrSpy.mockRestore();
      stdoutSpy.mockRestore();
    }
    const everything = `${lines.join("\n")}\n${written.join("")}`;
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain("wrong-token-value");
    expect(lines.length).toBeGreaterThan(0);
  });

  it("logs only the URL, the security mode and the approved-root count at startup", async () => {
    const lines: string[] = [];
    const loopback = await start({ log: (line) => lines.push(line) });
    const text = lines.join("\n");
    expect(text).toContain(`http://127.0.0.1:${loopback.port}/mcp`);
    expect(text).toMatch(/loopback/i);
    expect(text).toMatch(/approved roots?: 1/i);
    expect(text).not.toMatch(/\/(tmp|var|Users|private)\//);
    const authLines: string[] = [];
    await start({ authToken: TOKEN, log: (line) => authLines.push(line) });
    expect(authLines.join("\n")).toMatch(/authenticated/i);
    expect(authLines.join("\n")).not.toContain(TOKEN);
  });
});

describe("request limits", () => {
  it("rejects bodies over 64 KiB with 413 (declared or streamed) and stays responsive", async () => {
    const server = await start();
    const padded = (bytes: number): string => {
      const base = '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":""}}';
      return base.replace('"pad":""', `"pad":"${"x".repeat(bytes - base.length + 0)}"`);
    };
    const atLimit = padded(65536);
    expect(Buffer.byteLength(atLimit)).toBe(65536);
    expect((await postMcp(server, atLimit)).status).not.toBe(413);
    const over = padded(65537);
    expect(Buffer.byteLength(over)).toBe(65537);
    expect((await postMcp(server, over)).status).toBe(413);

    // Declared Content-Length alone is enough: the server answers before any body arrives.
    const early = await new Promise<RawResponse>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: server.port, method: "POST", path: "/mcp", headers: { ...MCP_HEADERS, Host: `127.0.0.1:${server.port}`, "Content-Length": "5000000" } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
        },
      );
      req.on("error", reject);
      req.flushHeaders();
    });
    expect(early.status).toBe(413);
    expectGenericError(early, []);

    // Streamed without a Content-Length: cut off while it is still arriving.
    const flood = await rawChunked(server, Buffer.alloc(4_000_000, 0x61), 1024);
    expect(flood === "reset" || flood.status === 413).toBe(true);
    expect((await raw(server, { path: "/health" })).status).toBe(200);
    expect((await postMcp(server, INITIALIZE)).status).toBe(200);
  });

  it("enforces the exact 64 KiB boundary for both declared and chunked bodies", async () => {
    const server = await start({ stateless: true });
    const padded = (bytes: number): string => {
      const base = '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":""}}';
      return base.replace('"pad":""', `"pad":"${"x".repeat(bytes - base.length)}"`);
    };
    const exactly = padded(65536);
    const over = padded(65537);
    expect(Buffer.byteLength(exactly)).toBe(65536);
    expect(Buffer.byteLength(over)).toBe(65537);
    // Content-Length framed
    expect((await postMcp(server, exactly)).status).not.toBe(413);
    expect((await postMcp(server, over)).status).toBe(413);
    // chunked framing (no Content-Length)
    const chunkedExactly = await rawChunked(server, Buffer.from(exactly));
    expect(chunkedExactly).not.toBe("reset");
    expect((chunkedExactly as RawResponse).status).not.toBe(413);
    expect((chunkedExactly as RawResponse).status).toBe(200);
    const chunkedOver = await rawChunked(server, Buffer.from(over));
    expect(chunkedOver).not.toBe("reset");
    expect((chunkedOver as RawResponse).status).toBe(413);
    expect((await raw(server, { path: "/health" })).status).toBe(200);
  });

  it("requires application/json for POST (415) and accepts parameters and any case", async () => {
    const server = await start();
    for (const contentType of ["text/plain", "application/x-www-form-urlencoded", "application/jsonx", "text/json", "multipart/form-data; boundary=x"]) {
      const response = await postMcp(server, INITIALIZE, { "Content-Type": contentType });
      expect(response.status, contentType).toBe(415);
      expectGenericError(response, [contentType]);
    }
    // The type is checked before the body is read: an oversized body of the wrong type is 415, not 413.
    const oversizedWrongType = await postMcp(server, "x".repeat(70_000), { "Content-Type": "text/plain" });
    expect(oversizedWrongType.status).toBe(415);
    const missing = await raw(server, { method: "POST", path: "/mcp", headers: { Accept: MCP_HEADERS.Accept }, body: JSON.stringify(INITIALIZE) });
    expect(missing.status).toBe(415);
    for (const contentType of ["application/json; charset=utf-8", "APPLICATION/JSON"]) {
      expect((await postMcp(server, INITIALIZE, { "Content-Type": contentType })).status, contentType).toBe(200);
    }
  });

  it("answers malformed or empty JSON with 400 and a generic parse error that does not echo the body", async () => {
    const server = await start();
    for (const body of ["{not json marker400", "", "[", '{"jsonrpc":"2.0","id":1,"method":"initialize"', "null", "42"]) {
      const response = await postMcp(server, body);
      expect(response.status, body).toBe(400);
      expectGenericError(response, ["marker400", "not json"]);
    }
    expect((await raw(server, { path: "/health" })).status).toBe(200);
  });

  it("configures node server timeouts and connection limits", async () => {
    const server = await start({ headersTimeoutMs: 12_345, requestTimeoutMs: 23_456, keepAliveTimeoutMs: 3_210 });
    expect(server.nodeServer.headersTimeout).toBe(12_345);
    expect(server.nodeServer.requestTimeout).toBe(23_456);
    expect(server.nodeServer.keepAliveTimeout).toBe(3_210);
    expect(server.nodeServer.maxRequestsPerSocket).toBeGreaterThan(0);
    expect(server.nodeServer.maxRequestsPerSocket).toBeLessThanOrEqual(1000);
    const defaults = await start();
    expect(defaults.nodeServer.headersTimeout).toBeGreaterThan(0);
    expect(defaults.nodeServer.headersTimeout).toBeLessThanOrEqual(30_000);
    expect(defaults.nodeServer.requestTimeout).toBeGreaterThan(0);
    expect(defaults.nodeServer.requestTimeout).toBeLessThanOrEqual(120_000);
    expect(defaults.nodeServer.keepAliveTimeout).toBeLessThanOrEqual(10_000);
    expect(defaults.nodeServer.maxConnections).toBeGreaterThan(0);
  });

  it("drops a client that never finishes its headers or body (slowloris)", async () => {
    const server = await start({ headersTimeoutMs: 300, requestTimeoutMs: 400, connectionsCheckIntervalMs: 50 });
    const closedWithin = (payload: string): Promise<number> =>
      new Promise((resolve, reject) => {
        const startedAt = Date.now();
        const socket = net.connect(server.port, "127.0.0.1", () => socket.write(payload));
        socket.on("close", () => resolve(Date.now() - startedAt));
        socket.on("error", () => undefined);
        socket.resume(); // an unread socket would never observe the server closing it
        socket.setTimeout(8000, () => {
          socket.destroy();
          reject(new Error("server did not drop the stalled connection"));
        });
      });
    expect(await closedWithin(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nContent-Type: application/json\r\n`)).toBeLessThan(5000);
    expect(
      await closedWithin(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nContent-Type: application/json\r\nAccept: ${MCP_HEADERS.Accept}\r\nContent-Length: 100\r\n\r\n{"jsonrpc"`),
    ).toBeLessThan(5000);
    expect((await raw(server, { path: "/health" })).status).toBe(200);
  });
});

describe("stateful sessions", () => {
  it("caps live sessions at 16 and frees a slot on DELETE", async () => {
    const server = await start();
    const ids: string[] = [];
    for (let index = 0; index < 16; index += 1) {
      const response = await postMcp(server, { ...INITIALIZE, id: index + 1 });
      expect(response.status, `session ${index + 1}`).toBe(200);
      ids.push(sessionOf(response));
    }
    expect(new Set(ids).size).toBe(16);
    expect(server.sessionCount()).toBe(16);
    const seventeenth = await postMcp(server, INITIALIZE);
    expect(seventeenth.status).toBe(503);
    expect(seventeenth.headers["mcp-session-id"]).toBeUndefined();
    expectGenericError(seventeenth, []);
    expect(server.sessionCount()).toBe(16);

    const deleted = await raw(server, { method: "DELETE", path: "/mcp", headers: { "Mcp-Session-Id": ids[0] as string } });
    expect(deleted.status).toBe(200);
    expect(server.sessionCount()).toBe(15);
    expect((await postMcp(server, INITIALIZE)).status).toBe(200);
    expect(server.sessionCount()).toBe(16);
  });

  it("never exceeds the cap when many initializations race", async () => {
    const server = await start({ maxSessions: 4 });
    const responses = await Promise.all(Array.from({ length: 12 }, (_, index) => postMcp(server, { ...INITIALIZE, id: index + 1 })));
    expect(responses.filter((response) => response.status === 200)).toHaveLength(4);
    expect(responses.filter((response) => response.status === 503)).toHaveLength(8);
    expect(server.sessionCount()).toBe(4);
  });

  it("DELETE /mcp tears down the session; later requests get 404; bad ids are rejected", async () => {
    const server = await start();
    const init = await postMcp(server, INITIALIZE);
    const sessionId = sessionOf(init);
    const session = { "Mcp-Session-Id": sessionId, "Mcp-Protocol-Version": "2025-03-26" };
    expect((await postMcp(server, { jsonrpc: "2.0", method: "notifications/initialized" }, session)).status).toBe(202);
    const listed = await postMcp(server, { jsonrpc: "2.0", id: 2, method: "tools/list" }, session);
    expect(listed.status).toBe(200);
    expect(JSON.parse(listed.body).result.tools).toHaveLength(3);

    const deleted = await raw(server, { method: "DELETE", path: "/mcp", headers: session });
    expect(deleted.status).toBe(200);
    expect(server.sessionCount()).toBe(0);
    expect((await postMcp(server, { jsonrpc: "2.0", id: 3, method: "tools/list" }, session)).status).toBe(404);
    expect((await raw(server, { method: "DELETE", path: "/mcp", headers: session })).status).toBe(404);
    expect((await raw(server, { method: "GET", path: "/mcp", headers: { ...session, Accept: "text/event-stream" } })).status).toBe(404);

    const unknown = { "Mcp-Session-Id": "00000000-0000-4000-8000-000000000000" };
    for (const response of [
      await postMcp(server, { jsonrpc: "2.0", id: 4, method: "tools/list" }, unknown),
      await raw(server, { method: "DELETE", path: "/mcp", headers: unknown }),
      await raw(server, { method: "GET", path: "/mcp", headers: { ...unknown, Accept: "text/event-stream" } }),
    ]) {
      expect(response.status).toBe(404);
      expectGenericError(response, [unknown["Mcp-Session-Id"]]);
    }
    for (const id of ["../../etc/passwd", "x".repeat(500), "a, b"]) {
      expect((await postMcp(server, { jsonrpc: "2.0", id: 5, method: "tools/list" }, { "Mcp-Session-Id": id })).status, id).toBe(404);
    }
  });

  it("answers 400 for non-initialize requests without a session id and for GET/DELETE without one", async () => {
    const server = await start();
    for (const response of [
      await postMcp(server, { jsonrpc: "2.0", id: 1, method: "tools/list" }),
      await postMcp(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_project_status", arguments: {} } }),
      await raw(server, { method: "GET", path: "/mcp", headers: { Accept: "text/event-stream" } }),
      await raw(server, { method: "DELETE", path: "/mcp" }),
    ]) {
      expect(response.status).toBe(400);
      expectGenericError(response, []);
    }
    expect(server.sessionCount()).toBe(0);
  });

  it("does not keep a session when the initialize request is invalid", async () => {
    const server = await start();
    const bad = await postMcp(server, { ...INITIALIZE, params: { protocolVersion: 123 } });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(server.sessionCount()).toBe(0);
    expect((await postMcp(server, INITIALIZE)).status).toBe(200);
    expect(server.sessionCount()).toBe(1);
  });

  it("evicts idle sessions on a short TTL, keeps active ones, and answers 404 afterwards", async () => {
    const server = await start({ sessionIdleMs: 300, sessionSweepMs: 40 });
    const idle = sessionOf(await postMcp(server, INITIALIZE));
    const active = sessionOf(await postMcp(server, { ...INITIALIZE, id: 2 }));
    expect(server.sessionCount()).toBe(2);
    const startedAt = Date.now();
    while (Date.now() - startedAt < 700) {
      const response = await postMcp(server, { jsonrpc: "2.0", id: 9, method: "ping" }, { "Mcp-Session-Id": active });
      expect(response.status).toBe(200);
      await sleep(80);
    }
    await waitUntil(() => server.sessionCount() === 1, "idle session eviction");
    expect((await postMcp(server, { jsonrpc: "2.0", id: 10, method: "ping" }, { "Mcp-Session-Id": idle })).status).toBe(404);
    expect((await postMcp(server, { jsonrpc: "2.0", id: 11, method: "ping" }, { "Mcp-Session-Id": active })).status).toBe(200);
  });
});

describe("connection exhaustion and timers", () => {
  it("closes partial-header connections quickly so a legitimate client is served again", async () => {
    const server = await start({ maxConnections: 8, headersTimeoutMs: 400, requestTimeoutMs: 800, connectionsCheckIntervalMs: 50 });
    const sockets: net.Socket[] = [];
    const closed: Promise<void>[] = [];
    for (let index = 0; index < 8; index += 1) {
      const socket = net.connect(server.port, "127.0.0.1");
      socket.on("error", () => undefined);
      socket.resume();
      closed.push(new Promise<void>((resolve) => socket.once("close", () => resolve())));
      await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
      socket.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n`); // never finishes its headers
      sockets.push(socket);
    }
    cleanups.push(() => Promise.resolve(sockets.forEach((socket) => socket.destroy())));
    // While the slots are held, the cap really does turn legitimate clients away (the attack works without the timeout).
    const starved = await raw(server, { path: "/health" }).then(
      (response) => response.status,
      () => "refused",
    );
    expect(starved).toBe("refused");
    // The stalled connections are cut within a bounded time ...
    const startedAt = Date.now();
    await within(Promise.all(closed), 5_000, "stalled connections to be closed");
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    // ... and the server serves normal traffic again.
    expect((await raw(server, { path: "/health" })).status).toBe(200);
    expect((await postMcp(server, INITIALIZE)).status).toBe(200);
  });

  it("checks connection timeouts every second by default and caps connections", async () => {
    const server = await start();
    expect((server.nodeServer as unknown as { connectionsCheckingInterval: number }).connectionsCheckingInterval).toBe(1_000);
    expect(server.nodeServer.maxConnections).toBe(64);
  });

  it("the idle-session sweeper does not keep the process alive and is cleared on shutdown", async () => {
    const created: Array<{ delay: unknown; handle: NodeJS.Timeout }> = [];
    const cleared: unknown[] = [];
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockImplementation(((handler: () => void, delay?: number) => {
      const handle = realSetInterval(handler, delay);
      created.push({ delay, handle });
      return handle;
    }) as typeof setInterval);
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(((handle?: NodeJS.Timeout) => {
      cleared.push(handle);
      realClearInterval(handle);
    }) as typeof clearInterval);
    try {
      const server = await start({ sessionSweepMs: 7_777 });
      const sweeper = created.find((entry) => entry.delay === 7_777);
      expect(sweeper).toBeDefined();
      expect(sweeper?.handle.hasRef()).toBe(false);
      expect(cleared).not.toContain(sweeper?.handle);
      await server.close();
      expect(cleared).toContain(sweeper?.handle);
    } finally {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    }
  });
});

describe("shutdown", () => {
  it("close() stops listening, ends sessions and open streams, and is idempotent", async () => {
    const server = await start();
    const { client, transport } = await sdkClient(server);
    expect(transport.sessionId).toBeDefined();
    // Give the standalone SSE stream a moment to open.
    await sleep(100);
    const port = server.port;
    const startedAt = Date.now();
    await server.close();
    await server.close();
    expect(Date.now() - startedAt).toBeLessThan(5000);
    expect(server.sessionCount()).toBe(0);
    await expect(
      new Promise<void>((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.destroy();
          resolve();
        });
        socket.on("error", reject);
      }),
    ).rejects.toMatchObject({ code: "ECONNREFUSED" });
    await client.close().catch(() => undefined);
  });
});

describe("`memo-log mcp --transport http` (compiled CLI)", () => {
  beforeAll(async () => {
    await ensureBuilt();
  }, 300_000);

  interface Proc {
    child: ReturnType<typeof spawn>;
    stdout: string[];
    stderr: string[];
    exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  }

  function run(cwd: string, args: string[], env: Record<string, string> = {}): Proc {
    const child = spawn(process.execPath, [DIST_CLI, "mcp", ...args], {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const proc: Proc = {
      child,
      stdout: [],
      stderr: [],
      exit: within(
        new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal }))),
        60_000,
        `process ${args.join(" ")} to exit`,
      ),
    };
    proc.exit.catch(() => undefined); // surfaced where it is awaited; never an unhandled rejection
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => proc.stdout.push(chunk));
    child.stderr?.on("data", (chunk: string) => proc.stderr.push(chunk));
    cleanups.push(async () => {
      child.kill("SIGKILL");
      await proc.exit;
    });
    return proc;
  }

  async function listening(proc: Proc): Promise<number> {
    await waitUntil(() => /http:\/\/[^\s]+:\d+\/mcp/.test(proc.stderr.join("")), "server startup message", 20_000);
    const match = /http:\/\/[^\s/]+:(\d+)\/mcp/.exec(proc.stderr.join(""));
    return Number(match?.[1]);
  }

  it("starts on port 0, serves a session, logs to stderr only, and exits 0 on SIGTERM and SIGINT", async () => {
    const { dir } = await makeReviewWorkspace();
    const before = await snapshotTree(dir);
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const proc = run(dir, ["--transport", "http", "--port", "0"]);
      const port = await listening(proc);
      expect(port).toBeGreaterThan(0);
      const server = { port, mcpUrl: `http://127.0.0.1:${port}/mcp` } as RunningMcpHttpServer;
      expect(JSON.parse((await raw(server, { path: "/health" })).body).mode).toBe("read-only");
      const { client } = await sdkClient(server);
      const status = (await client.callTool({ name: "get_project_status", arguments: {} })) as { structuredContent?: { latestBaseline: string } };
      expect(status.structuredContent?.latestBaseline).toBe("base");
      proc.child.kill(signal);
      expect(await proc.exit, signal).toEqual({ code: 0, signal: null });
      expect(proc.stdout.join("")).toBe("");
      expect(proc.stderr.join("")).toMatch(/loopback/i);
      await expect(raw(server, { path: "/health" })).rejects.toMatchObject({ code: "ECONNREFUSED" });
    }
    expect(await snapshotTree(dir)).toEqual(before);
  });

  it("refuses a non-loopback bind without a token, and a short token, with a stderr message and a non-zero exit", async () => {
    const { dir } = await makeReviewWorkspace();
    const noToken = run(dir, ["--transport", "http", "--host", "0.0.0.0", "--port", "0"]);
    const noTokenExit = await noToken.exit;
    expect(noTokenExit.code).not.toBe(0);
    expect(noToken.stdout.join("")).toBe("");
    expect(noToken.stderr.join("")).toContain("MEMO_LOG_MCP_TOKEN");

    const shortToken = "short-secret-value";
    const short = run(dir, ["--transport", "http", "--port", "0"], { MEMO_LOG_MCP_TOKEN: shortToken });
    expect((await short.exit).code).not.toBe(0);
    expect(short.stderr.join("")).toMatch(/32/);
    expect(short.stderr.join("")).not.toContain(shortToken);
    expect(short.stdout.join("")).toBe("");
  });

  it("takes the token only from MEMO_LOG_MCP_TOKEN or --auth-token-file, never from an argument", async () => {
    const { dir } = await makeReviewWorkspace();
    const viaEnv = run(dir, ["--transport", "http", "--port", "0"], { MEMO_LOG_MCP_TOKEN: TOKEN });
    const envPort = await listening(viaEnv);
    const envServer = { port: envPort, mcpUrl: `http://127.0.0.1:${envPort}/mcp` } as RunningMcpHttpServer;
    expect((await postMcp(envServer, INITIALIZE)).status).toBe(401);
    expect((await postMcp(envServer, INITIALIZE, { Authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    viaEnv.child.kill("SIGTERM");
    await viaEnv.exit;
    expect(viaEnv.stderr.join("") + viaEnv.stdout.join("")).not.toContain(TOKEN);
    expect(viaEnv.stderr.join("")).toMatch(/authenticated/i);

    const fileToken = randomBytes(24).toString("hex");
    const tokenFile = path.join(await makeEmptyDir("memolog-mcp-token-"), "token");
    await fsp.writeFile(tokenFile, `${fileToken}\n`, { mode: 0o600 });
    const viaFile = run(dir, ["--transport", "http", "--port", "0", "--auth-token-file", tokenFile]);
    const filePort = await listening(viaFile);
    const fileServer = { port: filePort, mcpUrl: `http://127.0.0.1:${filePort}/mcp` } as RunningMcpHttpServer;
    expect((await postMcp(fileServer, INITIALIZE, { Authorization: `Bearer ${fileToken}` })).status).toBe(200);
    expect((await postMcp(fileServer, INITIALIZE, { Authorization: `Bearer ${TOKEN}` })).status).toBe(401);
    viaFile.child.kill("SIGTERM");
    await viaFile.exit;
    expect(viaFile.stderr.join("") + viaFile.stdout.join("")).not.toContain(fileToken);

    const shortFile = path.join(await makeEmptyDir("memolog-mcp-token-short-"), "token");
    await fsp.writeFile(shortFile, "tooshort\n", { mode: 0o600 });
    const refused = run(dir, ["--transport", "http", "--port", "0", "--auth-token-file", shortFile]);
    expect((await refused.exit).code).not.toBe(0);
    expect(refused.stderr.join("")).not.toContain("tooshort");
    const missing = run(dir, ["--transport", "http", "--port", "0", "--auth-token-file", path.join(dir, "no-such-file")]);
    expect((await missing.exit).code).not.toBe(0);

    const leaked = "argument-token-value-0123456789abcdefghijkl";
    for (const flags of [["--auth-token", leaked], [`--auth-token=${leaked}`], ["--token", leaked]]) {
      const proc = run(dir, ["--transport", "http", "--port", "0", ...flags]);
      expect((await proc.exit).code, flags.join(" ")).not.toBe(0);
      expect(proc.stderr.join("") + proc.stdout.join("")).not.toContain(leaked);
    }
  });

  it("validates the CLI flags: transport, port, http-only flags under stdio, repeatable options", async () => {
    const { dir } = await makeReviewWorkspace();
    const other = await makeEmptyDir("memolog-mcp-cli-root-");
    for (const args of [
      ["--transport", "carrier-pigeon"],
      ["--transport", "http", "--port", "abc"],
      ["--transport", "http", "--port", "70000"],
      ["--transport", "http", "--port", "-1"],
      ["--port", "4000"],
      ["--host", "127.0.0.1"],
      ["--stateless"],
      ["--allowed-host", "x.example"],
      ["--auth-token-file", "/dev/null"],
      ["--transport", "http", "extra-positional"],
    ]) {
      const proc = run(dir, args);
      expect((await proc.exit).code, args.join(" ")).not.toBe(0);
      expect(proc.stdout.join(""), args.join(" ")).toBe("");
    }
    const multi = run(dir, ["--transport", "http", "--port", "0", "--root", dir, "--root", other, "--allowed-host", "a.example", "--allowed-host", "b.example", "--stateless"]);
    const port = await listening(multi);
    expect(multi.stderr.join("")).toMatch(/approved roots?: 2/i);
    const server = { port, mcpUrl: `http://127.0.0.1:${port}/mcp` } as RunningMcpHttpServer;
    expect((await raw(server, { host: `a.example:${port}` })).status).toBe(200);
    expect((await raw(server, { host: `b.example:${port}` })).status).toBe(200);
    const { client, transport } = await sdkClient(server);
    expect(transport.sessionId).toBeUndefined();
    const second = (await client.callTool({ name: "get_project_status", arguments: { project_root: other } })) as { isError?: boolean };
    expect(second.isError).not.toBe(true);
    const outside = (await client.callTool({ name: "get_project_status", arguments: { project_root: path.dirname(dir) } })) as { structuredContent?: { error?: { code: string } } };
    expect(outside.structuredContent?.error?.code).toBe("INVALID_ROOT");
    multi.child.kill("SIGTERM");
    expect((await multi.exit).code).toBe(0);
  });
});
