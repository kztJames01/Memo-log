# memo-log Workflow Guide

This guide explains how individual developers, teams, and AI coding agents use `memo-log` day-to-day for deterministic, hash-verified project memory, structural code-memory graphs, and human-in-the-loop ticket review.

---

## 1. Installation & Setup

### Option A: One-line Bash Installer (macOS / Linux)
```bash
curl -fsSL https://memo-log.netlify.app/install | bash
```

### Option B: npm / npx
```bash
npm install -g memo-log
# or run without installing globally:
npx memo-log init
```

### Initialize a Repository
From the root of your Git repository:
```bash
memo-log init
memo-log scan
```
- `memo-log init` creates `.memo-log/` (for tickets, sessions, cards, and the structural graph) and initial baseline files.
- `memo-log scan` parses the codebase deterministically into AST extracts (`MEMO_LOG.json`, `MEMO_LOG.md`, `MEMO_LOG_DEPS.md`) with SHA-256 integrity hashes.

---

## 2. Core Developer Loop (Sessions & Tickets)

`memo-log` tracks work in explicit sessions and generates reference-anchored tickets (`[file:line]`) from actual code diffs—never LLM guesses.

```bash
# 1. Start a work session before making changes
memo-log session start "refactor auth token validation"

# 2. Write code, add tests, or pair with an AI agent
# ...

# 3. Scan and end the session to materialize a deterministic ticket
memo-log scan
memo-log session end
```

When a session ends, `memo-log` compares the post-session AST against the baseline and creates a ticket (`T-<12 hex chars>`) in `.memo-log/tickets/` with:
- **`changes`**: Added, modified, and removed files, exports, and signatures with impact scores.
- **`checklist` (`Repo-check`)**: Mechanically derived verification items anchored to `[file:line]`.
- **`state`**: Starts in `open` or `needs_review`.

---

## 3. Reviewing Work (CLI, TUI & Localhost Web UI)

### Interactive Terminal Menu & Board View
Run `memo-log` with no arguments in any terminal to launch the interactive TTY menu, or jump directly to the ticket browser:
```bash
memo-log                     # Interactive TTY home menu
memo-log tickets             # Interactive TUI ticket list (press 'v' to toggle Board view)
memo-log tickets --board     # Four-column terminal Kanban board (open | needs_review | blocked | done)
memo-log inbox               # Morning review queue (Needs Review + Blocked + Recent Activity)
memo-log inbox --board       # Compact four-column board summary
```

### Localhost Review Web UI (`memo-log review`)
For a richer visual review inspired by Linear/OpenCode while staying 100% offline:
```bash
memo-log review
```
- Binds strictly to `127.0.0.1` on an ephemeral port with a one-time 32-byte URL token (`/t/<token>/...`).
- Enforces `Host`/`Origin` CSRF checks and `Content-Security-Policy` (`default-src 'none'`, zero external fonts/CDNs/scripts).
- Includes five keyboard-first views (`j`/`k` navigate, `a` approve, `b` bounce, `x` toggle checklist, `g` then `i`/`b`/`l`/`c`/`g` to switch views):
  - **Inbox** (`/inbox`): Needs Review queue + Blocked tickets + Activity timeline.
  - **Board** (`/board`): 4-column Kanban (`open`, `needs_review`, `blocked`, `done`).
  - **List** (`/list`): Grouped status rows with priority, impact score, and checklist progress.
  - **Cards** (`/cards`): User-authored memory cards (`preference`, `decision`, `constraint`, `convention`).
  - **Graph** (`/graph`): 1–2 hop Mermaid neighborhood visualizer rendered locally.
- **Live Signal WebSocket**: While `memo-log review` is running, ticket writes from that page, the CLI, MCP, or `memo-log serve` send `{ type: "changed", target, hash }` over `ws://127.0.0.1:<port>/t/<token>/ws`. The page refetches. The signal is not a data dump.

