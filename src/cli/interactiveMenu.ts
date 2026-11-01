// Keyboard menu for `memo-log` with no arguments.
//
// The reducer is pure. The loop owns the TTY, calls the same engine functions
// as the subcommands, and prints the exact command string before and after
// each action. UI prefs never change scan or ticket bytes.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { loadEffectiveConfig } from "../engine/config.js";
import { buildQueryPayload } from "../engine/contextQuery.js";
import { CliError } from "../engine/errors.js";
import { runSessionEnd, runSessionStart, runSessionStatus } from "../engine/sessionCommands.js";
import {
  renderGithubExport,
  writeGithubExport,
  writeMarkdownExport,
} from "../engine/ticketExport.js";
import { createKeyParser } from "./ticketBrowser.js";
import { parseCategoryFilter, parseFileFilter, renderQuery } from "./query.js";
import { renderCompact, runCompact } from "./compact.js";
import { runInteractive as runInbox } from "./inbox.js";
import {
  loadSessionPrefs,
  saveSessionPrefs,
  type SessionPrefs,
} from "./sessionPrefs.js";

export type MenuName = "root" | "session" | "query" | "export";

export interface MenuItem {
  id: string;
  label: string;
  command: string;
}

export const ROOT_MENU: readonly MenuItem[] = [
  {
    id: "session",
    label: "Start/continue session",
    command: "memo-log session start | memo-log session status | memo-log session end",
  },
  {
    id: "tickets",
    label: "Review tickets",
    command: "memo-log inbox",
  },
  {
    id: "query",
    label: "Query context",
    command: "memo-log query --category <category> | memo-log query --structural --file <path>",
  },
  {
    id: "compact",
    label: "Compact",
    command: "memo-log compact --dry-run",
  },
  {
    id: "export",
    label: "Export",
    command: "memo-log export markdown | memo-log export github",
  },
  {
    id: "conflicts",
    label: "View conflicts",
    command: "memo-log scan --agent-ui",
  },
  {
    id: "settings",
    label: "Settings",
    command: "read .memolog.json",
  },
  {
    id: "review",
    label: "Local review page",
    command: "memo-log review",
  },
];

export const SESSION_MENU: readonly MenuItem[] = [
  { id: "session-start", label: "Start session", command: "memo-log session start <label>" },
  { id: "session-status", label: "Session status", command: "memo-log session status" },
  { id: "session-end", label: "End session", command: "memo-log session end" },
];

export const QUERY_MENU: readonly MenuItem[] = [
  { id: "query-category", label: "Query by category", command: "memo-log query --category <category>" },
  { id: "query-file", label: "Query by file", command: "memo-log query --structural --file <path>" },
];

export const EXPORT_MENU: readonly MenuItem[] = [
  { id: "export-markdown", label: "Export markdown", command: "memo-log export markdown" },
  { id: "export-github", label: "Export GitHub drafts", command: "memo-log export github" },
];

export type PendingAction =
  | { type: "inbox" }
  | { type: "session-status" }
  | { type: "session-end" }
  | { type: "session-start"; label: string }
  | { type: "query-category"; category: string }
  | { type: "query-file"; file: string }
  | { type: "compact-dry" }
  | { type: "compact-apply" }
  | { type: "export-markdown" }
  | { type: "export-github" }
  | { type: "conflicts" }
  | { type: "settings" }
  | { type: "review" };

export type PromptKind = "session-label" | "query-category" | "query-file";

export interface InteractiveState {
  menu: MenuName;
  selected: number;
  help: boolean;
  prompt: { kind: PromptKind; value: string } | null;
  pending: PendingAction | null;
  result: { command: string; body: string; offerCompact: boolean } | null;
  filter: string;
  message?: string | undefined;
}

export type MenuEffect =
  | { type: "none" }
  | { type: "quit" }
  | { type: "execute"; action: PendingAction }
  | { type: "open-inbox" };

export interface MenuKeyResult {
  state: InteractiveState;
  effect: MenuEffect;
}

export function menuItems(menu: MenuName): readonly MenuItem[] {
  switch (menu) {
    case "session":
      return SESSION_MENU;
    case "query":
      return QUERY_MENU;
    case "export":
      return EXPORT_MENU;
    default:
      return ROOT_MENU;
  }
}

export function quoteArg(value: string): string {
  if (/^[A-Za-z0-9._/-]+$/.test(value)) {
    return value;
  }
  return JSON.stringify(value);
}

