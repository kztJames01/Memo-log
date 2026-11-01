// Local write coordinator. Binds loopback or a Unix socket only.
//
// Ticket transitions and checklist updates can be sent as one JSON object per
// line. Scan and session materialization still write their own files; this
// process is the writer for later human and agent state changes when it is up.
import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, unlinkSync } from "node:fs";

import { CliError, ExitCode } from "./errors.js";
import { markChecklistItem, parseTicketAction, transitionTicket } from "./ticketCommands.js";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

export function assertServeHost(host: string): void {
  if (!LOOPBACK.has(host)) {
    throw new CliError(
      `serve refuses to bind "${host}". Use 127.0.0.1, localhost, ::1, or a Unix socket.`,
      ExitCode.ConfigError,
    );
  }
}

export interface ServeOptions {
  rootDir: string;
  host?: string | undefined;
  port?: number | undefined;
  socketPath?: string | undefined;
}

export interface ServeHandle {
  address: string;
  close: () => Promise<void>;
}

export function startServe(options: ServeOptions): Promise<ServeHandle> {
  const socketPath = options.socketPath;
  const host = options.host ?? "127.0.0.1";
  if (socketPath === undefined) {
    assertServeHost(host);
  }

  const server = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 1_000_000) {
        socket.end(`${JSON.stringify({ ok: false, error: "Request line exceeds 1 MiB." })}\n`);
        buffer = "";
        return;
      }
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        reply(socket, line, options.rootDir);
        newline = buffer.indexOf("\n");
      }
    });
  });

  return new Promise((resolve, reject) => {
    const fail = (error: Error): void => {
      reject(new CliError(`Unable to start serve: ${error.message}`, ExitCode.ConfigError));
    };
    server.once("error", fail);
    const listening = (): void => {
      server.off("error", fail);
      if (socketPath !== undefined) {
        try {
          chmodSync(socketPath, 0o600);
        } catch {
          // Windows sockets do not support chmod; the bind itself is local.
        }
      }
      resolve({
        address: socketPath ?? `${host}:${boundPort(server)}`,
        close: () => closeServer(server, socketPath),
      });
    };
    if (socketPath !== undefined) {
      try {
        unlinkSync(socketPath);
      } catch {
        // No previous socket.
      }
      server.listen(socketPath, listening);
      return;
    }
    server.listen(options.port ?? 0, host, listening);
  });
}

function boundPort(server: Server): number {
  const address = server.address();
  return address !== null && typeof address === "object" ? address.port : 0;
}

function closeServer(server: Server, socketPath: string | undefined): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      if (socketPath !== undefined) {
        try {
          unlinkSync(socketPath);
        } catch {
          // Already gone.
        }
      }
      resolve();
    });
  });
}

function reply(socket: Socket, line: string, rootDir: string): void {
  if (line.trim().length === 0) return;
  let body: Record<string, unknown>;
  try {
    body = handleOp(line, rootDir);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Command failed.";
    body = { ok: false, error: message };
  }
  socket.write(`${JSON.stringify(body)}\n`);
}

function handleOp(line: string, rootDir: string): Record<string, unknown> {
  const parsed = JSON.parse(line) as { op?: string; ticketId?: string; action?: string; reason?: string; item?: string; evidence?: string; status?: "pending" | "done" };
  if (parsed.op === "ping") {
    return { ok: true, op: "ping" };
  }
  if (parsed.op === "transition") {
    const action = parseTicketAction(parsed.action);
    if (action === undefined || parsed.ticketId === undefined) {
      throw new CliError("transition requires ticketId and action.", ExitCode.ConfigError);
    }
    const result = transitionTicket({
      rootDir,
      ticketId: parsed.ticketId,
      action,
      ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
      actor: "human",
    });
    return { ok: true, state: result.ticket.state, previous: result.previousState };
  }
  if (parsed.op === "checklist") {
    if (parsed.ticketId === undefined || parsed.item === undefined) {
      throw new CliError("checklist requires ticketId and item.", ExitCode.ConfigError);
    }
    const result = markChecklistItem({
      rootDir,
      ticketId: parsed.ticketId,
      item: parsed.item,
      ...(parsed.status !== undefined ? { status: parsed.status } : {}),
      ...(parsed.evidence !== undefined ? { evidence: parsed.evidence } : {}),
    });
    return { ok: true, changed: result.changed, status: result.item.status };
  }
  throw new CliError(`Unknown serve op "${String(parsed.op)}".`, ExitCode.ConfigError);
}
