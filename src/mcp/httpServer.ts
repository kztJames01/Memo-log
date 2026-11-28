// Streamable HTTP transport for the read-only MCP server. Inbound only: this module creates a
// listener and never opens an outbound connection. Hardening, in request order:
//   Host allow-list (port-aware, DNS rebinding) -> Origin allow-list -> OPTIONS rejected ->
//   GET /health (the only unauthenticated route) -> bearer token (constant time) -> routing ->
//   Content-Type -> streamed 64 KiB body cap -> JSON parse -> session handling.
// No CORS headers are ever sent. Error bodies are generic and never reflect request data or paths.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  AUTH_TOKEN_ENV,
  isLoopbackHost,
  McpStartupError,
  parseBearerToken,
  tokenMatches,
  validateAuthToken,
} from "./security.js";
import { createMemoLogMcpServer } from "./server.js";
import { createMcpRuntime, type McpRuntime } from "./tools.js";

export const DEFAULT_HTTP_PORT = 3847;
export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const MAX_REQUEST_BODY_BYTES = 64 * 1024;
export const DEFAULT_MAX_SESSIONS = 16;
export const DEFAULT_SESSION_IDLE_MS = 15 * 60 * 1000;

const DEFAULT_HEADERS_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
const MAX_REQUESTS_PER_SOCKET = 100;
const DEFAULT_MAX_CONNECTIONS = 64;
/** How often Node checks for connections that exceeded headersTimeout/requestTimeout (its default, 30 s, is too slow against connection exhaustion). */
const DEFAULT_CONNECTIONS_CHECK_INTERVAL_MS = 1_000;
const MAX_HEADER_BYTES = 16 * 1024;
const CLOSE_GRACE_MS = 1_000;

export interface McpHttpServerOptions {
  /** Approved roots (default: working directory). Ignored when `runtime` is given. */
  roots?: readonly string[] | undefined;
  runtime?: McpRuntime | undefined;
  host?: string | undefined;
  /** 0 picks a free port. */
  port?: number | undefined;
  /** Fresh transport and server per request, no session state. */
  stateless?: boolean | undefined;
  /** Extra Host header values to accept (with or without a port). */
  allowedHosts?: readonly string[] | undefined;
  /** Bearer token (at least 32 characters). Required for any non-loopback bind. */
  authToken?: string | undefined;
  maxSessions?: number | undefined;
  sessionIdleMs?: number | undefined;
  sessionSweepMs?: number | undefined;
  maxBodyBytes?: number | undefined;
  headersTimeoutMs?: number | undefined;
  requestTimeoutMs?: number | undefined;
  keepAliveTimeoutMs?: number | undefined;
  connectionsCheckIntervalMs?: number | undefined;
  /** Concurrent connection cap (default 64). */
  maxConnections?: number | undefined;
  /** Operator diagnostics; defaults to stderr. Never receives the token. */
  log?: ((line: string) => void) | undefined;
}

export interface RunningMcpHttpServer {
  host: string;
  port: number;
  /** http://host:port without a path. */
  url: string;
  mcpUrl: string;
  runtime: McpRuntime;
  nodeServer: Server;
  sessionCount(): number;
  close(): Promise<void>;
}

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastSeen: number;
}

function jsonRpcError(code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null });
}

function send(
  res: ServerResponse,
  status: number,
  body: string,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body)),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(body);
}

