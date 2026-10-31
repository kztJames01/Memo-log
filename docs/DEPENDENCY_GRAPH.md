# Deterministic dependency graphs

`memo-log scan --mermaid` writes `MEMO_LOG_DEPS.md` beside the normal outputs.
The graph is built exclusively from imports that the parsers already extracted.
There is no package.json lookup, no `node_modules` resolution, no network call,
and no inferred edge.

```bash
memo-log scan . --mermaid
memo-log scan . --mermaid --mermaid-depth 2
```

`--mermaid-depth <n>` keeps only nodes reachable within `n` import hops from
entry files (files that no other parsed file imports). If every file is part of
a cycle, the lexicographically first file becomes the deterministic root.

## Resolution rules

An import becomes an edge only when all of these are true:

1. The specifier starts with `.` (relative).
2. The importer and target are both files in the current scan.
3. The target resolves with an exact path or one of the supported suffixes:
   `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.py`, `.pyi`, `.rs`, `.go`,
   or `index.{ts,tsx,js,jsx}`.
4. The target is not the importer itself.

Nodes and edges are sorted lexicographically, so the same source tree always
produces byte-identical output.

## Example

Given:

```text
src/a.ts            imports ./b
src/b.ts            imports ./c
src/c.ts            imports (none)
src/tests/a.test.ts imports ../a
```

the full graph is:

```mermaid
flowchart LR
  n0["src/a.ts"]
  n1["src/b.ts"]
  n2["src/c.ts"]
  n3["src/tests/a.test.ts"]
  n0 --> n1
  n1 --> n2
  n3 --> n0
```

With `--mermaid-depth 2`, only two hops from the entry file
(`src/tests/a.test.ts`) are kept:

```mermaid
flowchart LR
  n0["src/a.ts"]
  n1["src/b.ts"]
  n3["src/tests/a.test.ts"]
  n0 --> n1
  n3 --> n0
```

## File shape

`MEMO_LOG_DEPS.md` contains:

- a short provenance note,
- file and edge counts,
- the depth limit when one was supplied,
- one fenced `mermaid` block.

The graph is also available programmatically from
`src/engine/moduleResolution.ts` (`buildModuleGraph`, `renderMermaidGraph`,
`renderDependencyMarkdown`, `writeDependencyGraph`). Dependency counts from the
same resolver feed the `dependents` factor in impact ranking and tickets.
