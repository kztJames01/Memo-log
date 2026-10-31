# Deterministic tickets

A ticket is the durable record of one work session. It is derived from two
structural scans — the session baseline and the current tree — and contains only
facts that the parsers observed. There is no model call, no outbound network
access, and no generated prose about intent.

## Lifecycle

```bash
memo-log init .
memo-log scan . --quiet          # establish a baseline
memo-log session start "auth login hardening"
# ... edit code ...
memo-log session end             # rescan, diff, write ticket
memo-log tickets . --recent
memo-log ticket T-3b985b363a1f
```

Files written under `.memo-log/`:

| Path | Purpose |
|------|---------|
| `sessions/<session>.baseline.json` | State snapshot captured by `session start` |
| `sessions/<session>.json` | Session record (timestamps, status, linked ticket) |
| `session.json` | Pointer to the active/most recent session |
| `tickets/<ticket>.json` | Schema-validated ticket |
| `tickets/<ticket>.md` | Human-readable rendering of the same facts |

All writes use a UUID temporary file plus rename. Re-running materialization on
the same baseline, diff, and timestamp produces byte-identical output.

If `session end` finds no structural changes between the baseline and the current
tree, the session is still closed (status `ended`, `endedAt` recorded) but no
ticket is written. This is intentional: a ticket with no observed changes would
be empty ceremony. The CLI prints a note instead of a ticket id.

## Schema

The authoritative Zod schemas live in `src/types/ticket.ts`.

### `Ticket`

| Field | Type | Notes |
|-------|------|-------|
| `schemaVersion` | `1` | Literal version |
| `id` | `T-<12 hex>` | Deterministic hash of session id, change list, and breaking changes |
| `title` | string | Session label plus change counts |
| `state` | `open \| needs_review \| done \| blocked` | Starts as `open` |
| `createdAt` | ISO datetime | Session start |
| `updatedAt` | ISO datetime | Materialization time |
| `sessionId` | string | Linked session |
| `summary` | string | Change counts, breaking-change count, checklist count |
| `impactScore` | `0..1` | Maximum deterministic impact score across changes |
| `changes` | `ChangeSet[]` | One entry per added/modified/removed file |
| `checklist` | `ChecklistItem[]` | Mechanically derived, reference-anchored |
| `artifacts` | `ArtifactLink[]` | Files, tests, and the session |
| `stateHistory` | `TicketStateEvent[]` | Append-only state transitions |

### `ChangeSet`

| Field | Type |
|-------|------|
| `path` | string |
| `changeType` | `ADDED \| MODIFIED \| REMOVED` |
| `category` | Existing `Category` enum |
| `exportsAdded` | string[] |
| `exportsRemoved` | string[] |
| `signaturesChanged` | string[] |
| `impactScore` | `0..1` |

### `ChecklistItem`

| Field | Type | Notes |
|-------|------|-------|
| `id` | `C-<12 hex>` | Deterministic |
| `rule` | checklist rule | See table below |
| `text` | string | Factual statement |
| `ref` | `[file:line]` or `[file:line:col]` | Required |
| `status` | `pending \| done` | Generated items start pending |
| `verified` | boolean | `true` for scan-derived facts |

### `ArtifactLink`

`kind` is one of `file`, `test`, `docs`, `commit`, or `session`. At least one of
`path`, `ref`, or `sha` identifies the artifact.

## Checklist rules

| Rule | Fact it records |
|------|-----------------|
| `file_added` | A parsed file appeared since the baseline |
| `file_modified` | A parsed file changed and still parses |
| `file_removed` | A parsed file disappeared |
| `export_added` | An export exists in the current parse |
| `export_removed` | An export from the baseline is gone |
| `signature_changed` | A persisted signature differs from the current one |
| `export_kind_changed` | An export changed kind (for example function → const) |
| `relative_imports_resolve` | Every relative import in the file resolves to a parsed file |
| `relative_imports_unresolved` | One or more relative imports do not resolve to parsed files |
| `related_test_parses` | A test file imports a changed file and still parses |
| `no_removed_exports` | A modified file kept all of its exports |

When a session changed at least one file, materialization guarantees **at least
three** checklist items. Fallback items are still scan facts (export count,
import count); they are not invented intent.

## Example ticket

Generated from a fixture where `src/auth/login.ts` gained a `password`
parameter and a `resetPassword` export:

```json
{
  "schemaVersion": 1,
  "id": "T-3b985b363a1f",
  "title": "auth login hardening — 1 added, 1 modified, 0 removed",
  "state": "open",
  "createdAt": "2026-01-15T10:00:00.000Z",
  "updatedAt": "2026-01-15T10:05:00.000Z",
  "sessionId": "S-b198ec5a75b9",
  "label": "auth login hardening",
  "summary": "1 added, 1 modified, 0 removed; 1 breaking change(s); 4 checklist item(s)",
  "impactScore": 0.9,
  "changes": [
    {
      "path": "src/auth/login.ts",
      "changeType": "MODIFIED",
      "category": "auth",
      "exportsAdded": ["resetPassword"],
      "exportsRemoved": [],
      "signaturesChanged": ["login"],
      "impactScore": 0.9
    }
  ],
  "checklist": [
    {
      "id": "C-01ddd3e54523",
      "rule": "file_modified",
      "text": "File `src/auth/login.ts` was modified and still parses with 2 export(s).",
      "ref": "[src/auth/login.ts:1]",
      "status": "pending",
      "verified": true
    },
    {
      "id": "C-079ff1455862",
      "rule": "export_added",
      "text": "Export `resetPassword` is present in `src/auth/login.ts`.",
      "ref": "[src/auth/login.ts:2:7]",
      "status": "pending",
      "verified": true
    },
    {
      "id": "C-121ffc0a0dbf",
      "rule": "signature_changed",
      "text": "Signature of `login` changed in `src/auth/login.ts`.",
      "ref": "[src/auth/login.ts:1:7]",
      "status": "pending",
      "verified": true
    },
    {
      "id": "C-d2344816b61d",
      "rule": "no_removed_exports",
      "text": "No exports were removed from `src/auth/login.ts`.",
      "ref": "[src/auth/login.ts:1]",
      "status": "pending",
      "verified": true
    }
  ],
  "artifacts": [
    { "kind": "file", "path": "src/auth/login.ts" },
    { "kind": "session", "path": "S-b198ec5a75b9" }
  ],
  "stateHistory": [
    {
      "state": "open",
      "at": "2026-01-15T10:05:00.000Z",
      "actor": "memo-log"
    }
  ]
}
```

