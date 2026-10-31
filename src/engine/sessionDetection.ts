// Optional AI-tool session detection.
//
// The core workflow never needs this module: `session start` and `session end`
// are always explicit and reliable. Detection exists for hooks and wrappers, and
// it only looks for well-known local marker files. It never reads tool logs,
// process tables, network sockets, or credentials.
import { existsSync } from "node:fs";
import { join } from "node:path";

import { startSession } from "./sessions.js";
import { loadCurrentSession } from "./sessions.js";
import type { Session } from "../types/ticket.js";

export type AiToolHookSupport = "documented" | "none";

export interface AiToolSignature {
  id: string;
  name: string;
  /** Repo-relative marker files or directories. */
  markers: readonly string[];
  hookSupport: AiToolHookSupport;
  notes: string;
}

export interface DetectedAiTool {
  id: string;
  name: string;
  evidence: string[];
  hookSupport: AiToolHookSupport;
  notes: string;
}

export const AI_TOOL_SIGNATURES: readonly AiToolSignature[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    markers: [".claude", "CLAUDE.md"],
    hookSupport: "documented",
    notes:
      "SessionStart / SessionEnd hooks can call `memo-log session auto` and `memo-log session end`.",
  },
  {
    id: "cursor",
    name: "Cursor",
    markers: [".cursor", ".cursorrules", ".cursor/mcp.json"],
    hookSupport: "documented",
    notes:
      "Cursor has no stable session hook; use `memo-log session start` manually or a wrapper task. MCP tools work without sessions.",
  },
  {
    id: "github-copilot",
    name: "GitHub Copilot",
    markers: [".github/copilot-instructions.md"],
    hookSupport: "none",
    notes:
      "No session hooks. Use the MCP server for retrieval; sessions stay manual.",
  },
  {
    id: "opencode",
    name: "OpenCode",
    markers: [".opencode", "opencode.json", "opencode.jsonc"],
    hookSupport: "documented",
    notes:
      "An OpenCode plugin can listen for session lifecycle events and shell out to `memo-log session auto|end`.",
  },
  {
    id: "aider",
    name: "Aider",
    markers: [".aider.conf.yml", ".aider.chat.history.md", ".aider.tags.cache.v3"],
    hookSupport: "none",
    notes:
      "Aider can run shell commands from `/run`; wrap `memo-log session start|end` there or keep sessions manual.",
  },
  {
    id: "continue",
    name: "Continue",
    markers: [".continue"],
    hookSupport: "none",
    notes: "No documented session hooks; keep sessions manual.",
  },
  {
    id: "cline",
    name: "Cline",
    markers: [".clinerules"],
    hookSupport: "none",
    notes: "No documented session hooks; keep sessions manual.",
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    markers: [".gemini", "GEMINI.md"],
    hookSupport: "none",
    notes: "No documented session hooks; keep sessions manual.",
  },
  {
    id: "windsurf",
    name: "Windsurf",
    markers: [".windsurf", ".windsurfrules"],
    hookSupport: "none",
    notes: "No documented session hooks; keep sessions manual.",
  },
] as const;

export function detectAiTools(rootDir: string): DetectedAiTool[] {
  const detected: DetectedAiTool[] = [];
  for (const signature of AI_TOOL_SIGNATURES) {
    const evidence = signature.markers
      .filter((marker) => existsSync(join(rootDir, marker)))
      .sort((a, b) => a.localeCompare(b));
    if (evidence.length > 0) {
      detected.push({
        id: signature.id,
        name: signature.name,
        evidence,
        hookSupport: signature.hookSupport,
        notes: signature.notes,
      });
    }
  }
  return detected.sort((a, b) => a.id.localeCompare(b.id));
}

export interface AutoSessionOptions {
  rootDir: string;
  label?: string | undefined;
  now?: string | undefined;
}

export type AutoSessionReason = "started" | "active-session" | "no-tools";

export interface AutoSessionResult {
  started: boolean;
  reason: AutoSessionReason;
  tools: DetectedAiTool[];
  session?: Session | undefined;
}

/**
 * Start a session only when an AI tool is detected and no session is active.
 * This is called by an explicit hook (`memo-log session auto`), never by scan.
 */
export function runAutoSession(options: AutoSessionOptions): AutoSessionResult {
  const tools = detectAiTools(options.rootDir);
  const active = loadCurrentSession(options.rootDir);
  if (active && active.status === "active") {
    return { started: false, reason: "active-session", tools, session: active };
  }
  if (tools.length === 0) {
    return { started: false, reason: "no-tools", tools };
  }

  const label = options.label ?? `auto: ${tools.map((tool) => tool.id).join(",")}`;
  const started = startSession({
    rootDir: options.rootDir,
    label,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  return { started: true, reason: "started", tools, session: started.session };
}

export interface HookSnippet {
  tool: string;
  file: string;
  snippet: string;
  notes: string;
}

export function getHookSnippet(toolId: string): HookSnippet {
  switch (toolId) {
    case "claude-code":
      return {
        tool: "claude-code",
        file: ".claude/settings.json",
        notes:
          "Merge these hooks into .claude/settings.json. They are opt-in; remove them to go back to manual sessions.",
        snippet: JSON.stringify(
          {
            hooks: {
              SessionStart: [
                {
                  hooks: [
                    {
                      type: "command",
                      command: "memo-log session auto --json >/dev/null 2>&1 || true",
                    },
                  ],
                },
              ],
              SessionEnd: [
                {
                  hooks: [
                    {
                      type: "command",
                      command: "memo-log session end --json >/dev/null 2>&1 || true",
                    },
                  ],
                },
              ],
            },
          },
          null,
          2,
        ),
      };

    case "opencode":
      return {
        tool: "opencode",
        file: ".opencode/plugin/memo-log.ts",
        notes:
          "Register an OpenCode plugin that shells out on session lifecycle events. Keep the manual commands as the fallback.",
        snippet: [
          'import type { Plugin } from "@opencode-ai/plugin";',
          "",
          "export const MemoLogPlugin: Plugin = async ({ $ }) => ({",
          "  event: async ({ event }) => {",
          '    if (event.type === "session.created") {',
          '      await $`memo-log session auto --json`.catch(() => {});',
          "    }",
          '    if (event.type === "session.idle") {',
          '      await $`memo-log session end --json`.catch(() => {});',
          "    }",
          "  },",
          "});",
        ].join("\n"),
      };

    case "cursor":
      return {
        tool: "cursor",
        file: "manual",
        notes:
          "Cursor has no stable session hook. Use `memo-log session start` / `memo-log session end` manually, or wrap your Cursor launch command.",
        snippet: [
          "memo-log session start \"cursor work\" -C .",
          "# ... edit with Cursor ...",
          "memo-log session end -C .",
        ].join("\n"),
      };

    case "github-copilot":
      return {
        tool: "github-copilot",
        file: "manual",
        notes:
          "Copilot has no session hooks. Use the MCP server for retrieval and keep sessions manual.",
        snippet: [
          "memo-log session start \"copilot work\" -C .",
          "# ... edit with Copilot ...",
          "memo-log session end -C .",
        ].join("\n"),
      };

    default:
      return {
        tool: toolId,
        file: "manual",
        notes:
          "No documented hook. Use `memo-log session start` / `memo-log session end` manually.",
        snippet: "memo-log session start \"work\" -C .",
      };
  }
}
