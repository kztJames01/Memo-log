# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Opt-in MCP **Streamable HTTP** transport (`memo-log mcp --transport http`) with `POST /mcp`, `Mcp-Session-Id` lifecycle, JSON responses, loopback-by-default binding, `Origin` validation, and a mandatory bearer token for non-loopback hosts. stdio remains the default.
- `memo-log compact` archives low-significance `done` tickets into `.memo-log/archive/tickets/` with `--keep-recent`, `--min-significance`, and `--dry-run`; nothing is deleted.
- `memo-log query --structural --file <path>` merges recent structural changes, category matches, dependents, and dependencies, deduplicates by ref, and re-ranks. The JSON payload records `ordering` and per-source counts.
- Deterministic **LongContextReorder** for context packs: highest-impact facts bracket the pack while selection stays rank-based. Configurable with `exportContext.reorder`.
- Reference-only **conflicting facts** section in context packs, sourced from the existing multi-agent conflict detector (`scan --agent-ui`).
- `exportContext.defaultMaxTokens` config key with a **1,000,000-token** default ceiling, overridable by `--max-tokens`.
- Local MCP server (`memo-log mcp`) over stdio JSON-RPC with `list_recent_tickets`, `get_ticket`, `query_context`, `get_session_summary`, and `mark_checklist_item`.
- Ticket state machine (`open → needs_review → done`, plus `blocked`) with `memo-log ticket <id> accept|done|block "reason"|reopen|check|uncheck`, append-only `stateHistory`, and required blocked reasons.
- `memo-log inbox` keyboard-first review menu with filters, checklist toggling, and a `?` help overlay; `--json` and `--quiet` for scripts.
- `memo-log compliance [dir]` whole-tree documentation coverage report with `--json` and `--min-coverage` (exit `5`).
- `memo-log session detect|auto|hooks` for opt-in AI-tool marker detection and hook snippets; manual sessions remain the fallback.
- One-way `memo-log export github|markdown` that writes deterministic issue drafts, an index, and `gh-commands.sh` without calling the network or running `gh`.
- Agent skill (`.claude/skills/memo-log`) and `/memo` commands for Claude Code and OpenCode.
- `scripts/release-check.ts` (`npm run release:check`) covering zero-network grep, determinism, reference enforcement, security bounds, schema validation, and quiet mode; CI now runs it.
- `RELEASE.md` pre-publish checklist.
- VS Code extension 1.1.0: Tickets tree, `[Ticket]` code lenses, List/Open/Related ticket commands, Copy/Export AI Context, and keyboard shortcuts.
- `scan --export-context` writes a ranked, reference-anchored `MEMO_LOG_CONTEXT.json` for AI tools.
- `--export-context-md` writes the same pack as human-readable Markdown.
- `--audience tech|simple` and `--max-tokens <n>` control context labels and the hard token budget.
- Deterministic impact ranking (`changeSize`, `exportChange`, `category`, `recency`, `dependents`) with configurable `ranking.weights` in `.memolog.json`.
- Export-context payload is Zod-validated and records budget/truncation metadata.
- JSDoc/TSDoc descriptions and structural signatures are attached to parsed exports and rendered as reference-anchored `doc` fields.
- `scan --mermaid` writes a deterministic `MEMO_LOG_DEPS.md` Mermaid graph from parsed relative imports, with optional `--mermaid-depth`.
- `scan --scaffold-docs` and `memo-log changelog` write idempotent, marker-delimited `CHANGELOG.md` / `MIGRATION_GUIDE.md` scaffolds for structural breaking changes.
- `scan --check-docs` fails with exit code `5` when changed files in `docs.criticalPaths` have undocumented exports; `--quiet` emits one JSON object.
- `session start|end|status`, `tickets`, and `ticket` commands create deterministic, reference-anchored tickets under `.memo-log/tickets/`.
- `query` returns a ranked, reference-anchored slice using the same impact ranking as `--export-context`.
- Optional Rust analysis core (`rust/`) for concurrent walking, SHA-256 hashing, structural diffs, and ranking, with TypeScript fallback.
- `docs.criticalPaths`, `docs.requireDocComments`, and `rustCore` configuration keys.
- `npm run rust:build`, `npm run rust:test`, and `npm run benchmark:rust` scripts.

### Changed
- MCP protocol version is now `2025-03-26` (Streamable HTTP); stdio clients that negotiate an older version still receive the server's supported version.
- README now leads with the `npx memo-log scan .` happy path and the non-negotiable principles; power-user material moved to `ADVANCED.md`.
- Watcher confirmation is now written atomically and fails clearly in non-interactive or `--quiet` environments instead of blocking on a prompt.
- `--help-advanced` now documents selective-context flags.
- Engine knobs used as CLI flags emit an explicit deprecation message pointing to `.memolog.json`.

### Fixed
- Empty snapshots no longer emit an unconditional `No extractable structures found` banner, keeping `--quiet` output machine-readable.
- The VS Code extension argument validator no longer rejects backslashes, so Windows workspace paths work; shell metacharacters are still rejected.

## [1.0.0]

### Added
- Initial release of ai-memory CLI
- Deterministic zero-token code memory generator
- Structural scanning with AST extraction for TypeScript/JavaScript
- Git integration for commit grouping and change tracking
- Dual output formats: Markdown and JSON
- Security-hardened file system operations (TOCTOU protection, path traversal prevention)
- Atomic file writes for state and cache integrity
- Configurable exclusion patterns via `.memolog.json`
- Session notes support for CLAUDE.md and AGENTS.md files

### Security
- Fixed git command argument injection via file paths
- Fixed shell injection in rendered commit commands
- Replaced synchronous FS calls with async to prevent event loop blocking
- Fixed TOCTOU race conditions in symlink resolution
- Implemented atomic state file writes with UUID-based temp files
- Fixed case-sensitive path collision vulnerability
- Excluded sourcemaps from npm package to reduce size and prevent source disclosure

### Performance
- Async file operations throughout the scan pipeline
- UUID-based temp file naming to prevent collision under concurrent runs
- CPU count caching to avoid repeated allocation

