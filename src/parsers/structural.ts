import { analyzeJsTsStructure } from "./jsTsStructural.js";
import { analyzePythonStructure } from "./pythonStructural.js";
import type { AnalyzeFileOptions, StructuralFileAnalysis } from "./structuralTypes.js";
import { sha256Hex } from "./structuralUtil.js";
import { detectLang } from "./types.js";

export type {
  AnalyzeFileOptions,
  StructuralFileAnalysis,
  StructuralImport,
  StructuralParseError,
  StructuralRange,
  StructuralSymbol,
  SyntacticCall,
} from "./structuralTypes.js";
export { utf8ByteColumnToUtf16 } from "./pythonStructural.js";

/** True when memo-log has a structural analyzer for this path (TS/JS and Python only). */
export function isStructurallySupported(relPath: string): boolean {
  const lang = detectLang(relPath);
  return lang === "ts" || lang === "py";
}

/**
 * Analyzes one file. Pure and synchronous: it never reads the filesystem and never
 * executes project code. Unsupported languages are reported, not guessed at.
 */
export function analyzeFileStructure(
  relPath: string,
  content: string,
  options: AnalyzeFileOptions = {},
): StructuralFileAnalysis {
  const lang = detectLang(relPath);
  if (lang === "ts") {
    return analyzeJsTsStructure(relPath, content);
  }
  if (lang === "py") {
    return analyzePythonStructure(relPath, content, options);
  }
  return {
    path: relPath,
    language: "other",
    contentHash: sha256Hex(content),
    parseStatus: "unsupported",
    parserUsed: "none",
    symbols: [],
    imports: [],
    ambiguousSymbols: [],
    parseErrors: [],
    warnings: [],
  };
}
