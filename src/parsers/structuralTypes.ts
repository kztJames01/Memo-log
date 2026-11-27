// Normalized structural facts shared by the JS/TS and Python analyzers.
// These are additive: they do not replace the ParserPlugin / ParsedFile contract.

export interface SyntacticCall {
  /** Callee as written in source, for example `validateToken` or `session.refresh`. */
  callee: string;
  /** 1-based line of the call expression start. */
  line: number;
  /** 0-based UTF-16 code-unit column of the call expression start. */
  column: number;
}

export type StructuralLanguage = "ts" | "py";

export type StructuralSymbolKind = "function" | "method" | "class" | "arrow_function" | "const";

export interface StructuralRange {
  /** 1-based inclusive line. */
  startLine: number;
  /** 1-based inclusive line. */
  endLine: number;
  /** 0-based UTF-16 code-unit column on startLine. */
  startColumn: number;
  /** 0-based UTF-16 code-unit column on endLine. */
  endColumn: number;
}

export interface StructuralSymbol {
  /** POSIX path relative to the project root. */
  file: string;
  language: StructuralLanguage;
  /** Dot-joined lexical scope, for example `SessionStore.rotate` or `outer.inner`. */
  qualifiedName: string;
  name: string;
  kind: StructuralSymbolKind;
  exported: boolean;
  async: boolean;
  decorators: string[];
  /** Ordered normalized parameter names (Python `self`/`cls` excluded for methods). */
  params: string[];
  /** Whitespace-normalized declaration header as written in source. */
  signature: string;
  range: StructuralRange;
  /** SHA-256 over a comment- and whitespace-free token/AST stream of the body. */
  bodyFingerprint: string;
  /** Syntactic calls in this symbol's own body. Nested symbols' calls are not included. */
  calls: SyntacticCall[];
  doc?: string | undefined;
}

export interface StructuralImport {
  /** Module specifier as written (Python keeps leading dots, for example `..auth.session`). */
  specifier: string;
  /**
   * Imported bindings as written. Namespace bindings use `* as <local>`;
   * aliased bindings use `<name> as <local>`.
   */
  names: string[];
  isRelative: boolean;
  /** True for namespace imports, wildcard imports and any binding whose local name differs. */
  isNamespaceOrAlias: boolean;
  isDynamic: boolean;
  isTypeOnly: boolean;
  /** 1-based line. */
  line: number;
}

export type StructuralParseStatus = "parsed" | "parse_error" | "fallback" | "unsupported";

export type StructuralParserUsed =
  | "babel"
  | "tree-sitter-python"
  | "python-regex-fallback"
  | "none";

export interface StructuralParseError {
  line: number;
  column: number;
  message: string;
}

export interface StructuralFileAnalysis {
  path: string;
  language: StructuralLanguage | "other";
  contentHash: string;
  parseStatus: StructuralParseStatus;
  parserUsed: StructuralParserUsed;
  symbols: StructuralSymbol[];
  imports: StructuralImport[];
  /** Qualified names that occur more than once in this file; never paired across snapshots. */
  ambiguousSymbols: string[];
  parseErrors: StructuralParseError[];
  warnings: string[];
}

export interface AnalyzeFileOptions {
  /**
   * `auto` (default) uses Tree-sitter for Python and degrades to the labeled regex
   * inventory if the native module cannot load. `regex` forces the fallback.
   */
  pythonParser?: "auto" | "regex" | undefined;
}
