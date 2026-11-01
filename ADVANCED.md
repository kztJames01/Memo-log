# Advanced usage

Everything here is optional. The happy path is `npx memo-log scan .` — see the
[README](README.md). This document collects power-user flags, experimental
surfaces, the full configuration schema, and the security model.

## Scan options

Defaults: `--mode dual --format both`. Most people never need more than this.

**Happy path** (`memo-log scan --help`):

| Option | Default | Description |
|--------|---------|-------------|
| `-m, --mode` | `dual` | `dual`, `tech`, `simple`, `brief` |
| `-f, --format` | `both` | `both`, `md`, `json` |
| `-w, --watch` | off | Live rescan; prompts once to allow watching |
| `-q, --quiet` | off | Suppress warnings (CI) |

**Power user** (`memo-log scan --help-advanced`): `-o/--out`, `-c/--config`, `--include-agent-notes`, `--filter`, the selective-context flags below, and the docs/CI flags (`--mermaid`, `--mermaid-depth`, `--scaffold-docs`, `--check-docs`).

**Experimental** (`memo-log scan --help-experimental`): `--infer-runtime`, `--agent-ui`.

Engine knobs are **not** flags. Put them in `.memolog.json`: `maxDepth`,
`timeoutMs`, `maxFileSizeBytes`, `trackTypes`, and `ranking.weights`.

**Mode descriptions:**

- **`tech`** — Engineering Ledger only (function signatures, export references)
- **`simple`** — Executive Brief only (plain-English descriptions)
- **`dual`** — Both sections (default)
- **`brief`** — Condensed stakeholder summary

## Selective context for AI tools (`--export-context`)

`MEMO_LOG.md` is a full snapshot. When you need to give an AI tool a **small,
precise** slice of the project, export a ranked context pack instead:

```bash
memo-log scan ./my-project --export-context
```

This writes `MEMO_LOG_CONTEXT.json` — a stripped, schema-validated pack
containing only entries with a valid `[file:line]` reference, ranked by a
deterministic impact score. It is the preferred way to give Cursor, Claude, or
another agent project context without pasting the whole log.

| Option | Default | Description |
|--------|---------|-------------|
| `--export-context` | off | Write `MEMO_LOG_CONTEXT.json` |
| `--export-context-md` | off | Also write a human-readable `MEMO_LOG_CONTEXT.md` |
| `--audience <mode>` | `tech` | `tech` or `simple` labels |
| `--max-tokens <n>` | `1000000` | Hard ceiling; `budget.truncated` records what was dropped |

The default 1M budget is a **ceiling, not a target**. The pack still ranks,
deduplicates, and truncates, so a small project stays small. Override the
default in `.memolog.json`:

```json
{
  "exportContext": {
    "defaultMaxTokens": 8000,
    "reorder": true
  }
}
```

`--max-tokens` wins over the config value. The pack contains a legend stating
that it holds verified facts only, plus a `budget` block with `maxTokens`,
`estimatedTokens`, `truncated`, and `totalCandidates`. It never includes
timestamps, generated prose, or entries without a source reference. Re-running
on the same snapshot and diff state produces byte-identical output.

Entries are ranked by impact, then passed through deterministic
**LongContextReorder**: the highest-impact facts sit at the start and end of the
pack, with lower-impact facts in the middle. Selection still happens by rank, so
reordering never displaces a better fact. Set `exportContext.reorder` to `false`
for a plain ranked pack. The payload records `ordering` as
`long-context-reorder` or `ranked`.

When `scan --agent-ui` detects HIGH/MEDIUM multi-agent conflicts, the same pack
includes a reference-only `conflicts` block (and a “Conflicting facts” section
in Markdown). Conflicts without a valid `[file:line]` reference are dropped.

Ranking is deterministic and configurable in `.memolog.json` under
`ranking.weights`: `changeSize`, `exportChange`, `category`, `recency`, and
`dependents` (relative weights are normalized at scoring time).

## Documentation, dependency graphs, and CI

These flags are opt-in; a plain `scan` never writes extra files.

| Option | Writes | Description |
|--------|--------|-------------|
| `--mermaid` | `MEMO_LOG_DEPS.md` | Mermaid graph built only from parsed relative imports |
| `--mermaid-depth <n>` | `MEMO_LOG_DEPS.md` | Limit the graph to `n` import hops from entry files |
| `--scaffold-docs` | `CHANGELOG.md`, `MIGRATION_GUIDE.md` | Append marker-delimited scaffolds when structural breaking changes are detected |
| `--check-docs` | stdout only | Fail with exit code `5` when changed files in `docs.criticalPaths` have undocumented exports |

