# memo-log

Deterministic, zero-token project memory for AI-written code.

`memo-log` scans what is actually on disk, writes `MEMO_LOG.md` +
`MEMO_LOG.json`, and anchors every claim to a `[file:line]` reference. No LLM, no
network, no generated intent.

## Quick start

```bash
npx memo-log scan .
```

That is the whole happy path. You get:

- `MEMO_LOG.md` — a dual-audience snapshot (executive brief + engineering ledger)
- `MEMO_LOG.json` — the same facts, schema-validated for tools
- `.memo-log/state.json` — hashes and fingerprints for the next diff

Install it globally if you use it often:

```bash
npm install -g memo-log
memo-log scan .
```

Optional config lives in `.memolog.json`; create it with `memo-log init .`.

## Why

AI tools write code faster than anyone can review it. `memo-log` is a
post-execution alignment layer: it reads the tree deterministically and produces
a structured record that both developers and non-technical stakeholders can
check. Nothing is inferred from prose or a model.

## Non-negotiable principles

1. **Zero external calls in the core.** No HTTP, no LLM, no cloud API.
2. **Reference-only summaries.** Every bullet carries `[file:line]` or
   `[file:line:col]`. Unverifiable claims are dropped.
3. **Deterministic output.** Rule-based templates only. Same input → same output.
4. **Hash-verified state and atomic writes.** Interrupted runs never leave
   half-written files.
5. **Fail fast.** Never guess a path, a reference, or an intent.
6. **Explicit opt-ins.** MCP writes, hooks, exports, and `scanOnSave` all require
   a human action.
7. **Cross-OS path safety.** Traversal, null bytes, and symlink escapes are
   rejected.

## What's new

- **Session tickets** — `session start` / `session end` turns a work session into
  a deterministic ticket with a mechanically derived checklist.
- **Keyboard inbox** — `memo-log inbox` reviews and accepts tickets without a
  mouse.
- **MCP server** — `memo-log mcp` exposes local, read-mostly tools to Claude Code,
  Cursor, and OpenCode over stdio, with opt-in Streamable HTTP for remote access.
- **Context packs** — `scan --export-context` ranks, deduplicates, and
  LongContextReorders facts under a configurable 1M-token ceiling.
- **Compact** — `memo-log compact` archives low-significance done tickets
  without deleting them.
- **Structural query** — `memo-log query --structural` merges recent changes,
  category matches, and dependency neighbors.
- **Compliance report** — `memo-log compliance` reports whole-tree documentation
  coverage on critical paths.
- **One-way export** — `memo-log export github` writes issue drafts and a
  `gh-commands.sh`; memo-log never runs it or touches the network.

## Core commands

| Command | What it does |
|---------|--------------|
| `memo-log init [dir]` | Write a default `.memolog.json` |
| `memo-log scan [dir]` | Generate `MEMO_LOG.md` / `MEMO_LOG.json` |
| `memo-log session start <label>` | Snapshot a baseline |
| `memo-log session end` | Rescan, diff, write a ticket |
| `memo-log tickets [dir] --recent` | List tickets |
| `memo-log inbox` | Keyboard review of open tickets |
| `memo-log ticket <id> accept\|done\|block "reason"\|reopen` | Move a ticket |
| `memo-log query [dir] --category auth` | Ranked, reference-anchored slice |
| `memo-log query [dir] --structural --file src/auth/login.ts` | Merge recent changes, category, and dependency neighbors |
| `memo-log compact [dir] --dry-run` | Archive low-significance done tickets (no deletion) |
| `memo-log compliance [dir]` | Documentation coverage report |
| `memo-log export github [dir]` | Write GitHub issue drafts (no network) |
| `memo-log mcp -C <dir>` | MCP server over stdio (HTTP opt-in) |

### Sessions and tickets

```bash
memo-log session start "auth refactor" -C ./my-project
# ... edit code ...
memo-log session end -C ./my-project
memo-log inbox -C ./my-project
```

`session end` rescans, diffs against the baseline, and writes
`.memo-log/tickets/<id>.json` plus `<id>.md`. Checklist items are scan facts with
`[file:line]` references. States are human-owned:

```text
open → needs_review → done
         ↘ blocked (reason required) ↗
```

Every transition appends a timestamped event with actor `human` to the ticket.
See [docs/TICKETS.md](docs/TICKETS.md) for the schema, keyboard map, and MCP
setup.

### MCP server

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

Works in Claude Code (`.mcp.json`), Cursor (`.cursor/mcp.json`), and OpenCode
(`opencode.json`). Tools: `list_recent_tickets`, `get_ticket`, `query_context`,
`get_session_summary`, `mark_checklist_item`. Only the last one writes, and only
when explicitly called. Responses are deterministic and reference-anchored.

stdio is the default and makes no outbound calls. For remote or multi-client
access, `--transport http` serves the standard Streamable HTTP endpoint at
`POST /mcp`, binds `127.0.0.1` by default, validates `Origin`, and requires a
bearer token before binding a non-loopback host:

```bash
memo-log mcp -C . --transport http --port 7331
MEMOLOG_MCP_TOKEN="$(openssl rand -hex 32)" memo-log mcp -C . --transport http --host 0.0.0.0
```

See [docs/TICKETS.md](docs/TICKETS.md) for session headers and client setup.

The `/memo` command and `memo-log` skill in this repo teach an agent to browse
tickets and pull context without a model call for the browse step.

## VS Code / Cursor extension

Install `kaungzawthant.memo-log-vscode` from the
[VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=kaungzawthant.memo-log-vscode)
or [Open VSX](https://open-vsx.org/extension/kaungzawthant/memo-log-vscode).
Enable it with `memo-log.enabled = true`.

- AI Memory tree and Tickets tree
- `[Memory]` and `[Ticket]` code lenses
- `ctrl+alt+m` scan, `ctrl+alt+o` open memory, `ctrl+alt+e` export context,
  `ctrl+alt+s` list tickets, `ctrl+alt+t` open ticket, `ctrl+alt+r` related
  ticket, `ctrl+alt+c` copy AI context
- Read-only, trusted-workspace only, no network, no eval

## Security

- Core makes no outbound network calls. The only network API is the opt-in
  inbound MCP HTTP listener; `npm run release:check` fails if any outbound API
  appears.
- Paths are checked against traversal, null bytes, and symlink escapes.
- Files over the configured size limit are skipped with a warning.
- The VS Code extension only allow-lists `scan` and `audit` and passes arguments
  as arrays (`shell: false`).
- `memo-log export` writes files; it never executes them.

Full threat table and guarantees: [ADVANCED.md](ADVANCED.md#security-model).

## IDE compatibility

AI coding tools index workspace `.md` / `.json` files. Drop `MEMO_LOG.md` and
`MEMO_LOG.json` in your project root and they auto-read it. For a smaller,
ranked payload use `--export-context` (see [ADVANCED.md](ADVANCED.md)).

## Advanced usage

Power-user flags, selective context, dependency graphs, docs scaffolds, runtime
inference, the full config schema, the Rust hot path, and local development are
in [ADVANCED.md](ADVANCED.md).

## Requirements

- Node.js >= 20.0.0
- Git (for the `commits` command only)
- Rust toolchain (optional; only to build the analysis core)

## License

MIT
