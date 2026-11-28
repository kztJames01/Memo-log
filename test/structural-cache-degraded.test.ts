// tree-sitter cannot be loaded in this file (mocked), so Python degrades to the regex fallback.
import type * as NodeModule from "node:module";
import { describe, expect, it, vi } from "vitest";

vi.mock("node:module", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeModule>();
  return {
    ...actual,
    createRequire: (url: string | URL) => {
      const real = actual.createRequire(url);
      const wrapped = ((id: string) => {
        if (id === "tree-sitter") {
          throw new Error("simulated tree-sitter load failure");
        }
        return real(id);
      }) as typeof real;
      return Object.assign(wrapped, real);
    },
  };
});

import { MemoryStructuralCache, analyzeFileStructureCached, structuralCacheKeyFor } from "../src/engine/structuralCache.js";

describe("degraded parser results are never cached under the full parser's key (M13)", () => {
  const PY = "def alpha(a: str) -> str:\n    return a + 'x'\n";

  it("returns the labeled fallback and stores nothing", () => {
    const cache = new MemoryStructuralCache();
    const result = analyzeFileStructureCached("pkg/a.py", PY, {}, cache);
    expect(result.parserUsed).toBe("python-regex-fallback");
    expect(result.parseStatus).toBe("fallback");
    expect(structuralCacheKeyFor("pkg/a.py", PY, {})).toBeDefined(); // the key names tree-sitter-python
    expect(cache.stats()).toMatchObject({ sets: 0, entries: 0, misses: 1 });
    analyzeFileStructureCached("pkg/a.py", PY, {}, cache);
    expect(cache.stats()).toMatchObject({ sets: 0, entries: 0, hits: 0, misses: 2 });
  });

  it("still caches the explicit regex mode under its own key", () => {
    const cache = new MemoryStructuralCache();
    analyzeFileStructureCached("pkg/a.py", PY, { pythonParser: "regex" }, cache);
    expect(cache.stats().sets).toBe(1);
  });
});