`--check-docs --quiet` prints a single JSON object
(`kind: "memo-log-docs-check"`) and nothing else, so it is safe in GitHub
Actions:

```yaml
- run: npx memo-log scan . --check-docs --quiet
```

Critical paths default to `src/auth/**`, `src/api/**`, and `src/security/**`;
override them in `.memolog.json` under `docs.criticalPaths`.

For whole-tree coverage rather than a diff-only gate:

```bash
memo-log compliance . --json
memo-log compliance . --min-coverage 0.9
```

`compliance` reports the percentage of documented exports across all critical
files and lists uncovered files. `--min-coverage` exits `5` below the ratio.
It is deterministic and independent of `--check-docs`.

Scaffolds contain only facts already present in persisted state plus explicit
`TODO(human)` placeholders. Re-running the same diff is a no-op; a different diff
appends a new block and preserves human edits.

The graph is built only from parsed relative imports: an import resolves to a
file the scan already parsed, or it is omitted. There is no package.json lookup,
no heuristic resolution, and no network access. `MEMO_LOG_DEPS.md` contains the
Mermaid graph plus file and edge counts.

## `changelog`

Explicitly write diff-aware `CHANGELOG.md` / `MIGRATION_GUIDE.md` scaffolds
without running a full scan output update:

```bash
memo-log changelog ./my-project [--json] [-q]
```

## `query`

Retrieve a ranked, reference-anchored slice without loading the full log:

```bash
memo-log query ./my-project --category auth --limit 10
memo-log query ./my-project --kind class --json
memo-log query ./my-project --structural --file src/auth/login.ts --json
memo-log query ./my-project --reorder
```

Query reuses the exact ranking used by `--export-context`, but returns a plain
list instead of a token-budgeted pack. Results only include entries with a valid
`[file:line]` reference.

`--structural` merges three deterministic sources before deduplicating and
re-ranking:

1. files in recent structural changes (from `.memo-log/history.json` plus the
   live diff);
2. entries in the same categories as those changes (or the `--category` filter);
3. modules that import the `--file` target (dependents) and modules it imports
   (dependencies).

`--file` must be a relative path inside the project. With no structural signal,
query falls back to the normal ranked list instead of returning an empty pack.
`--reorder` applies LongContextReorder; structural queries enable it by default.
The JSON payload includes `ordering` and a `sources` block with per-source
counts.

## `compact`

Archive low-significance, already-done tickets without deleting them:

```bash
memo-log compact ./my-project --dry-run
memo-log compact ./my-project --keep-recent 20 --min-significance high
memo-log compact ./my-project --json
```

| Option | Default | Description |
|--------|---------|-------------|
| `--keep-recent <n>` | `10` | Always keep the N newest tickets |
| `--min-significance <level>` | `medium` | `low` (keep all), `medium` (impact ≥ 0.33), `high` (impact ≥ 0.66) |
| `--dry-run` | off | Report the plan without moving files |

Only `done` tickets outside the recent window and below the threshold are
moved, into `.memo-log/archive/tickets/`. Open, blocked, and needs-review
tickets are always kept. Nothing is deleted, and every move is a same-filesystem
rename.

## `commits`

Generate conventional commit suggestions grouped by semantic scope:

```bash
memo-log commits ./my-project [options]
```

| Option | Description |
|--------|-------------|
| `--dry-run` | Print commit commands without executing (default behavior) |
| `--apply` | Execute `git commit` for each group |

Commit scope mapping:

| Path pattern | Scope | Type |
|-------------|-------|------|
| `src/auth/**` | `auth` | `feat` / `fix` |
| `src/api/**` | `api` | `feat` / `fix` |
| `src/components/**` | `components` | `feat` / `fix` |
| `*.css / *.scss` | `styles` | `style` |
| `*.test.*` | `test` | `test` |
| `package.json / *.config.*` | `chore` | `chore` |

## Output

### `MEMO_LOG.md` (Human-readable)

```markdown
# AI Memory Snapshot

_Last generated: 1970-01-01T00:00:00.000Z_

## Impact Summary
- **Files analyzed:** 12
- **Modules documented:** 18
- **Languages detected:** ts, tsx

## Executive Brief (Non-Technical)
### 🔐 Authentication & Security
- User login & security checks: login user [src/auth/login.ts:1:0]

## Engineering Ledger (Technical)
### 🔐 AUTH (1)
- Authentication & session middleware: `loginUser` [src/auth/login.ts:1:0]

## 📅 Recent Changes
### 🔐 Authentication & Security
- 🔄 **Modified:** `src/auth/login.ts` [changed]
```

