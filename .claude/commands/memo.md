---
description: Browse Memo-log tickets and pull reference-anchored context locally (no model calls)
---

Open the Memo-log ticket browser and help the human review deterministic tickets.

Do this without calling a model for the browse step:

1. If the `memo-log` MCP tools are available, call `list_recent_tickets` with
   `{ "state": "open", "limit": 10 }` and present the result as a short table:
   id, state, title, checklist progress.
2. If MCP is not configured, run the CLI instead:
   `memo-log inbox --json` (or `memo-log tickets --state open --recent --json`).
3. For the selected ticket, call `get_ticket` / `memo-log ticket <id>` and show:
   changed files with categories, checklist items with their `[file:line]`
   references, and the blocked reason if any.
4. For "what do we know about <area>", call `query_context` with a category or
   kind filter. Keep the returned references intact.
5. Tell the human how to act on it themselves:
   `memo-log inbox` for the keyboard menu, or
   `memo-log ticket <id> accept|done|block "reason"|reopen`.

Rules:

- Never invent a reference; only report refs the tools returned.
- Do not transition a ticket or mark a checklist item unless the human explicitly
  asks. `mark_checklist_item` is a write.
- The MCP server is local stdio only. Do not make network calls.
- If there are no tickets, say so and suggest
  `memo-log session start "work"` … `memo-log session end`.

Arguments: `$ARGUMENTS` may name a ticket id, a state, or a category. Apply it to
the filter above; otherwise default to open tickets.
