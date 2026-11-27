// Structural (symbol / call / import) extraction for Python using Tree-sitter.
// The native module is loaded lazily. If it cannot load, a clearly labeled regex
// inventory is returned instead; that inventory never supports change claims.
import { createRequire } from "node:module";
import type {
  AnalyzeFileOptions,
  StructuralFileAnalysis,
  StructuralImport,
  StructuralParseError,
  StructuralRange,
  StructuralSymbol,
  StructuralSymbolKind,
  SyntacticCall,
} from "./structuralTypes.js";
import { duplicateNames, normalizeHeader, sha256Hex, truncate } from "./structuralUtil.js";

interface TsPoint {
  row: number;
  column: number;
}

interface TsNode {
  id: number;
  type: string;
  text: string;
  startPosition: TsPoint;
  endPosition: TsPoint;
  children: TsNode[];
  namedChildren: TsNode[];
  childCount: number;
  hasError: boolean;
  isError: boolean;
  isMissing: boolean;
  parent: TsNode | null;
  childForFieldName(name: string): TsNode | null;
}

interface TsTree {
  rootNode: TsNode;
}

interface TsParser {
  setLanguage(language: unknown): void;
  parse(input: string): TsTree;
}

type TsParserConstructor = new () => TsParser;

type ColumnMode = "utf16" | "utf8";

interface LoadedParser {
  parser: TsParser;
  columnMode: ColumnMode;
}

type LoadResult = { ok: true; value: LoadedParser } | { ok: false; reason: string };

let loadResult: LoadResult | undefined;

/**
 * Converts a Tree-sitter UTF-8 byte column on one line to a UTF-16 code-unit
 * column (the unit JavaScript string indices and Babel use).
 */
export function utf8ByteColumnToUtf16(lineText: string, byteColumn: number): number {
  return Buffer.from(lineText, "utf8").subarray(0, byteColumn).toString("utf8").length;
}

function findFirst(node: TsNode, type: string): TsNode | null {
  if (node.type === type) {
    return node;
  }
  for (const child of node.children) {
    const found = findFirst(child, type);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

/**
 * The binding reports columns either as UTF-16 code units or as UTF-8 bytes
 * depending on version. Probe once so positions are always converted correctly.
 */
function detectColumnMode(parser: TsParser): ColumnMode | null {
  const sample = 's = "é🚀"; f()\n';
  const call = findFirst(parser.parse(sample).rootNode, "call");
  if (call === null) {
    return null;
  }
  const column = call.startPosition.column;
  const utf16 = sample.indexOf("f()");
  const utf8 = Buffer.byteLength(sample.slice(0, utf16), "utf8");
  if (column === utf16) {
    return "utf16";
  }
  if (column === utf8) {
    return "utf8";
  }
  return null;
}

function loadParser(): LoadResult {
  if (loadResult !== undefined) {
    return loadResult;
  }
  try {
    const nodeRequire = createRequire(import.meta.url);
    const ParserCtor = nodeRequire("tree-sitter") as TsParserConstructor;
    const language = nodeRequire("tree-sitter-python") as unknown;
    const parser = new ParserCtor();
    parser.setLanguage(language);
    const columnMode = detectColumnMode(parser);
    if (columnMode === null) {
      loadResult = {
        ok: false,
        reason: "tree-sitter reported columns that are neither UTF-16 code units nor UTF-8 bytes",
      };
    } else {
      loadResult = { ok: true, value: { parser, columnMode } };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] ?? "unknown error" : "unknown error";
    loadResult = { ok: false, reason: `tree-sitter could not be loaded (${truncate(message, 120)})` };
  }
  return loadResult;
}

class Locator {
  private readonly lines: string[];

  public constructor(
    content: string,
    private readonly mode: ColumnMode,
  ) {
    this.lines = content.split("\n");
  }

  public column(point: TsPoint): number {
    if (this.mode === "utf16") {
      return point.column;
    }
    return utf8ByteColumnToUtf16(this.lines[point.row] ?? "", point.column);
  }

  public slice(start: TsPoint, end: TsPoint): string {
    const startColumn = this.column(start);
    const endColumn = this.column(end);
    if (start.row === end.row) {
      return (this.lines[start.row] ?? "").slice(startColumn, endColumn);
    }
    const parts: string[] = [(this.lines[start.row] ?? "").slice(startColumn)];
    for (let row = start.row + 1; row < end.row; row += 1) {
      parts.push(this.lines[row] ?? "");
    }
    parts.push((this.lines[end.row] ?? "").slice(0, endColumn));
    return parts.join("\n");
  }

  public range(start: TsPoint, end: TsPoint): StructuralRange {
    return {
      startLine: start.row + 1,
      endLine: end.row + 1,
      startColumn: this.column(start),
      endColumn: this.column(end),
    };
  }
}

function isPrivateName(name: string): boolean {
  return name.startsWith("_") && !(name.startsWith("__") && name.endsWith("__"));
}

/** Comment-free structural token stream (node open/close markers plus leaf text). */
function skeletonFingerprint(root: TsNode): string {
  const parts: string[] = [];
  const stack: Array<TsNode | null> = [root];
  while (stack.length > 0) {
    const item = stack.pop();
    if (item === undefined) {
      break;
    }
    if (item === null) {
      parts.push(")");
      continue;
    }
    if (item.type === "comment") {
      continue;
    }
    if (item.childCount === 0) {
      parts.push(`${item.type}\u0001${item.text}\u0002`);
      continue;
    }
    parts.push(`(${item.type}`);
    stack.push(null);
    const children = item.children;
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i];
      if (child !== undefined) {
        stack.push(child);
      }
    }
  }
  return sha256Hex(parts.join(""));
}