### `MEMO_LOG.json` (Machine-readable)

Schema-validated (Zod) snapshot with version, entries, warnings, and metadata.

### `.memo-log/state.json` (Internal state)

SHA-256 hashes + structural fingerprints for diff/realignment on subsequent scans.

## State & Diff Engine

On each `scan`, `memo-log`:

1. Loads previous state from `.memo-log/state.json`
2. Scans current code and computes hashes + fingerprints
3. Classifies every file as `ADDED`, `MODIFIED`, `REMOVED`, or `UNTOUCHED`
4. Appends `📅 Recent Changes` section to markdown (when previous state exists)
5. Warns about stale references (entries pointing to deleted files)
6. Writes updated state atomically

## Runtime inference and agent UI (opt-in)

### `--infer-runtime` flag (static only, no execution)

```bash
memo-log scan ./my-project --infer-runtime
```

Performs AST-only analysis (same-file scope) and writes `MEMO_LOG_INFERENCE.md`:

- **Call graph** — which functions call which, within the same file
- **API endpoint mapping** — extracts route definitions (`app.get(...)`, `@Get(...)`)
- **Data flow hints** — tracks input params through variable assignments to output
- **Safety**: files containing `eval`, `new Function`, or `import()` emit
  `WARN: DYNAMIC_CODE_SKIPPED` and are skipped entirely. No code is ever executed.

### `--agent-ui` flag (multi-agent conflict detection)

```bash
memo-log scan ./my-project --agent-ui
```

Compares current parse results against the previous scan stored in
`.memo-log/state.json` and writes `MEMO_LOG_CONFLICTS.md`:

- **HIGH** — same export name, different signature (coordinate before merge)
- **MEDIUM** — same export, different line number (likely safe reorder)
- Includes deterministic resolution suggestions grouped by file
- Report is SHA-256 hash-signed for audit integrity

### `audit` command

```bash
memo-log audit [targetDir] [--format json|text] [--out <path>]
```

Exports a Zod-validated, SHA-256 hash-signed audit trail from `.memo-log/` state
files.

```bash
# Export to stdout
memo-log audit ./my-project --format json

# Export to file
memo-log audit ./my-project --format json --out audit.json

# Determinism check
memo-log audit . --out audit1.json && memo-log audit . --out audit2.json
diff audit1.json audit2.json  # events array should be identical
```

## Configuration reference

Create `.memolog.json` in your project root (or run `memo-log init`):

```json
{
  "languages": ["ts", "tsx", "js", "jsx"],
  "exclude": [".git", "node_modules", "dist", "build", ".memo-log"],
  "output": {
    "markdown": "MEMO_LOG.md",
    "json": "MEMO_LOG.json"
  },
  "maxDepth": 20,
  "timeoutMs": 30000,
  "maxFileSizeBytes": 2097152,
  "mode": "dual",
  "filter": "logic",
  "trackTypes": false,
  "ranking": {
    "weights": {
      "changeSize": 0.2,
      "exportChange": 0.3,
      "category": 0.25,
      "recency": 0.15,
      "dependents": 0.1
    }
  },
  "exportContext": {
    "defaultMaxTokens": 1000000,
    "reorder": true
  }
}
```

`ranking.weights` controls the deterministic score used by `--export-context`
and ticket materialization. Weights are relative and normalized, so
`{ "category": 2, "dependents": 1 }` is valid.

`exportContext.defaultMaxTokens` is the default ceiling for
`--export-context`; `--max-tokens` overrides it. `exportContext.reorder`
toggles LongContextReorder (`true` by default).

Documentation coverage is configured separately:

```json
{
  "docs": {
    "criticalPaths": ["src/auth/**", "src/api/**", "src/security/**"],
    "requireDocComments": true
  },
  "rustCore": "auto"
}
```

`rustCore` accepts `off`, `auto` (default), or `required`. The section below
covers discovery and status.

## Local SQLite index

`memo-log index [dir]` builds a deterministic SQLite index beside the existing
JSON state:

```bash
memo-log index . --json
```

The database is `.memo-log/index.sqlite` (WAL mode). It stores files, parsed
symbols, import/define edges, the content-addressed parse cache, and a
monotonic `log` table. `PRAGMA user_version` is the schema version. Re-running
the command reports only added, modified, or removed files; unchanged files
keep their original `updated_seq`.

