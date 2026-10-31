---
name: memo-log
description: Browse deterministic Memo-log tickets and pull reference-anchored project context with zero model calls for the browse step. Use when the user asks about recent tickets, session summaries, "what changed", project memory, or wants verified facts about the codebase instead of re-reading whole files. Works with the local Memo-log MCP server or the memo-log CLI.
---

# Memo-log

Memo-log stores **facts, not prose**. Every checklist item and context entry is
derived mechanically from code and carries a `[file:line]` reference. There is no
model in the loop, so nothing here is a guess.

## Golden rules

1. **Browse locally first.** Prefer the MCP tools or `memo-log` CLI over reading
   whole files. They return ranked, reference-anchored slices.
2. **Never invent a reference.** If a tool does not return a `[file:line]`, do not
   claim one.
3. **`mark_checklist_item` is a write.** Call it only when the human explicitly
   asks you to tick an item. Never mark work done because you believe it is done.
4. **States are human-owned.** `open → needs_review → done`, plus `blocked`.
   Memo-log never transitions a ticket automatically. Do not "accept" or "close"
   a ticket on your own initiative.
5. **No network.** The MCP server is local stdio only. Do not attempt to reach an
   external service from this workflow.

## MCP setup

The server is a local stdio subprocess. Example client config:

```json
{
  "mcpServers": {
    "memo-log": {
      "command": "npx",
      "args": ["memo-log", "mcp", "-C", "/absolute/path/to/project"]
    }
  }
}
```

- Claude Code: put the block above in `.mcp.json` (project) or `~/.claude.json`.
- Cursor: put it in `.cursor/mcp.json`.
- OpenCode: put it in `opencode.json` under `mcp`.

Verify with a smoke test:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | npx memo-log mcp -C .
```

stdout contains JSON-RPC messages only; diagnostics go to stderr.

## Tools

| Tool | Use it for | Writes? |
|------|------------|---------|
| `list_recent_tickets` | newest tickets, optional `state` / `category` filter | no |
| `get_ticket` | one ticket: changes, checklist, artifacts, state history | no |
| `query_context` | ranked slice of `MEMO_LOG.json` (same ranking as `--export-context`); optional `structural` + `file` | no |
| `get_session_summary` | current or named session, linked ticket, state counts | no |
| `mark_checklist_item` | tick/untick one checklist item **on explicit instruction** | yes |

All tool responses are deterministic JSON. Identical inputs and identical repo
state produce byte-identical output.

### Typical calls

```jsonc
// what is waiting for review?
{ "name": "list_recent_tickets", "arguments": { "state": "open", "limit": 10 } }

// what exactly changed in this ticket?
{ "name": "get_ticket", "arguments": { "ticketId": "T-0123456789ab" } }

// what do we know about auth, cheapest first?
{ "name": "query_context", "arguments": { "category": "auth", "limit": 10 } }

// what is structurally coupled to this file?
{ "name": "query_context", "arguments": { "structural": true, "file": "src/auth/login.ts" } }
```

stdio is the default transport. `memo-log mcp --transport http` serves the same
tools over Streamable HTTP at `POST /mcp` (loopback by default; a bearer token is
required for a non-loopback bind).

## Keyboard-first browsing (no model call)

The browse step is pure local I/O. Run it yourself or ask the human to run it:

```bash
memo-log inbox            # interactive when attached to a TTY
memo-log inbox --json     # scriptable, deterministic
memo-log tickets --state open --recent
```

| Key | Action |
|-----|--------|
| `↑` / `k`, `↓` / `j` | move between tickets |
| `enter` | expand or collapse the selected ticket |
| `tab` | move between checklist items |
| `space` | toggle the selected checklist item |
| `a` | accept (`open → needs_review`) |
| `d` | mark done |
| `b` | block (prompts for a required reason) |
| `r` | reopen a blocked or done ticket |
| `f` | cycle state filter (inbox, open, needs_review, done, blocked, all) |
| `?` | help overlay |
| `q` / `esc` | quit |

Cursor has no terminal inbox; use the VS Code extension's **Tickets** view or the
`memo-log` CLI in an integrated terminal. Browsing never calls the model.

## Direct CLI equivalents

```bash
memo-log session start "auth refactor"
memo-log session end                       # materializes a ticket
memo-log ticket T-0123456789ab             # print JSON
memo-log ticket T-0123456789ab accept
memo-log ticket T-0123456789ab block "waiting on API contract"
memo-log ticket T-0123456789ab check C-1
memo-log export github --out ./issues      # writes drafts + gh script, no network
```

`memo-log export` never executes `gh` and never calls the network. The generated
`gh-commands.sh` is for a human to review and run.
