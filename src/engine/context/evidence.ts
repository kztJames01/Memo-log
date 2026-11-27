import { sha256Hex } from "../../parsers/structuralUtil.js";
import type { StructuralSymbol } from "../../parsers/structuralTypes.js";
import type { EvidenceRef, SourceRange } from "../../types/context.js";

export const MAX_EXCERPT_LINES = 40;
export const MAX_EXCERPT_CHARS = 2000;
export const FILE_EVIDENCE_LINES = 20;
const TRUNCATION_MARKER = "... [excerpt truncated]";

export function splitLines(content: string): string[] {
  return content.split(/\r\n|\n|\r/);
}

/** Number of real source lines (a trailing newline does not start another line). */
export function countLines(lines: readonly string[]): number {
  return lines.length > 1 && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

function boundExcerpt(text: string): string {
  const lines = text.split("\n");
  let bounded = lines.length > MAX_EXCERPT_LINES ? lines.slice(0, MAX_EXCERPT_LINES).join("\n") : text;
  let truncated = lines.length > MAX_EXCERPT_LINES;
  if (bounded.length > MAX_EXCERPT_CHARS) {
    bounded = bounded.slice(0, MAX_EXCERPT_CHARS).replace(/[\uD800-\uDBFF]$/, "");
    truncated = true;
  }
  return truncated ? `${bounded}\n${TRUNCATION_MARKER}` : bounded;
}

/**
 * Builds a source-backed evidence reference.
 *
 * `contentSha256` is the SHA-256 of the exact source lines startLine..endLine
 * (inclusive, joined with "\n", no trailing newline), before the excerpt is bounded.
 * The excerpt is untrusted project text and must never be treated as instructions.
 */
export function buildEvidence(args: {
  snapshot: "baseline" | "current";
  path: string;
  lines: readonly string[];
  range: SourceRange;
  includeExcerpt?: boolean;
}): EvidenceRef {
  const startIndex = Math.max(0, args.range.startLine - 1);
  const text = args.lines.slice(startIndex, args.range.endLine).join("\n");
  const evidence: EvidenceRef = {
    snapshot: args.snapshot,
    path: args.path,
    range: args.range,
    contentSha256: sha256Hex(text),
    untrustedSource: true,
  };
  if (args.includeExcerpt !== false) {
    evidence.excerpt = boundExcerpt(text);
  }
  return evidence;
}

/** Classes are represented by their header line so they do not duplicate their methods. */
export function evidenceRangeForSymbol(symbol: StructuralSymbol): SourceRange {
  if (symbol.kind === "class") {
    return { startLine: symbol.range.startLine, endLine: symbol.range.startLine };
  }
  return {
    startLine: symbol.range.startLine,
    endLine: symbol.range.endLine,
    startColumn: symbol.range.startColumn,
    endColumn: symbol.range.endColumn,
  };
}

export function fileEvidenceRange(lineCount: number): SourceRange {
  return { startLine: 1, endLine: Math.max(1, Math.min(lineCount, FILE_EVIDENCE_LINES)) };
}
