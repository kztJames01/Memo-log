# Optional Rust analysis core

The TypeScript implementation is the default and remains complete. The Rust
core is an optional hot path for large repositories: concurrent directory walk,
SHA-256 hashing, structural diff, and deterministic ranking.

It is a standalone binary that speaks one JSON request on stdin and one JSON
response on stdout. It never opens a network socket, never spawns a shell, and
never reads configuration from the environment. Node decides what to send.

## Build

```bash
cargo build --release --manifest-path rust/Cargo.toml
# or
npm run rust:build
```

The binary is `rust/target/release/memolog-core` (`memolog-core.exe` on
Windows).

Run the crate tests:

```bash
npm run rust:test
```

## Enable

`.memolog.json`:

```json
{
  "rustCore": "auto"
}
```

| Mode | Behavior |
|------|----------|
| `off` | Never look for or spawn the binary |
| `auto` (default) | Use the binary when found; fall back to TypeScript on any failure |
| `required` | Fail fast if the binary is missing or any call fails |

Binary discovery is explicit and ordered:

1. `MEMO_LOG_RUST_CORE` — absolute or cwd-relative path to the binary.
2. `MEMO_LOG_RUST_CORE_PATH` — PATH-like list of directories containing
   `memolog-core`.
3. `MEMO_LOG_RUST_CORE_DEV=1` — local development builds at
   `rust/target/release/memolog-core` and `rust/target/debug/memolog-core`.

Development builds are never discovered unless `MEMO_LOG_RUST_CORE_DEV=1` is
set. This keeps tests and normal installs deterministic.

```bash
export MEMO_LOG_RUST_CORE="$PWD/rust/target/release/memolog-core"
memo-log scan . --quiet
```

## Protocol

Requests are discriminated by `op`.

### `walk`

```json
{
  "op": "walk",
  "root": "/absolute/project/path",
  "excludes": ["generated"],
  "maxDepth": 64,
  "maxFileSizeBytes": 2097152,
  "hash": true
}
```

Response:

```json
{
  "root": "/absolute/project/path",
  "files": [
    { "path": "src/auth.ts", "size": 120, "hash": "<64 hex chars>" }
  ],
  "warnings": []
}
```

Security behavior:

- The root must not be a symlink.
- Symlinks are never followed.
- A symlink whose target escapes the root is skipped with a `SYMLINK_ESCAPE`
  warning.
- Dot segments, `.git`, `node_modules`, `dist`, `build`, and `.memo-log` are
  excluded.
- Sensitive names (`.env*`, `*.key`, `*.pem`, `credentials*`, `secrets*`) are
  excluded.
- Files above `maxFileSizeBytes` are skipped with a warning.
- Warnings and files are sorted for deterministic output.

### `structural_diff`

```json
{
  "op": "structural_diff",
  "previous": {
    "files": {
      "src/auth.ts": {
        "exports": {
          "login": {
            "kind": "function",
            "line": 3,
            "signature": "function login(email)"
          }
        }
      }
    }
  },
  "current": [
    {
      "file": "src/auth.ts",
      "exports": [
        {
          "name": "login",
          "kind": "function",
          "line": 3,
          "signature": "function login(email, password)"
        }
      ]
    }
  ]
}
```

Response:

```json
{
  "changes": [
    {
      "path": "src/auth.ts",
      "changeType": "MODIFIED",
      "exportsAdded": [],
      "exportsRemoved": [],
      "signaturesChanged": ["login"],
      "kindsChanged": []
    }
  ],
  "breakingChanges": [
    {
      "path": "src/auth.ts",
      "kind": "SIGNATURE_CHANGED",
      "exportName": "login",
      "previous": "function login(email)",
      "current": "function login(email, password)",
      "line": 3
    }
  ]
}
```

### `rank`

```json
{
  "op": "rank",
  "entries": [
    {
      "ref": "[src/auth.ts:3]",
      "category": "auth",
      "kind": "function",
      "changeType": "MODIFIED",
      "entriesInFile": 4,
      "maxEntriesInFile": 4,
      "dependentCount": 2,
      "maxDependentCount": 2
    }
  ],
  "weights": {
    "changeSize": 0.2,
    "exportChange": 0.3,
    "category": 0.25,
    "recency": 0.15,
    "dependents": 0.1
  }
}
```

Response:

```json
{
  "ranked": [
    { "ref": "[src/auth.ts:3]", "score": 0.91, "category": "auth" }
  ]
}
```

### `version`

```json
{ "op": "version" }
```

Returns the crate name, version, and supported operations.

## Errors

On failure the process exits non-zero and writes `{ "error": "..." }` to stdout.
In `auto` mode Node treats that as a signal to use the TypeScript fallback. In
`required` mode it raises a runtime error.

## Benchmark

```bash
npm run benchmark:rust -- . 5
```

The benchmark hashes every file with both implementations and verifies that the
path sets and SHA-256 values are identical before reporting timings. A speedup
cannot come from doing less work.

Example run on this repository (macOS, release build, 1,300 files, 5
iterations):

```text
Node (walk + SHA-256): 532.51 ms (median)
Rust (walk + SHA-256): 113.37 ms (median)
Speedup: 4.70x
Parity: OK (same paths and hashes)
```

Absolute timings vary by filesystem and file count. The parity check is the
part that matters: both engines must see the same files and hashes.

## Where it is used

`detectBreakingChangesWithRust` in `src/engine/rustCore.ts` prefers the Rust
structural diff when available. Scan, `changelog`, and `session end` all call
it, so switching engines cannot change which facts are considered. If the
binary is absent, the TypeScript `detectBreakingChanges` implementation runs
instead.