---

## 4. Completing Checklist Items with Evidence

Every checklist item requires machine-checkable evidence (`[file:line]`, a git commit SHA, `test:<name>`, or `log:<hash>`) before a ticket can be accepted (`done`):

```bash
# Mark item c1 done with a file:line or test citation
memo-log ticket check T-0123456789ab c1 --evidence "[src/auth/login.ts:42]"

# Approve the ticket once all checklist items are verified
memo-log ticket accept T-0123456789ab

# Bounce blocks the ticket. A reason is required. Reopen moves it back to needs review.
memo-log ticket bounce T-0123456789ab "Waiting on upstream OAuth schema"
memo-log ticket reopen T-0123456789ab
```

---

## 5. Typed Memory Cards (`memo-log card`)

Record durable architectural decisions, constraints, conventions, and preferences anchored to `[file:line]` or ticket IDs:

```bash
# Add a decision card scoped to a folder
memo-log card add \
  --type decision \
  --content "All inbound HTTP handlers must bind to 127.0.0.1 and verify Origin." \
  --ref "src/server/reviewServer.ts:1" \
  --scope folder \
  --target "src/server"

# Supersede an older card without deleting history
memo-log card add \
  --type decision \
  --content "Enforce Origin + Sec-WebSocket-Key validation on HTTP and WS upgrades." \
  --ref "src/server/reviewServer.ts:120" \
  --scope folder \
  --target "src/server" \
  --replaces C-0123456789ab

# List active cards
memo-log card list
```

---

## 6. Deterministic Structural Graph (`memo-log graph`)

Phase G builds a content-addressed structural graph (`.memo-log/graph.json`) over `File`, `Symbol`, `Ticket`, `Session`, `Card`, and `Dependency` nodes:

```bash
# Build or incrementally update .memo-log/graph.json
memo-log graph build

# Rebuild from scratch and verify SHA-256 integrity hash parity
memo-log graph verify

# Ranked k-hop traversal (depth <= 3) with explainable score breakdown
memo-log graph query "src/server/reviewServer.ts" --depth 2 --limit 15

# Deterministic shortest path between two nodes
memo-log graph path "src/cli/runCli.ts" "src/engine/graph.ts"

# Token-budgeted context pack with LongContextReorder (anchors at start & end)
memo-log graph pack "src/server/reviewServer.ts" --budget 1200

# 1–2 hop Mermaid neighborhood diagram
memo-log graph mermaid "src/server/reviewServer.ts" --depth 1
```

---

## 7. Connecting AI Agents via MCP (`memo-log mcp`)

Configure Claude Code, Cursor, Windsurf, or OpenCode to run `memo-log mcp` over `stdio`:

```json
{
  "mcpServers": {
    "memo-log": {
      "command": "memo-log",
      "args": ["mcp", "--allow-writes"]
    }
  }
}
```

### Exposed MCP Tools
- **Read tools (always enabled)**:
  - `list_recent_tickets`: Compact ticket summaries with `[file:line]` references.
  - `get_ticket`: Full ticket JSON + markdown checklist.
  - `query_context`: Ranked symbol/file search with token budgeting.
  - `get_session_summary`: Active session, latest ticket, and state counts.
  - `list_cards`: Scoped memory cards (`preference`, `decision`, `constraint`, `convention`).
  - `graph_query`: Ranked `k`-hop neighborhood with explainable score breakdown.
  - `graph_path`: Shortest structural path between two symbols/files/tickets.
  - `context_pack`: Token-budgeted, `LongContextReorder`-sorted subgraph + cards.
  - `review_open`: Starts the loopback review UI (`127.0.0.1`) and returns its tokenized URL.
- **Write tool (opt-in via `--allow-writes`)**:
  - `mark_checklist_item`: Checks off a ticket item with mandatory `evidence` (`[file:line]`, commit SHA, `test:<name>`, or `log:<hash>`).