## Relationship to existing models

- `ChangeSet` is a narrowed, persisted projection of `FileDiff` from
  `src/engine/diff.ts`.
- `ChecklistItem.ref` uses the same `[file:line]` grammar as `MemoryEntry.ref`
  in `src/engine/anti-hallucination.ts`.
- Impact scores reuse `scoreEntryImpact` from `src/engine/impactRanking.ts`, so
  tickets and `--export-context` rank the same facts the same way.

## States and transitions

Tickets start `open`. Only a human (or an agent acting on an explicit human
instruction) may move one.

| Action | Allowed from | Result |
|--------|--------------|--------|
| `accept` | `open` | `needs_review` |
| `done` | `open`, `needs_review` | `done` |
| `block "reason"` | `open`, `needs_review` | `blocked` (reason required) |
| `reopen` | `blocked`, `done` | `needs_review` |
| `check <item>` | any | item `done` |
| `uncheck <item>` | any | item `pending` |

```bash
memo-log ticket T-0123456789ab accept
memo-log ticket T-0123456789ab done
memo-log ticket T-0123456789ab block "waiting on API contract"
memo-log ticket T-0123456789ab reopen
memo-log ticket T-0123456789ab check C-01ddd3e54523
memo-log ticket T-0123456789ab uncheck 2
```

Every transition appends to `stateHistory` with an ISO timestamp and actor
`human`. Scan results never change state; they only create tickets.

## Keyboard inbox

```bash
memo-log inbox              # interactive when stdin/stdout are a TTY
memo-log inbox --json       # deterministic JSON for scripts
memo-log inbox --quiet      # exit code only
memo-log tickets --state open --recent
```

| Key | Action |
|-----|--------|
| `↑` / `k`, `↓` / `j` | move between tickets |
| `enter` | expand or collapse |
| `tab` | next checklist item |
| `space` | toggle checklist item |
| `a` / `d` / `b` / `r` | accept / done / block / reopen |
| `f` | cycle state filter |
| `?` | help overlay |
| `q` / `esc` | quit |

The menu reads and writes local JSON only. It never invokes a model.

## MCP server

`memo-log mcp -C <dir>` speaks JSON-RPC 2.0 over stdio using the MCP
`2025-03-26` protocol. It is dependency-free and makes no outbound network
calls. stdout carries protocol messages only; diagnostics go to stderr.

Tools:

| Tool | Purpose | Writes |
|------|---------|--------|
| `list_recent_tickets` | newest tickets, optional `state` / `category` | no |
| `get_ticket` | one ticket with changes, checklist, history | no |
| `query_context` | ranked slice of `MEMO_LOG.json`; optional `structural` + `file` | no |
| `get_session_summary` | session, linked ticket, state counts | no |
| `mark_checklist_item` | tick/untick one item on explicit instruction | yes |

The surface stays at five tools. Write capability is hidden and disabled unless
the server is started with `--allow-writes`.

### Streamable HTTP (opt-in)

stdio remains the default. For remote or multi-client access, start the
standard Streamable HTTP transport:

```bash
# loopback only, no token
memo-log mcp -C . --transport http --port 7331

# explicit remote bind: a bearer token is mandatory
MEMOLOG_MCP_TOKEN="$(openssl rand -hex 32)" \
  memo-log mcp -C . --transport http --host 0.0.0.0 --port 7331
```

The endpoint is `POST /mcp`. Responses are JSON; notifications return `202`.
`initialize` returns an `Mcp-Session-Id` that must be sent on later requests;
`DELETE /mcp` terminates it. Security defaults:

- bind `127.0.0.1` unless `--host` is explicit;
- refuse a non-loopback bind without `--token` / `MEMOLOG_MCP_TOKEN`;
- validate `Origin` (loopback by default, plus `--allow-origin`);
- cap request bodies at 1 MiB;
- no outbound calls and no server-initiated SSE stream.

### Client setup

Claude Code (`.mcp.json`):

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

Cursor (`.cursor/mcp.json`) accepts the same block. OpenCode uses
`opencode.json`:

```json
{
  "mcp": {
    "memo-log": {
      "type": "local",
      "command": ["npx", "memo-log", "mcp", "-C", "."],
      "enabled": true
    }
  }
}
```

Smoke test without a client:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | npx memo-log mcp -C .
```

## One-way export

```bash
memo-log export github . --out ./issues
memo-log export markdown . --out ./TICKETS_EXPORT.md
```

GitHub export writes one deterministic Markdown body plus JSON payload per
ticket, an `index.json`, and a `gh-commands.sh`. memo-log never executes the
script and never contacts GitHub. Review the script, then run it yourself.

