// Identifies the installed structural parsers so cached analyses are never reused across a
// parser upgrade. Reads each dependency's own package.json; nothing is executed or parsed.
import { createRequire } from "node:module";
import type { StructuralParserUsed } from "./structuralTypes.js";

const nodeRequire = createRequire(import.meta.url);
const versionMemo = new Map<string, string | undefined>();

function installedVersion(packageName: string): string | undefined {
  if (versionMemo.has(packageName)) {
    return versionMemo.get(packageName);
  }
  let version: string | undefined;
  try {
    const manifest = nodeRequire(`${packageName}/package.json`) as { version?: unknown };
    version = typeof manifest.version === "string" && manifest.version.length > 0 ? manifest.version : undefined;
  } catch {
    version = undefined;
  }
  versionMemo.set(packageName, version);
  return version;
}

/**
 * A string that changes whenever the parser behind `parserUsed` is upgraded, or `undefined`
 * when it cannot be determined (callers must then bypass any cache) or there is no parser.
 */
export function structuralParserVersion(parserUsed: StructuralParserUsed): string | undefined {
  switch (parserUsed) {
    case "babel": {
      const babel = installedVersion("@babel/parser");
      return babel === undefined ? undefined : `@babel/parser@${babel}`;
    }
    case "tree-sitter-python": {
      const core = installedVersion("tree-sitter");
      const grammar = installedVersion("tree-sitter-python");
      return core === undefined || grammar === undefined ? undefined : `tree-sitter@${core}+tree-sitter-python@${grammar}`;
    }
    case "python-regex-fallback":
      // Built-in code; its behavior is versioned by the analyzer version in the cache key.
      return "builtin";
    case "none":
      return undefined;
  }
}