function deny(res: ServerResponse, status: number, message: string, headers: Record<string, string> = {}): void {
  send(res, status, jsonRpcError(-32000, message), headers);
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/** Validates one --allowed-host entry: a hostname or IP literal, optionally with a numeric port. No wildcards. */
function normalizeAllowedHost(entry: string): { host: string; port: number | undefined } {
  const bad = (): never => {
    throw new McpStartupError("--allowed-host entries must be a host name or IP address, optionally with :port (no wildcards, schemes or paths).");
  };
  const value = entry.trim().toLowerCase();
  if (value.length === 0 || value.length > 255) {
    return bad();
  }
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(value);
  if (match === null) {
    return bad();
  }
  const port = match[2] === undefined ? undefined : Number(match[2]);
  if (port !== undefined && (port < 1 || port > 65535)) {
    return bad();
  }
  return { host: match[1] as string, port };
}

class BodyTooLarge extends Error {}

/** Collects the request body, aborting as soon as it exceeds the limit (never buffers past it). */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let finished = false;
    const finish = (action: () => void): void => {
      if (!finished) {
        finished = true;
        action();
      }
    };
    req.on("data", (chunk: Buffer) => {
      if (finished) {
        return;
      }
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        finish(() => reject(new BodyTooLarge()));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish(() => resolve(Buffer.concat(chunks))));
    req.on("error", (error) => finish(() => reject(error)));
    req.on("close", () => finish(() => reject(new Error("request closed"))));
  });
}