function paramFromNode(node: TsNode): string | null {
  switch (node.type) {
    case "identifier":
      return node.text;
    case "typed_parameter": {
      const first = node.namedChildren.find((child) => child.type !== "comment");
      return first === undefined ? null : paramFromNode(first);
    }
    case "default_parameter":
    case "typed_default_parameter": {
      const name = node.childForFieldName("name");
      return name === null ? null : paramFromNode(name);
    }
    case "list_splat_pattern": {
      const inner = node.namedChildren[0];
      return inner === undefined ? null : `*${inner.text}`;
    }
    case "dictionary_splat_pattern": {
      const inner = node.namedChildren[0];
      return inner === undefined ? null : `**${inner.text}`;
    }
    case "positional_separator":
    case "keyword_separator":
    case "comment":
      return null;
    default:
      return truncate(normalizeHeader(node.text), 60);
  }
}

function paramNames(parameters: TsNode | null, isMethod: boolean): string[] {
  if (parameters === null) {
    return [];
  }
  const names: string[] = [];
  for (const child of parameters.namedChildren) {
    const name = paramFromNode(child);
    if (name !== null) {
      names.push(name);
    }
  }
  if (isMethod && (names[0] === "self" || names[0] === "cls")) {
    names.shift();
  }
  return names;
}

