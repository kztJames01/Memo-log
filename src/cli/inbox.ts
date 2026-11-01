// `memo-log inbox` — keyboard-first ticket review.
//
// Interactive mode requires a TTY and never contacts a model or a network. In
// scripts, `--json` (or a non-TTY stdout) prints a deterministic list instead.
import { CliError, ExitCode } from "../engine/errors.js";
import {
  checklistProgress,
  markChecklistItem,
  transitionTicket,
  type TicketAction,
} from "../engine/ticketCommands.js";
import { loadTickets } from "../engine/tickets.js";
import { filterTickets } from "../engine/contextQuery.js";
import {
  applyBrowserKey,
  clampBrowserSelection,
  createBrowserState,
  createKeyParser,
  filterBrowserTickets,
  renderBrowser,
  selectedTicket,
  type BrowserFilter,
  type BrowserState,
} from "./ticketBrowser.js";
import type { Category } from "../types/categories.js";
import type { TicketState } from "../types/ticket.js";

export interface InboxCommandOptions {
  rootDir: string;
  state?: TicketState | undefined;
  category?: Category | undefined;
  limit?: number | undefined;
  json?: boolean | undefined;
  quiet?: boolean | undefined;
  interactive?: boolean | undefined;
  board?: boolean | undefined;
}

export function loadInboxTickets(options: InboxCommandOptions) {
  if (options.state !== undefined) {
    return filterTickets(loadTickets(options.rootDir), {
      rootDir: options.rootDir,
      state: options.state,
      category: options.category,
      limit: options.limit ?? 20,
    });
  }

  const all = filterTickets(loadTickets(options.rootDir), {
    rootDir: options.rootDir,
    category: options.category,
    limit: Number.MAX_SAFE_INTEGER,
  });
  const inbox = all.filter(
    (ticket) => ticket.state === "open" || ticket.state === "needs_review",
  );
  return inbox.slice(0, options.limit ?? 20);
}

export function renderInbox(tickets: ReturnType<typeof loadInboxTickets>): string {
  if (tickets.length === 0) {
    return "Inbox empty: no tickets are waiting for review.";
  }

  const lines: string[] = [`# Inbox (${tickets.length})`, ""];
  for (const ticket of tickets) {
    const progress = checklistProgress(ticket);
    lines.push(
      `- \`${ticket.id}\` [${ticket.state}] ${ticket.title} — ${progress.done}/${progress.total} checked`,
    );
  }
  lines.push("", "Open interactively: memo-log inbox --interactive");
  return lines.join("\n");
}

function clearScreen(): string {
  return "\u001b[2J\u001b[H";
}

type InboxInput = NodeJS.ReadableStream & {
  isTTY?: boolean | undefined;
  setRawMode?: ((mode: boolean) => void) | undefined;
  setEncoding?: ((encoding: BufferEncoding) => void) | undefined;
  resume?: (() => void) | undefined;
  pause?: (() => void) | undefined;
};

export interface InboxIo {
  input?: InboxInput | undefined;
  output?: NodeJS.WritableStream | undefined;
}

function draw(state: BrowserState, output: NodeJS.WritableStream): void {
  output.write(`${clearScreen()}${renderBrowser(state, { color: true })}\n`);
}

async function promptLine(
  label: string,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): Promise<string | undefined> {
  const readline = await import("node:readline");
  const rl = readline.createInterface({ input, output });
  try {
    const answer = await new Promise<string>((resolve) => {
      rl.question(label, resolve);
    });
    const trimmed = answer.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } finally {
    rl.close();
  }
}