export function commandFor(action: PendingAction): string {
  switch (action.type) {
    case "inbox":
      return "memo-log inbox";
    case "session-status":
      return "memo-log session status";
    case "session-end":
      return "memo-log session end";
    case "session-start":
      return action.label.length > 0
        ? `memo-log session start ${quoteArg(action.label)}`
        : "memo-log session start";
    case "query-category":
      return `memo-log query --category ${quoteArg(action.category)}`;
    case "query-file":
      return `memo-log query --structural --file ${quoteArg(action.file)}`;
    case "compact-dry":
      return "memo-log compact --dry-run";
    case "compact-apply":
      return "memo-log compact";
    case "export-markdown":
      return "memo-log export markdown";
    case "export-github":
      return "memo-log export github";
    case "conflicts":
      return "memo-log scan --agent-ui";
    case "settings":
      return "read .memolog.json";
    case "review":
      return "memo-log review";
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
}

export function createInteractiveState(prefs: SessionPrefs = { schema: 1 }): InteractiveState {
  const lastMenu = prefs.lastMenu ?? "session";
  const index = ROOT_MENU.findIndex((item) => item.id === lastMenu);
  return {
    menu: "root",
    selected: index >= 0 ? index : 0,
    help: false,
    prompt: null,
    pending: null,
    result: null,
    filter: prefs.filter ?? "",
  };
}

export function prefsFromState(state: InteractiveState): SessionPrefs {
  const lastMenu = state.menu === "root"
    ? ROOT_MENU[state.selected]?.id ?? "session"
    : state.menu;
  return {
    schema: 1,
    lastMenu,
    ...(state.filter.length > 0 ? { filter: state.filter } : {}),
  };
}

function clamp(index: number, length: number): number {
  if (length <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(index, length - 1));
}

function withMessage(state: InteractiveState, message: string): InteractiveState {
  return { ...state, message };
}

function activateItem(state: InteractiveState, item: MenuItem): MenuKeyResult {
  switch (item.id) {
    case "session":
      return {
        state: { ...state, menu: "session", selected: 0, message: undefined },
        effect: { type: "none" },
      };
    case "query":
      return {
        state: { ...state, menu: "query", selected: 0, message: undefined },
        effect: { type: "none" },
      };
    case "export":
      return {
        state: { ...state, menu: "export", selected: 0, message: undefined },
        effect: { type: "none" },
      };
    case "tickets":
      return {
        state: { ...state, pending: { type: "inbox" }, result: null, message: undefined },
        effect: { type: "none" },
      };
    case "compact":
      return {
        state: { ...state, pending: { type: "compact-dry" }, result: null, message: undefined },
        effect: { type: "none" },
      };
    case "conflicts":
      return {
        state: { ...state, pending: { type: "conflicts" }, result: null, message: undefined },
        effect: { type: "none" },
      };
    case "settings":
      return {
        state: { ...state, pending: { type: "settings" }, result: null, message: undefined },
        effect: { type: "none" },
      };
    case "review":
      return {
        state: { ...state, pending: { type: "review" }, result: null, message: undefined },
        effect: { type: "none" },
      };
    case "session-status":
      return {
        state: { ...state, pending: { type: "session-status" }, result: null, message: undefined },
        effect: { type: "none" },
      };
    case "session-end":
      return {
        state: { ...state, pending: { type: "session-end" }, result: null, message: undefined },
        effect: { type: "none" },
      };
    case "session-start":
      return {
        state: {
          ...state,
          prompt: { kind: "session-label", value: "" },
          pending: null,
          result: null,
          message: undefined,
        },
        effect: { type: "none" },
      };
    case "query-category":
      return {
        state: {
          ...state,
          prompt: { kind: "query-category", value: state.filter },
          pending: null,
          result: null,
          message: undefined,
        },
        effect: { type: "none" },
      };
    case "query-file":
      return {
        state: {
          ...state,
          prompt: { kind: "query-file", value: state.filter },
          pending: null,
          result: null,
          message: undefined,
        },
        effect: { type: "none" },
      };
    case "export-markdown":
      return {
        state: { ...state, pending: { type: "export-markdown" }, result: null, message: undefined },
        effect: { type: "none" },
      };
    case "export-github":
      return {
        state: { ...state, pending: { type: "export-github" }, result: null, message: undefined },
        effect: { type: "none" },
      };
    default:
      return { state, effect: { type: "none" } };
  }
}

function submitPrompt(state: InteractiveState): MenuKeyResult {
  const prompt = state.prompt;
  if (!prompt) {
    return { state, effect: { type: "none" } };
  }
  const value = prompt.value.trim();
  if (prompt.kind === "session-label") {
    return {
      state: {
        ...state,
        prompt: null,
        pending: { type: "session-start", label: value },
        message: undefined,
      },
      effect: { type: "none" },
    };
  }
  if (value.length === 0) {
    return {
      state: withMessage(state, "Enter a value, or press esc to cancel."),
      effect: { type: "none" },
    };
  }
  if (prompt.kind === "query-category") {
    try {
      parseCategoryFilter(value);
    } catch (error) {
      return {
        state: withMessage(state, error instanceof Error ? error.message : String(error)),
        effect: { type: "none" },
      };
    }
    return {
      state: {
        ...state,
        prompt: null,
        filter: value,
        pending: { type: "query-category", category: value },
        message: undefined,
      },
      effect: { type: "none" },
    };
  }
  try {
    parseFileFilter(value);
  } catch (error) {
    return {
      state: withMessage(state, error instanceof Error ? error.message : String(error)),
      effect: { type: "none" },
    };
  }
  return {
    state: {
      ...state,
      prompt: null,
      filter: value,
      pending: { type: "query-file", file: value },
      message: undefined,
    },
    effect: { type: "none" },
  };
}

function goBack(state: InteractiveState): MenuKeyResult {
  if (state.help) {
    return { state: { ...state, help: false }, effect: { type: "none" } };
  }
  if (state.prompt) {
    return { state: { ...state, prompt: null, message: undefined }, effect: { type: "none" } };
  }
  if (state.pending) {
    return { state: { ...state, pending: null, message: undefined }, effect: { type: "none" } };
  }
  if (state.result) {
    return { state: { ...state, result: null, message: undefined }, effect: { type: "none" } };
  }
  if (state.menu !== "root") {
    const parentIndex = ROOT_MENU.findIndex((item) => item.id === state.menu);
    return {
      state: {
        ...state,
        menu: "root",
        selected: parentIndex >= 0 ? parentIndex : 0,
        message: undefined,
      },
      effect: { type: "none" },
    };
  }
  return { state, effect: { type: "quit" } };
}

export function applyMenuKey(state: InteractiveState, key: string): MenuKeyResult {
  if ((key === "q" || key === "Q") && !state.prompt) {
    return { state, effect: { type: "quit" } };
  }

  if (state.help) {
    return { state: { ...state, help: false }, effect: { type: "none" } };
  }

  if (key === "escape") {
    return goBack(state);
  }

  if (key === "?" && !state.prompt) {
    return { state: { ...state, help: true }, effect: { type: "none" } };
  }

  if (state.prompt) {
    if (key === "enter") {
      return submitPrompt(state);
    }
    if (key === "backspace" || key === "\u007f" || key === "\b") {
      return {
        state: {
          ...state,
          prompt: { ...state.prompt, value: state.prompt.value.slice(0, -1) },
          message: undefined,
        },
        effect: { type: "none" },
      };
    }
    if (key.length === 1 && key >= " " && key !== "\u001b") {
      return {
        state: {
          ...state,
          prompt: { ...state.prompt, value: state.prompt.value + key },
          message: undefined,
        },
        effect: { type: "none" },
      };
    }
    return { state, effect: { type: "none" } };
  }

  if (state.result?.offerCompact && (key === "y" || key === "Y")) {
    return {
      state: {
        ...state,
        result: null,
        pending: { type: "compact-apply" },
        message: undefined,
      },
      effect: { type: "none" },
    };
  }

  if (state.result) {
    if (key === "enter") {
      return { state: { ...state, result: null }, effect: { type: "none" } };
    }
    return { state, effect: { type: "none" } };
  }

  if (state.pending) {
    if (key === "enter") {
      if (state.pending.type === "inbox") {
        return {
          state: { ...state, pending: null },
          effect: { type: "open-inbox" },
        };
      }
      return {
        state,
        effect: { type: "execute", action: state.pending },
      };
    }
    return { state, effect: { type: "none" } };
  }

  const items = menuItems(state.menu);
  const digit = /^[1-9]$/.test(key) ? Number(key) - 1 : -1;
  if (digit >= 0 && digit < items.length) {
    const selected = { ...state, selected: digit };
    const item = items[digit];
    return item ? activateItem(selected, item) : { state: selected, effect: { type: "none" } };
  }

  if (key === "up" || key === "k") {
    return {
      state: { ...state, selected: clamp(state.selected - 1, items.length), message: undefined },
      effect: { type: "none" },
    };
  }
  if (key === "down" || key === "j") {
    return {
      state: { ...state, selected: clamp(state.selected + 1, items.length), message: undefined },
      effect: { type: "none" },
    };
  }
  if (key === "enter") {
    const item = items[state.selected];
    return item ? activateItem(state, item) : { state, effect: { type: "none" } };
  }

  return { state, effect: { type: "none" } };
}

function helpLines(): string[] {
  return [
    "Keys",
    "  ↑/k  ↓/j     move",
    "  1-9          choose that item",
    "  enter        open or run the highlighted command",
    "  esc          back (quit from the root menu)",
    "  q            quit",
    "  ?            this help",
    "  y            after a compact dry-run, review memo-log compact",
    "",
    "Commands",
    "  memo-log session start [label]",
    "  memo-log session status",
    "  memo-log session end",
    "  memo-log inbox",
    "  memo-log query --category <category>",
    "  memo-log query --structural --file <path>",
    "  memo-log compact --dry-run",
    "  memo-log compact",
    "  memo-log export markdown",
    "  memo-log export github",
    "  memo-log scan --agent-ui",
  ];
}

export function renderMenu(state: InteractiveState): string {
  const lines: string[] = ["memo-log", ""];

  if (state.prompt) {
    const label = state.prompt.kind === "session-label"
      ? "Session label (empty starts an unlabeled session)"
      : state.prompt.kind === "query-category"
        ? "Category"
        : "Relative file path";
    lines.push(label, `> ${state.prompt.value}_`, "", "enter confirms · esc cancels");
  } else if (state.pending) {
    lines.push("Will run:", `  ${commandFor(state.pending)}`, "", "enter runs it · esc cancels");
  } else if (state.result) {
    lines.push(`Ran: ${state.result.command}`, "", state.result.body);
    if (state.result.body.trim().length === 0) {
      lines.push("No output.");
    }
    if (state.result.offerCompact) {
      lines.push("", "Dry-run only. Press y to review `memo-log compact`, then enter to apply it.");
    }
    lines.push("", "esc returns to the menu");
  } else {
    const items = menuItems(state.menu);
    const title = state.menu === "root" ? "Menu" : state.menu;
    lines.push(title, "");
    items.forEach((item, index) => {
      const marker = index === state.selected ? ">" : " ";
      lines.push(`${marker} ${index + 1}. ${item.label}`);
      lines.push(`     ${item.command}`);
    });
    if (items.length === 0) {
      lines.push("Nothing to show.");
    }
    lines.push("", "↑/↓ move · enter or a number selects · ? help · q quits");
  }

  if (state.message !== undefined) {
    lines.push("", state.message);
  }
  if (state.help) {
    lines.push("", ...helpLines());
  }
  return lines.join("\n");
}

export function renderCompactHelp(): string {
  return [
    "memo-log — local MCP server and interactive CLI for reference-anchored tickets.",
    "",
    "  npx memo-log                 keyboard menu when stdin is a TTY",
    "  memo-log mcp -C <dir>        MCP server over stdio",
    "  memo-log scan [dir]          generate MEMO_LOG for CI and scripts",
    "",
    "  memo-log --help              every command",
  ].join("\n");
}

export type MenuInput = NodeJS.ReadableStream & {
  isTTY?: boolean | undefined;
  setRawMode?: ((mode: boolean) => void) | undefined;
  setEncoding?: ((encoding: BufferEncoding) => void) | undefined;
  resume?: (() => void) | undefined;
  pause?: (() => void) | undefined;
};

export interface InteractiveMenuOptions {
  rootDir: string;
  input?: MenuInput | undefined;
  output?: NodeJS.WritableStream | undefined;
}

function clearScreen(): string {
  return "\u001b[2J\u001b[H";
}

async function executeAction(rootDir: string, action: PendingAction): Promise<{
  body: string;
  offerCompact: boolean;
}> {
  const loaded = await loadEffectiveConfig({ targetDir: rootDir });
  const projectRoot = loaded.rootDir;
  if (action.type === "session-start" || action.type === "session-end" || action.type === "session-status") {
    // #region agent log
    fetch("http://127.0.0.1:7760/ingest/54e021d6-904f-4736-8544-68451fde7190", { method: "POST", headers: { "Content-Type": "application/json", "X-Debug-Session-Id": "8092ff" }, body: JSON.stringify({ sessionId: "8092ff", location: "interactiveMenu.ts:executeAction", message: "menu session action", data: { action: action.type, menuRoot: rootDir, projectRoot, sameRoot: rootDir === projectRoot }, timestamp: Date.now(), hypothesisId: "B" }) }).catch(() => {});
    // #endregion
  }

  switch (action.type) {
    case "session-start": {
      const result = runSessionStart({
        rootDir: projectRoot,
        ...(action.label.length > 0 ? { label: action.label } : {}),
      });
      const label = result.session.label ? ` (${result.session.label})` : "";
      return { body: `Session started: ${result.session.id}${label}`, offerCompact: false };
    }
    case "session-status": {
      const result = runSessionStatus(projectRoot);
      if (!result.session) {
        return {
          body: "No session found.\nStart one with memo-log session start <label>.",
          offerCompact: false,
        };
      }
      const lines = [
        `${result.session.id} [${result.session.status}] started ${result.session.startedAt}`,
      ];
      if (result.session.endedAt) {
        lines.push(`ended ${result.session.endedAt}`);
      }
      if (result.session.ticketId) {
        lines.push(`ticket ${result.session.ticketId}`);
      }
      return { body: lines.join("\n"), offerCompact: false };
    }
    case "session-end": {
      const result = await runSessionEnd({ loadedConfig: loaded });
      if (!result.ticket) {
        return {
          body: `Session ended: ${result.session.id} (no structural changes)`,
          offerCompact: false,
        };
      }
      return {
        body: [
          `Session ended: ${result.session.id}`,
          `Ticket: ${result.ticket.ticket.id}`,
          `Ticket JSON: ${result.ticket.jsonPath}`,
          `Ticket Markdown: ${result.ticket.markdownPath}`,
        ].join("\n"),
        offerCompact: false,
      };
    }
    case "query-category":
    case "query-file": {
      const payload = buildQueryPayload({
        rootDir: projectRoot,
        jsonPath: loaded.config.output.json,
        structural: action.type === "query-file",
        ...(action.type === "query-category" ? { category: action.category } : { file: action.file }),
        audience: "tech",
        weights: loaded.config.ranking.weights,
      });
      const rendered = renderQuery(payload);
      return { body: rendered, offerCompact: false };
    }
    case "compact-dry": {
      const result = runCompact({ rootDir: projectRoot, dryRun: true });
      return { body: renderCompact(result), offerCompact: true };
    }
    case "compact-apply": {
      const result = runCompact({ rootDir: projectRoot, dryRun: false });
      return { body: renderCompact(result), offerCompact: false };
    }
    case "export-markdown": {
      const path = writeMarkdownExport({ rootDir: projectRoot });
      return {
        body: `Ticket export: ${path}\nmemo-log wrote the file and did not run gh.`,
        offerCompact: false,
      };
    }
    case "export-github": {
      const result = writeGithubExport({ rootDir: projectRoot });
      return {
        body: `${renderGithubExport(result)}\nmemo-log wrote drafts only. It did not run gh or use the network.`,
        offerCompact: false,
      };
    }
    case "conflicts": {
      const reportPath = join(projectRoot, "MEMO_LOG_CONFLICTS.md");
      if (!existsSync(reportPath)) {
        return {
          body: [
            "No conflict report yet.",
            "Run memo-log scan --agent-ui to compare the current tree with the last agent-ui snapshot.",
            "The first run only stores a baseline. Run it again after the next scan to list conflicts.",
          ].join("\n"),
          offerCompact: false,
        };
      }
      const text = readFileSync(reportPath, "utf8");
      const clipped = text.split("\n").slice(0, 80).join("\n");
      const suffix = text.split("\n").length > 80 ? "\n… report truncated in the menu. Open MEMO_LOG_CONFLICTS.md for the full file." : "";
      return { body: `${clipped}${suffix}`, offerCompact: false };
    }
    case "settings": {
      const configPath = join(projectRoot, ".memolog.json");
      const prefsPath = join(projectRoot, ".memo-log", "session-prefs.json");
      const lines = [
        `Project config: ${configPath}`,
        `UI prefs: ${prefsPath}`,
        "",
        "Ranking weights and scan output come from .memolog.json.",
        "This menu stores only the last menu item and query filter. It does not change them.",
      ];
      if (!existsSync(configPath)) {
        lines.push("", "No .memolog.json yet. Create one with memo-log init.");
      }
      return { body: lines.join("\n"), offerCompact: false };
    }
    case "review":
      return {
        body: [
          "The review page is a long-running local server, so it runs from its own command.",
          "Quit this menu and run:",
          "",
          "  memo-log review                 read-only",
          "  memo-log review --allow-writes  approve, bounce, check items",
          "",
          "In VS Code or Cursor, open the printed URL with Simple Browser: Show.",
        ].join("\n"),
        offerCompact: false,
      };
    case "inbox":
      return { body: "Opened memo-log inbox.", offerCompact: false };
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
}

export async function runInteractiveMenu(options: InteractiveMenuOptions): Promise<number> {
  const input: MenuInput = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  let state = createInteractiveState(loadSessionPrefs(options.rootDir));
  const parser = createKeyParser();

  const persist = (): void => {
    saveSessionPrefs(options.rootDir, prefsFromState(state));
  };

  const draw = (): void => {
    output.write(`${clearScreen()}${renderMenu(state)}\n`);
  };

  input.setRawMode?.(true);
  input.resume?.();
  input.setEncoding?.("utf8");
  persist();
  draw();

  return await new Promise<number>((resolve) => {
    let closed = false;
    let chain = Promise.resolve();
    let flushTimer: NodeJS.Timeout | undefined;
    let paused = false;

    const detach = (): void => {
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("close", onEnd);
      input.off("error", onError);
    };

    const close = (code: number): void => {
      if (closed) {
        return;
      }
      closed = true;
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      input.setRawMode?.(false);
      input.pause?.();
      detach();
      output.write("\n");
      resolve(code);
    };

    const applyKeys = async (keys: string[]): Promise<void> => {
      for (const key of keys) {
        if (closed) {
          return;
        }
        const result = applyMenuKey(state, key);
        state = result.state;
        if (result.effect.type === "quit") {
          persist();
          close(0);
          return;
        }
        if (result.effect.type === "open-inbox") {
          paused = true;
          input.setRawMode?.(false);
          detach();
          try {
            await runInbox(
              { rootDir: options.rootDir, interactive: true },
              { input, output },
            );
          } catch (error) {
            state = {
              ...state,
              result: {
                command: "memo-log inbox",
                body: error instanceof Error ? error.message : String(error),
                offerCompact: false,
              },
            };
          }
          input.on("data", onData);
          input.on("end", onEnd);
          input.on("close", onEnd);
          input.on("error", onError);
          input.setRawMode?.(true);
          input.resume?.();
          paused = false;
          persist();
          draw();
          continue;
        }
        if (result.effect.type === "execute") {
          const command = commandFor(result.effect.action);
          try {
            const executed = await executeAction(options.rootDir, result.effect.action);
            state = {
              ...state,
              pending: null,
              result: { command, body: executed.body, offerCompact: executed.offerCompact },
              message: undefined,
            };
          } catch (error) {
            const body = error instanceof CliError || error instanceof Error
              ? error.message
              : String(error);
            state = {
              ...state,
              pending: null,
              result: {
                command,
                body: body.length > 0 ? body : "Command failed.",
                offerCompact: false,
              },
            };
          }
        }
        persist();
        draw();
      }
    };

    const enqueue = (keys: string[]): void => {
      if (keys.length === 0 || closed) {
        return;
      }
      chain = chain.then(() => applyKeys(keys));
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

    function onData(chunk: string | Buffer): void {
      if (closed || paused) {
        return;
      }
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      enqueue(parser.feed(String(chunk)));
      if (parser.hasPending()) {
        scheduleFlush();
      }
    }

    function onEnd(): void {
      close(0);
    }

    function onError(error: Error): void {
      state = { ...state, message: `Input error: ${error.message}` };
      draw();
      close(1);
    }

    input.on("data", onData);
    input.on("end", onEnd);
    input.on("close", onEnd);
    input.on("error", onError);
  });
}
