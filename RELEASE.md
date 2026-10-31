# Release checklist

Memo-log is deterministic and local-only. A release is safe only when those
properties still hold. Run the automated gate first, then walk the manual list.

## Automated gate

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
npm run release:check
npm run ext:build
```

CI runs the same critical subset on every pull request
(`.github/workflows/ci.yml`). `release:check` is the local source of truth for
the ML-D5 checks:

| Check | What it proves |
|-------|----------------|
| `zero-network` | No outbound `fetch`, `node:http(s)`, `node:net/tls/dgram`, `axios`, `undici`, `XMLHttpRequest`, or `WebSocket` in `src/` or the extension. `node:http` is allowed only in `src/mcp/http.ts` for the opt-in inbound MCP listener |
| `determinism` | Two independent trees with identical inputs produce identical `MEMO_LOG.json` / `.md` (volatile timestamps normalized); ticket rendering is stable |
| `references` | Every ticket checklist item and query entry carries a `[file:line]` reference and is marked verified |
| `security` | Parent traversal and null bytes are rejected; the extension declares `untrustedWorkspaces.supported = false`, contains no `eval`/`new Function`, and still allow-lists only `scan`/`audit` |
| `schema` | Generated `MEMO_LOG.json` validates, tickets validate against `TicketSchema`, `.memolog.json` is an object |
| `quiet-mode` | `memo-log scan --quiet` exits 0 and writes nothing to stdout |

## Manual verification

- [ ] `npx memo-log init .` and `npx memo-log scan .` work in a clean temp dir.
- [ ] `memo-log session start` → edit → `memo-log session end` writes a ticket.
- [ ] `memo-log inbox` opens the keyboard menu in a real TTY; `↑/↓`, `enter`,
      `tab`, `space`, `a`, `d`, `b`, `r`, `f`, `?`, `q` all behave.
- [ ] `memo-log inbox --json` and `--quiet` work without a TTY.
- [ ] `memo-log ticket <id> accept|done|block "reason"|reopen` transitions
      correctly and appends `stateHistory` with actor `human`.
- [ ] `memo-log compliance --json` reports whole-tree coverage;
      `--min-coverage` exits `5` below the threshold.
- [ ] MCP smoke test (stdout is protocol-only):
      ```bash
      printf '%s\n' \
        '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}' \
        '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
        '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_recent_tickets","arguments":{}}}' \
        | npx memo-log mcp -C .
      ```
- [ ] `memo-log export github . --out /tmp/issues` writes drafts, `index.json`,
      and `gh-commands.sh`; verify memo-log did **not** run `gh` or touch the
      network.
- [ ] `memo-log session detect` lists only known local marker files.
- [ ] `memo-log session hooks claude-code` prints a snippet and writes nothing.
- [ ] VS Code extension builds (`npm run ext:build`), the Tickets view appears,
      and every documented shortcut is registered.
- [ ] Run the extension in an untrusted workspace: it stays inert.
- [ ] No generated fixture artifacts (`.memo-log/`, `MEMO_LOG_CONTEXT.*`,
      export dirs) are staged in the release commit.

## Versioning and publishing

1. Update `CHANGELOG.md` and bump `package.json` (`version`).
2. Bump `packages/vscode-extension/package.json` and its `CHANGELOG.md` when the
   extension changed.
3. Commit, tag, and push:
   ```bash
   git tag v1.0.2
   git push origin main --tags
   ```
4. Publish the CLI (`npm publish`) and the extension
   (`npm run ext:package`, then upload the `.vsix` or let the publish workflow
   run).

## Non-negotiables

- Zero external calls in the core. Export writes files; it never executes them.
- Reference-only summaries. No model-generated intent, ever.
- Hash-verified state and atomic writes.
- Fail fast on ambiguity; never guess a path or a fact.
- Opt-ins are explicit and user-controlled (MCP write tool, hooks, `scanOnSave`).
- Cross-OS path safety: reject traversal, null bytes, and symlink escapes.