export async function runInteractive(
  options: InboxCommandOptions,
  io: InboxIo = {},
): Promise<number> {
  const tickets = loadTickets(options.rootDir);
  const initialFilter: BrowserFilter = options.state ?? (options.board === true ? "all" : "inbox");
  let state = createBrowserState(tickets, initialFilter, {
    category: options.category,
    limit: options.limit,
    view: options.board === true ? "board" : "list",
  });
  const input: InboxInput = io.input ?? process.stdin;
  const output: NodeJS.WritableStream = io.output ?? process.stdout;

  input.setRawMode?.(true);
  input.resume?.();
  input.setEncoding?.("utf8");
  draw(state, output);

  let closed = false;
  let chain = Promise.resolve();
  let prompting = false;
  let flushTimer: NodeJS.Timeout | undefined;
  let removeListeners = (): void => {};

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    input.setRawMode?.(false);
    input.pause?.();
    removeListeners();
    output.write("\n");
  };

  return await new Promise<number>((resolve) => {
    const handleAction = async (action: ReturnType<typeof applyBrowserKey>["action"]): Promise<void> => {
      if (action.type === "quit") {
        close();
        resolve(0);
        return;
      }
      if (action.type === "none") {
        draw(state, output);
        return;
      }

      const ticketId = action.ticketId;
      try {
        if (action.type === "toggle") {
          const ticket = state.tickets.find((entry) => entry.id === ticketId);
          const item = ticket?.checklist.find((entry) => entry.id === action.itemId);
          const status = item?.status === "done" ? "pending" : "done";
          let evidence: string | undefined;
          if (status === "done") {
            prompting = true;
            input.setRawMode?.(false);
            try {
              evidence = await promptLine(
                `Evidence for ${action.itemId} ([file:line], sha, test:<name>, log:<hash>): `,
                input,
                output,
              );
            } finally {
              input.setRawMode?.(true);
              input.resume?.();
              prompting = false;
            }
          }
          markChecklistItem({ rootDir: options.rootDir, ticketId, item: action.itemId, status, evidence });
          state = { ...state, message: `Updated ${action.itemId} → ${status}` };
        } else if (action.type === "block") {
          prompting = true;
          input.setRawMode?.(false);
          let reason: string | undefined;
          try {
            reason = await promptLine(`Reason for blocking ${ticketId}: `, input, output);
          } finally {
            input.setRawMode?.(true);
            input.resume?.();
            prompting = false;
          }
          if (reason === undefined) {
            state = { ...state, message: "Block cancelled: a reason is required." };
          } else {
            transitionTicket({ rootDir: options.rootDir, ticketId, action: "block", reason });
            state = { ...state, message: `Blocked ${ticketId}: ${reason}` };
          }
        } else {
          const transition: TicketAction = action.type;
          transitionTicket({ rootDir: options.rootDir, ticketId, action: transition });
          state = { ...state, message: `${ticketId} → ${transition}` };
        }
      } catch (error) {
        state = {
          ...state,
          message: error instanceof Error ? error.message : String(error),
        };
      }

      const latest = loadTickets(options.rootDir);
      state = clampBrowserSelection({
        ...state,
        allTickets: latest,
        tickets: filterBrowserTickets(latest, state.filter, state.scope),
        expanded: false,
        itemCursor: 0,
      });
      draw(state, output);
    };

    const parser = createKeyParser();

    const enqueue = (keys: string[]): void => {
      if (keys.length === 0) return;
      chain = chain.then(async () => {
        for (const key of keys) {
          if (closed) return;
          try {
            const result = applyBrowserKey(state, key);
            state = result.state;
            if (result.action.type === "none") {
              draw(state, output);
            } else {
              await handleAction(result.action);
            }
          } catch (error) {
            state = {
              ...state,
              message: error instanceof Error ? error.message : String(error),
            };
            draw(state, output);
          }
        }
      });
    };

    const scheduleFlush = (): void => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
      }
      flushTimer = setTimeout(() => {
        flushTimer = undefined;
        enqueue(parser.flush());
      }, 50);
      flushTimer.unref?.();
    };

    const onData = (chunk: string | Buffer): void => {
      if (closed || prompting) return;
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      enqueue(parser.feed(String(chunk)));
      if (parser.hasPending()) {
        scheduleFlush();
      }
    };

    const onEnd = (): void => {
      close();
      resolve(0);
    };

    const onError = (error: Error): void => {
      state = { ...state, message: `Input error: ${error.message}` };
      draw(state, output);
      close();
      resolve(ExitCode.RuntimeError);
    };

    removeListeners = (): void => {
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("close", onEnd);
      input.off("error", onError);
    };

    input.on("data", onData);
    input.on("end", onEnd);
    input.on("close", onEnd);
    input.on("error", onError);
  });
}

export async function runInboxCommand(options: InboxCommandOptions): Promise<number> {
  const tty = process.stdin.isTTY === true && process.stdout.isTTY === true;
  const interactive = (options.interactive ?? tty) && tty;

  if (interactive && options.json !== true) {
    return runInteractive(options);
  }

  const tickets = loadInboxTickets(options);
  if (options.json === true) {
    process.stdout.write(`${JSON.stringify(tickets, null, 2)}\n`);
    return 0;
  }
  if (options.quiet === true) {
    return 0;
  }
  process.stdout.write(`${renderInbox(tickets)}\n`);
  return 0;
}

export function assertInteractiveTicket(state: BrowserState): string {
  const ticket = selectedTicket(state);
  if (!ticket) {
    throw new CliError("No ticket selected.", ExitCode.ConfigError);
  }
  return ticket.id;
}