function docstringOf(body: TsNode | null): string | undefined {
  if (body === null) {
    return undefined;
  }
  const first = body.namedChildren.find((child) => child.type !== "comment");
  if (first === undefined || first.type !== "expression_statement") {
    return undefined;
  }
  const literal = first.namedChildren[0];
  if (literal === undefined || literal.type !== "string") {
    return undefined;
  }
  const match = /^[rRuUbBfF]{0,2}("""|'''|"|')([\s\S]*)\1$/.exec(literal.text);
  const inner = match?.[2];
  if (inner === undefined) {
    return undefined;
  }
  const doc = inner.trim();
  return doc.length > 0 ? doc : undefined;
}

function calleeName(node: TsNode): string | null {
  switch (node.type) {
    case "identifier":
      return node.text;
    case "attribute":
      return node.text.replace(/\s+/g, "");
    case "call":
      return null;
    default:
      return truncate(normalizeHeader(node.text), 80);
  }
}

function collectCalls(
  root: TsNode,
  boundaries: ReadonlySet<number>,
  locator: Locator,
  out: SyntacticCall[],
): void {
  const walk = (node: TsNode, isRoot: boolean): void => {
    if (!isRoot && boundaries.has(node.id)) {
      return;
    }
    if (node.type === "call") {
      const fn = node.childForFieldName("function");
      // `raise Foo(...)` instantiates an exception; like `throw new Foo()` in JS/TS it is
      // not recorded as a syntactic call.
      const isRaised = node.parent !== null && node.parent.type === "raise_statement";
      if (fn !== null && !isRaised) {
        const callee = calleeName(fn);
        if (callee !== null) {
          out.push({
            callee,
            line: node.startPosition.row + 1,
            column: locator.column(node.startPosition),
          });
        }
      }
    }
    for (const child of node.children) {
      walk(child, false);
    }
  };
  walk(root, true);
}

interface RawSymbol {
  symbol: StructuralSymbol;
  boundaryId: number | null;
  callRoot: TsNode | null;
}

interface Collector {
  relPath: string;
  locator: Locator;
  raws: RawSymbol[];
}

function headerBeforeColon(node: TsNode, locator: Locator): string {
  let colon: TsNode | undefined;
  for (const child of node.children) {
    if (child.type === ":") {
      colon = child;
    }
  }
  const end = colon !== undefined ? colon.startPosition : node.endPosition;
  return normalizeHeader(locator.slice(node.startPosition, end));
}

function registerFunction(
  collector: Collector,
  definition: TsNode,
  outer: TsNode,
  decorators: string[],
  scope: readonly string[],
  parentKind: "module" | "class" | "function",
  parentExported: boolean,
): void {
  const nameNode = definition.childForFieldName("name");
  const body = definition.childForFieldName("body");
  if (nameNode === null || body === null) {
    return;
  }
  const name = nameNode.text;
  const isMethod = parentKind === "class";
  const kind: StructuralSymbolKind = isMethod ? "method" : "function";
  const qualifiedName = [...scope, name].join(".");
  const exported = parentKind === "module" || isMethod ? parentExported && !isPrivateName(name) : false;

  collector.raws.push({
    symbol: {
      file: collector.relPath,
      language: "py",
      qualifiedName,
      name,
      kind,
      exported,
      async: definition.children.some((child) => child.type === "async"),
      decorators,
      params: paramNames(definition.childForFieldName("parameters"), isMethod),
      signature: headerBeforeColon(definition, collector.locator),
      range: collector.locator.range(outer.startPosition, definition.endPosition),
      bodyFingerprint: skeletonFingerprint(body),
      calls: [],
      doc: docstringOf(body),
    },
    boundaryId: definition.id,
    callRoot: body,
  });

  visitChildren(collector, body, [...scope, name], "function", false);
}

function registerClass(
  collector: Collector,
  definition: TsNode,
  outer: TsNode,
  decorators: string[],
  scope: readonly string[],
  parentKind: "module" | "class" | "function",
  parentExported: boolean,
): void {
  const nameNode = definition.childForFieldName("name");
  const body = definition.childForFieldName("body");
  if (nameNode === null || body === null) {
    return;
  }
  const name = nameNode.text;
  const qualifiedName = [...scope, name].join(".");
  const exported = parentKind === "module" ? parentExported && !isPrivateName(name) : false;
  const signature = headerBeforeColon(definition, collector.locator);

  collector.raws.push({
    symbol: {
      file: collector.relPath,
      language: "py",
      qualifiedName,
      name,
      kind: "class",
      exported,
      async: false,
      decorators,
      params: [],
      signature,
      range: collector.locator.range(outer.startPosition, definition.endPosition),
      bodyFingerprint: sha256Hex(`class-header\u0001${signature}`),
      calls: [],
      doc: docstringOf(body),
    },
    boundaryId: definition.id,
    callRoot: null,
  });

  visitChildren(collector, body, [...scope, name], "class", exported);
}

function decoratorTexts(decorated: TsNode): string[] {
  return decorated.children
    .filter((child) => child.type === "decorator")
    .map((child) => normalizeHeader(child.text.replace(/^@\s*/, "")));
}

function registerModuleAssignment(collector: Collector, statement: TsNode): void {
  const assignment = statement.namedChildren[0];
  if (assignment === undefined || assignment.type !== "assignment") {
    return;
  }
  const left = assignment.childForFieldName("left");
  if (left === null || left.type !== "identifier") {
    return;
  }
  const right = assignment.childForFieldName("right");
  const name = left.text;
  const headerEnd = right !== null ? right.startPosition : assignment.endPosition;
  const signature = normalizeHeader(
    collector.locator.slice(assignment.startPosition, headerEnd),
  ).replace(/\s*=$/, "");
  collector.raws.push({
    symbol: {
      file: collector.relPath,
      language: "py",
      qualifiedName: name,
      name,
      kind: "const",
      exported: !isPrivateName(name),
      async: false,
      decorators: [],
      params: [],
      signature,
      range: collector.locator.range(statement.startPosition, statement.endPosition),
      bodyFingerprint: skeletonFingerprint(right ?? assignment),
      calls: [],
    },
    boundaryId: null,
    callRoot: right,
  });
}

function visitChildren(
  collector: Collector,
  node: TsNode,
  scope: readonly string[],
  parentKind: "module" | "class" | "function",
  parentExported: boolean,
): void {
  for (const child of node.namedChildren) {
    switch (child.type) {
      case "decorated_definition": {
        const definition = child.childForFieldName("definition");
        if (definition === null) {
          break;
        }
        const decorators = decoratorTexts(child);
        if (definition.type === "function_definition") {
          registerFunction(collector, definition, child, decorators, scope, parentKind, parentExported);
        } else if (definition.type === "class_definition") {
          registerClass(collector, definition, child, decorators, scope, parentKind, parentExported);
        }
        break;
      }
      case "function_definition":
        registerFunction(collector, child, child, [], scope, parentKind, parentExported);
        break;
      case "class_definition":
        registerClass(collector, child, child, [], scope, parentKind, parentExported);
        break;
      case "expression_statement":
        if (parentKind === "module" && node.type === "module") {
          registerModuleAssignment(collector, child);
        }
        break;
      case "comment":
        break;
      default:
        // Definitions inside compound statements (if/try/with/for ...) keep the same scope.
        visitChildren(collector, child, scope, parentKind, parentExported);
    }
  }
}

function collectImports(root: TsNode): StructuralImport[] {
  const imports: StructuralImport[] = [];

  const walk = (node: TsNode): void => {
    if (node.type === "import_statement") {
      for (const child of node.namedChildren) {
        if (child.type === "dotted_name") {
          imports.push({
            specifier: child.text,
            names: [`* as ${child.text}`],
            isRelative: false,
            isNamespaceOrAlias: true,
            isDynamic: false,
            isTypeOnly: false,
            line: node.startPosition.row + 1,
          });
        } else if (child.type === "aliased_import") {
          const target = child.childForFieldName("name");
          const alias = child.childForFieldName("alias");
          if (target !== null && alias !== null) {
            imports.push({
              specifier: target.text,
              names: [`* as ${alias.text}`],
              isRelative: false,
              isNamespaceOrAlias: true,
              isDynamic: false,
              isTypeOnly: false,
              line: node.startPosition.row + 1,
            });
          }
        }
      }
      return;
    }
    if (node.type === "import_from_statement") {
      const moduleNode = node.childForFieldName("module_name");
      if (moduleNode !== null) {
        const specifier = moduleNode.text.replace(/\s+/g, "");
        const names: string[] = [];
        let aliased = false;
        for (const child of node.namedChildren) {
          if (child.id === moduleNode.id) {
            continue;
          }
          if (child.type === "dotted_name") {
            names.push(child.text);
          } else if (child.type === "aliased_import") {
            const target = child.childForFieldName("name");
            const alias = child.childForFieldName("alias");
            if (target !== null && alias !== null) {
              names.push(`${target.text} as ${alias.text}`);
              aliased = true;
            }
          } else if (child.type === "wildcard_import") {
            names.push("*");
            aliased = true;
          }
        }
        imports.push({
          specifier,
          names,
          isRelative: specifier.startsWith("."),
          isNamespaceOrAlias: aliased,
          isDynamic: false,
          isTypeOnly: false,
          line: node.startPosition.row + 1,
        });
      }
      return;
    }
    for (const child of node.namedChildren) {
      walk(child);
    }
  };
  walk(root);

  return imports.sort(
    (a, b) =>
      a.line - b.line ||
      (a.specifier < b.specifier ? -1 : a.specifier > b.specifier ? 1 : 0) ||
      a.names.join(",").localeCompare(b.names.join(",")),
  );
}

const MAX_REPORTED_PARSE_ERRORS = 20;

function collectParseErrors(root: TsNode, locator: Locator): StructuralParseError[] {
  const errors: StructuralParseError[] = [];
  const walk = (node: TsNode): void => {
    if (errors.length >= MAX_REPORTED_PARSE_ERRORS) {
      return;
    }
    if (node.isMissing) {
      errors.push({
        line: node.startPosition.row + 1,
        column: locator.column(node.startPosition),
        message: `Missing ${node.type}`,
      });
      return;
    }
    if (node.isError || node.type === "ERROR") {
      const firstLine = node.text.split("\n")[0] ?? "";
      errors.push({
        line: node.startPosition.row + 1,
        column: locator.column(node.startPosition),
        message: `Syntax error near "${truncate(normalizeHeader(firstLine), 40)}"`,
      });
      return;
    }
    if (!node.hasError) {
      return;
    }
    for (const child of node.children) {
      walk(child);
    }
  };
  walk(root);
  if (errors.length === 0) {
    errors.push({ line: 1, column: 0, message: "Syntax error" });
  }
  return errors;
}

const FALLBACK_DEF = /^(async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
const FALLBACK_CLASS = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\s*[(:]/;

function fallbackAnalysis(
  relPath: string,
  content: string,
  contentHash: string,
  reason: string,
): StructuralFileAnalysis {
  const symbols: StructuralSymbol[] = [];
  const lines = content.split("\n");
  lines.forEach((rawLine, index) => {
    const line = rawLine.replace(/\r$/, "");
    const def = FALLBACK_DEF.exec(line);
    const cls = def === null ? FALLBACK_CLASS.exec(line) : null;
    const name = def?.[2] ?? cls?.[1];
    if (name === undefined) {
      return;
    }
    symbols.push({
      file: relPath,
      language: "py",
      qualifiedName: name,
      name,
      kind: def !== null ? "function" : "class",
      exported: !isPrivateName(name),
      async: def?.[1] !== undefined,
      decorators: [],
      params: [],
      signature: normalizeHeader(line).replace(/:$/, ""),
      range: { startLine: index + 1, endLine: index + 1, startColumn: 0, endColumn: line.length },
      bodyFingerprint: sha256Hex(line),
      calls: [],
    });
  });
  return {
    path: relPath,
    language: "py",
    contentHash,
    parseStatus: "fallback",
    parserUsed: "python-regex-fallback",
    symbols,
    imports: [],
    ambiguousSymbols: duplicateNames(symbols.map((s) => s.qualifiedName)),
    parseErrors: [],
    warnings: [
      `python-regex-fallback: ${reason}; only a top-level definition inventory was extracted. Bodies, calls, imports and nested symbols are not analyzed, so no change claims are made for ${relPath}.`,
    ],
  };
}

export function analyzePythonStructure(
  relPath: string,
  content: string,
  options: AnalyzeFileOptions = {},
): StructuralFileAnalysis {
  const contentHash = sha256Hex(content);

  if (options.pythonParser === "regex") {
    return fallbackAnalysis(relPath, content, contentHash, "regex parsing was requested");
  }

  const loaded = loadParser();
  if (!loaded.ok) {
    return fallbackAnalysis(relPath, content, contentHash, loaded.reason);
  }

  let root: TsNode;
  try {
    root = loaded.value.parser.parse(content).rootNode;
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] ?? "unknown error" : "unknown error";
    return fallbackAnalysis(
      relPath,
      content,
      contentHash,
      `tree-sitter failed to parse the file (${truncate(message, 120)})`,
    );
  }

  const locator = new Locator(content, loaded.value.columnMode);

  if (root.hasError) {
    return {
      path: relPath,
      language: "py",
      contentHash,
      parseStatus: "parse_error",
      parserUsed: "tree-sitter-python",
      symbols: [],
      imports: [],
      ambiguousSymbols: [],
      parseErrors: collectParseErrors(root, locator),
      warnings: [`PARSE_ERROR: ${relPath} could not be parsed; no symbols or imports were extracted.`],
    };
  }

  const collector: Collector = { relPath, locator, raws: [] };
  visitChildren(collector, root, [], "module", true);

  const boundaries = new Set<number>();
  for (const raw of collector.raws) {
    if (raw.boundaryId !== null) {
      boundaries.add(raw.boundaryId);
    }
  }
  const symbols: StructuralSymbol[] = collector.raws.map((raw) => {
    const calls: SyntacticCall[] = [];
    if (raw.callRoot !== null) {
      collectCalls(raw.callRoot, boundaries, locator, calls);
    }
    return { ...raw.symbol, calls };
  });

  return {
    path: relPath,
    language: "py",
    contentHash,
    parseStatus: "parsed",
    parserUsed: "tree-sitter-python",
    symbols,
    imports: collectImports(root),
    ambiguousSymbols: duplicateNames(symbols.map((s) => s.qualifiedName)),
    parseErrors: [],
    warnings: [],
  };
}