export async function startMcpHttpServer(options: McpHttpServerOptions = {}): Promise<RunningMcpHttpServer> {
  const host = options.host ?? DEFAULT_HTTP_HOST;
  const requestedPort = options.port ?? DEFAULT_HTTP_PORT;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new McpStartupError("The port must be an integer between 0 and 65535.");
  }
  const log = options.log ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const stateless = options.stateless === true;
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const idleMs = options.sessionIdleMs ?? DEFAULT_SESSION_IDLE_MS;
  const maxBody = options.maxBodyBytes ?? MAX_REQUEST_BODY_BYTES;

  // Security preconditions are checked before anything is created or bound.
  let token: string | undefined;
  if (options.authToken !== undefined) {
    token = validateAuthToken(options.authToken, "the configured auth token");
  }
  const loopback = isLoopbackHost(host);
  if (!loopback && token === undefined) {
    throw new McpStartupError(
      `Refusing to bind the non-loopback address "${host}" without authentication: set ${AUTH_TOKEN_ENV} or pass --auth-token-file (a token of at least 32 characters).`,
    );
  }
  const extraHosts = (options.allowedHosts ?? []).map(normalizeAllowedHost);

  const runtime =
    options.runtime ?? (await createMcpRuntime({ roots: options.roots, log }));
  const sessions = new Map<string, SessionEntry>();
  let pendingInitializations = 0;
  let closing = false;

  const allowedHosts = new Set<string>();
  const allowedOrigins = new Set<string>();
  const allowHostPort = (name: string, port: number): void => {
    const withPort = `${name}:${port}`;
    allowedHosts.add(withPort);
    allowedOrigins.add(`http://${withPort}`);
    if (port === 80) {
      allowedHosts.add(name);
      allowedOrigins.add(`http://${name}`);
    }
  };

  const handleMcp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "";
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      deny(res, 405, "Method not allowed", { Allow: "GET, POST, DELETE" });
      return;
    }
    if (stateless && method !== "POST") {
      deny(res, 405, "Method not allowed", { Allow: "POST" });
      return;
    }

    let body: unknown;
    if (method === "POST") {
      const contentType = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
      if (contentType !== "application/json") {
        deny(res, 415, "Content-Type must be application/json", { Connection: "close" });
        return;
      }
      const declared = req.headers["content-length"];
      if (declared !== undefined) {
        const length = Number(declared);
        if (!Number.isFinite(length) || length < 0) {
          deny(res, 400, "Bad request", { Connection: "close" });
          return;
        }
        if (length > maxBody) {
          tooLarge(req, res);
          return;
        }
      }
      let raw: Buffer;
      try {
        raw = await readBody(req, maxBody);
      } catch (error) {
        if (error instanceof BodyTooLarge) {
          tooLarge(req, res);
        } else {
          req.destroy();
        }
        return;
      }
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        send(res, 400, jsonRpcError(-32700, "Parse error"));
        return;
      }
      if (typeof body !== "object" || body === null) {
        send(res, 400, jsonRpcError(-32600, "Invalid request"));
        return;
      }
    }

    if (stateless) {
      await handleStateless(req, res, body);
      return;
    }

    const sessionHeader = req.headers["mcp-session-id"];
    if (typeof sessionHeader === "string") {
      const entry = sessions.get(sessionHeader);
      if (entry === undefined) {
        deny(res, 404, "Session not found");
        return;
      }
      entry.lastSeen = Date.now();
      await entry.transport.handleRequest(req, res, body);
      return;
    }
    if (method === "POST" && isInitializeRequest(body)) {
      await handleInitialize(req, res, body);
      return;
    }
    deny(res, 400, "A valid Mcp-Session-Id header is required");
  };

  function tooLarge(req: IncomingMessage, res: ServerResponse): void {
    res.once("finish", () => req.destroy());
    deny(res, 413, "Request body too large", { Connection: "close" });
  }

  const removeSession = (sessionId: string): void => {
    const entry = sessions.get(sessionId);
    if (entry === undefined) {
      return;
    }
    sessions.delete(sessionId);
    void entry.server.close().catch(() => undefined);
  };

  const handleInitialize = async (req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> => {
    if (closing || sessions.size + pendingInitializations >= maxSessions) {
      deny(res, 503, "Session limit reached; retry later", { "Retry-After": "30" });
      return;
    }
    pendingInitializations += 1;
    const server = createMemoLogMcpServer({ runtime });
    let registeredId: string | undefined;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (sessionId) => {
        registeredId = sessionId;
        pendingInitializations -= 1;
        sessions.set(sessionId, { transport, server, lastSeen: Date.now() });
      },
    });
    transport.onclose = () => {
      if (registeredId !== undefined) {
        removeSession(registeredId);
      }
    };
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } finally {
      if (registeredId === undefined) {
        // The initialize request was rejected: nothing to keep.
        pendingInitializations -= 1;
        void transport.close().catch(() => undefined);
        void server.close().catch(() => undefined);
      }
    }
  };

  const handleStateless = async (req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> => {
    const server = createMemoLogMcpServer({ runtime });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    res.once("close", () => {
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };

  const requestListener = (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      try {
        // Node keeps only the first of several Host headers; a proxy and this server could then
        // disagree about the target, so ambiguity is rejected outright.
        let hostHeaders = 0;
        for (let index = 0; index < req.rawHeaders.length; index += 2) {
          if ((req.rawHeaders[index] ?? "").toLowerCase() === "host") {
            hostHeaders += 1;
          }
        }
        if (hostHeaders > 1) {
          deny(res, 400, "Bad request", { Connection: "close" });
          return;
        }
        const hostHeader = (req.headers.host ?? "").toLowerCase();
        if (!allowedHosts.has(hostHeader)) {
          deny(res, 403, "Forbidden");
          return;
        }
        const origin = req.headers.origin;
        if (origin !== undefined && !allowedOrigins.has(origin.toLowerCase())) {
          deny(res, 403, "Forbidden");
          return;
        }
        const target = req.url ?? "";
        if (!target.startsWith("/")) {
          deny(res, 400, "Bad request");
          return;
        }
        const pathname = target.split("?")[0];
        if (req.method === "OPTIONS") {
          deny(res, 405, "Method not allowed", { Allow: "GET, POST, DELETE" });
          return;
        }
        if (req.method === "GET" && pathname === "/health") {
          send(res, 200, JSON.stringify({ status: "ok", mode: "read-only", transport: "streamable-http" }));
          return;
        }
        if (token !== undefined && !tokenMatches(parseBearerToken(req.headers.authorization), token)) {
          deny(res, 401, "Unauthorized", { "WWW-Authenticate": "Bearer" });
          return;
        }
        if (pathname !== "/mcp") {
          deny(res, 404, "Not found");
          return;
        }
        await handleMcp(req, res);
      } catch (error) {
        runtime.log(`[memo-log-mcp] http error: ${error instanceof Error ? error.name : typeof error}`);
        if (!res.headersSent) {
          deny(res, 500, "Internal error", { Connection: "close" });
        } else {
          res.destroy();
        }
      }
    })();
  };

  const nodeServer = createServer(
    {
      headersTimeout: options.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS,
      requestTimeout: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      keepAliveTimeout: options.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
      maxHeaderSize: MAX_HEADER_BYTES,
      connectionsCheckingInterval: options.connectionsCheckIntervalMs ?? DEFAULT_CONNECTIONS_CHECK_INTERVAL_MS,
    },
    requestListener,
  );
  nodeServer.maxRequestsPerSocket = MAX_REQUESTS_PER_SOCKET;
  nodeServer.maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;

  await new Promise<void>((resolve, reject) => {
    nodeServer.once("error", reject);
    nodeServer.listen(requestedPort, host, () => {
      nodeServer.removeListener("error", reject);
      resolve();
    });
  });
  const port = (nodeServer.address() as AddressInfo).port;

  // Host allow-list: loopback names, the (non-wildcard) bind host, and explicit entries.
  for (const name of ["127.0.0.1", "localhost", "[::1]"]) {
    allowHostPort(name, port);
  }
  if (host !== "0.0.0.0" && host !== "::") {
    allowHostPort(formatHostForUrl(host).toLowerCase(), port);
  }
  for (const entry of extraHosts) {
    allowHostPort(entry.host, entry.port ?? port);
  }

  const sweepMs = options.sessionSweepMs ?? Math.max(1, Math.min(30_000, Math.floor(idleMs / 4)));
  const sweeper = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const [sessionId, entry] of sessions) {
      if (entry.lastSeen < cutoff) {
        void entry.transport.close().catch(() => undefined);
        removeSession(sessionId);
      }
    }
  }, sweepMs);
  sweeper.unref();

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closePromise ??= (async () => {
      closing = true;
      clearInterval(sweeper);
      const listening = new Promise<void>((resolve) => nodeServer.close(() => resolve()));
      for (const [sessionId, entry] of [...sessions]) {
        await entry.transport.close().catch(() => undefined);
        removeSession(sessionId);
      }
      nodeServer.closeIdleConnections();
      const forced = setTimeout(() => nodeServer.closeAllConnections(), CLOSE_GRACE_MS);
      forced.unref();
      await listening;
      clearTimeout(forced);
    })();
    return closePromise;
  };

  const url = `http://${formatHostForUrl(host)}:${port}`;
  const security = token === undefined ? "loopback only, no token" : "authenticated (bearer token required except GET /health)";
  log(
    `memo-log MCP server (streamable HTTP, read-only, ${stateless ? "stateless" : "stateful"}) listening on ${url}/mcp; ` +
      `security: ${security}; approved roots: ${runtime.guard.roots.length}`,
  );

  return {
    host,
    port,
    url,
    mcpUrl: `${url}/mcp`,
    runtime,
    nodeServer,
    sessionCount: () => sessions.size,
    close,
  };
}

export interface RunHttpServerOptions extends McpHttpServerOptions {
  /** Install SIGINT/SIGTERM handlers (default true). */
  handleSignals?: boolean | undefined;
}

/** Starts the server and resolves after a clean shutdown (signal or close()). */
export async function runMcpHttpServer(options: RunHttpServerOptions = {}): Promise<void> {
  const server = await startMcpHttpServer(options);
  const signals: NodeJS.Signals[] = options.handleSignals === false ? [] : ["SIGINT", "SIGTERM"];
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      for (const signal of signals) {
        process.removeListener(signal, stop);
      }
      void server.close().then(resolve, resolve);
    };
    for (const signal of signals) {
      process.once(signal, stop);
    }
    server.nodeServer.once("close", () => resolve());
  });
}