```bash
memo-log index .                 # human summary
memo-log index . --json          # deterministic machine-readable changes
memo-log index . --since HEAD~1  # filter reported changes to one git range
memo-log index . --rebuild       # re-read every file
```

Warm runs trust a stored size + mtime hint to skip reading unchanged files, then
reuse their facts from the parse cache. The hint is local-only and never part of
the reported output; content hashes still decide what counts as a change. Use
`--rebuild` if a tool rewrites a file without changing its size or mtime.

`--since` filters the report; the index still walks the whole tree so removals
and unresolved imports stay correct. The JSON payload includes `engine` (`ts`
today; a future Rust engine must write the same schema) and the database path.
The index is a derived artifact: delete it and rebuild at any time.

`memo-log mcp` opens the index once and holds the read handle for the process
lifetime. Tool payloads then include `index` (`schema`, `files`, `symbols`,
`edges`, `last_seq`); without an index the field is omitted and tools read the
existing JSON state.

## Optional Rust analysis core

The TypeScript pipeline is complete on its own. An optional Rust binary adds a
structural-diff engine; its concurrent walk, SHA-256 hashing, and ranking
operations are experimental and are not used by the scan pipeline:

```bash
cargo build --release --manifest-path rust/Cargo.toml
export MEMO_LOG_RUST_CORE="$PWD/rust/target/release/memolog-core"
memo-log scan . --quiet
```

Discovery is explicit: `MEMO_LOG_RUST_CORE` (path),
`MEMO_LOG_RUST_CORE_PATH` (PATH-like directories), or
`MEMO_LOG_RUST_CORE_DEV=1` for local `rust/target/{release,debug}` builds. With
`rustCore: "auto"`, a missing or failing binary falls back to TypeScript. With
`"required"`, startup fails fast instead. The Rust process speaks JSON over
stdin/stdout only — no network, no shell, no environment-driven behavior.

Run the parity-checked benchmark:

```bash
npm run benchmark:rust -- . 5
```

On this repository (release build, 1,300 files) the walk + SHA-256 pass measured
**~4.7× faster** than the Node baseline with identical paths and hashes. This is
not a scan benchmark: it measures a path `scan` does not use. Numbers vary by
filesystem and file count. The Rust core is implemented but not shipped as a
prebuilt binary: only the structural diff is wired into `scan`, `changelog`, and
`session end`, and published users run the TypeScript path.

## Security model

| Threat | Mitigation |
|--------|-----------|
| Path traversal (`../escape`) | Rejected at walker + pathGuards layer |
| Symlink escape | `realpath` resolution + root containment check |
| File size bomb | >2MB files skipped with warning |
| Regex DoS | Per-line length cap (16KB), content size limit (512KB) |
| TOCTOU race | Pre/post stat size comparison during read |
| Null byte injection | Rejected in path normalization |
| Dynamic code execution | No `eval`, `exec`, `vm`, or dynamic `import()` outside plugin loader |

## Anti-hallucination guarantees

1. **Zero outbound calls** — No outbound HTTP, no LLM, no cloud API. Pure local
   execution. The only listener is the opt-in inbound MCP Streamable HTTP
   transport.
2. **Reference requirement** — Every summary bullet includes `[file:line]` or
   `[file:line:col]`. Unverifiable claims are dropped.
3. **Deterministic templates** — Summaries use rule-based conditionals only. No
   generative language.
4. **Schema validation** — `MEMO_LOG.json` validated against Zod schema. Invalid
   → CLI exits with error.
5. **Hash-verified state** — `.memo-log/state.json` uses SHA-256 + structural
   fingerprints for diff.
6. **Fail-fast on ambiguity** — If AST parse fails, falls back to regex. Never
   guesses intent.
7. **Open audit trail** — All logic is deterministic. Run `memo-log scan` twice
   on the same code → identical output (apart from the recorded timestamp and
   diff-state suggestions).

## Local development (this repo)

Source lives in `src/`; the CLI binary runs from `dist/`. After pulling changes,
rebuild before using `npx memo-log`:

```bash
npm install          # runs prepare → npm run build
npm run build        # if you skipped install or changed src/
npx memo-log scan . --watch
```

Run from TypeScript without building:

```bash
npm run dev -- scan . --watch
```

Release validation lives in `scripts/release-check.ts`; see
[RELEASE.md](RELEASE.md).
