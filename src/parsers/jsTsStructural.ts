// Structural (symbol / call / import) extraction for JS and TS using Babel.
// Static evidence only: nothing here executes project source.
import { createHash } from "node:crypto";
import { parse } from "@babel/parser";
import type { ParserOptions } from "@babel/parser";
import type {
  StructuralFileAnalysis,
  StructuralImport,
  StructuralParseError,
  StructuralRange,
  StructuralSymbol,
  StructuralSymbolKind,
  SyntacticCall,
} from "./structuralTypes.js";
import {
  duplicateNames,
  normalizeHeader,
  sha256Hex,
  stripPositionSuffix,
  truncate,
} from "./structuralUtil.js";

interface Position {
  line: number;
  column: number;
}

interface AstNode {
  type: string;
  start: number;
  end: number;
  loc: { start: Position; end: Position };
  [key: string]: unknown;
}

interface BabelToken {
  type: unknown;
  value?: unknown;
  start: number;
  end: number;
}

interface BabelComment {
  type: string;
  value: string;
}

interface ParsedAst {
  program: AstNode;
  errors?: Array<{ message: string; loc?: Position }>;
  tokens?: BabelToken[];
}

interface RawSymbol {
  symbol: StructuralSymbol;
  /** Node whose own body must not leak calls into the enclosing symbol. */
  boundary: AstNode;
  /** Node whose subtree is scanned for this symbol's own calls. */
  callRoot: AstNode | null;
}

const SKIP_KEYS = new Set([
  "loc",
  "start",
  "end",
  "extra",
  "range",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "comments",
  "tokens",
  "errors",
]);

const FUNCTION_VALUE_TYPES = new Set(["ArrowFunctionExpression", "FunctionExpression"]);
const COMMENT_TOKEN_TYPES = new Set(["CommentLine", "CommentBlock"]);

function isNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string" &&
    typeof (value as { start?: unknown }).start === "number" &&
    typeof (value as { end?: unknown }).end === "number"
  );
}

function asNode(value: unknown): AstNode | null {
  return isNode(value) ? value : null;
}

function asNodes(value: unknown): AstNode[] {
  return Array.isArray(value) ? value.filter(isNode) : [];
}

/** Child nodes in source order. */
function childNodes(node: AstNode): AstNode[] {
  const out: AstNode[] = [];
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) {
      continue;
    }
    const value = node[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) {
          out.push(item);
        }
      }
    } else if (isNode(value)) {
      out.push(value);
    }
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

function babelOptions(relPath: string): ParserOptions {
  const lower = relPath.toLowerCase();
  const plainTs = lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts");
  return {
    sourceType: "unambiguous",
    plugins: plainTs
      ? ["typescript", "decorators-legacy"]
      : ["typescript", "jsx", "decorators-legacy"],
    errorRecovery: true,
    tokens: true,
  };
}

function toRange(node: AstNode): StructuralRange {
  return {
    startLine: node.loc.start.line,
    endLine: node.loc.end.line,
    startColumn: node.loc.start.column,
    endColumn: node.loc.end.column,
  };
}

function tokenLabel(token: BabelToken): string {
  const type = token.type;
  if (typeof type === "string") {
    return type;
  }
  if (typeof type === "object" && type !== null && "label" in type) {
    return String((type as { label: unknown }).label);
  }
  return "?";
}

function tokenValue(token: BabelToken): string {
  const value = token.value;
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value);
}

class TokenIndex {
  private readonly starts: number[] = [];
  private readonly ends: number[] = [];
  private readonly parts: string[] = [];

  public constructor(tokens: readonly BabelToken[]) {
    for (const token of tokens) {
      const label = tokenLabel(token);
      if (COMMENT_TOKEN_TYPES.has(label) || label === "eof") {
        continue;
      }
      this.starts.push(token.start);
      this.ends.push(token.end);
      this.parts.push(`${label}\u0001${tokenValue(token)}\u0002`);
    }
  }

  /** SHA-256 of the comment-free token stream inside [start, end]. */
  public fingerprint(start: number, end: number): string {
    let low = 0;
    let high = this.starts.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if ((this.starts[mid] ?? 0) < start) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    const hash = createHash("sha256");
    for (let i = low; i < this.starts.length; i += 1) {
      if ((this.starts[i] ?? 0) >= end) {
        break;
      }
      if ((this.ends[i] ?? 0) <= end) {
        hash.update(this.parts[i] ?? "", "utf8");
      }
    }
    return hash.digest("hex");
  }
}

function identifierName(node: AstNode | null): string | null {
  if (node === null) {
    return null;
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  return null;
}

function memberKeyName(key: AstNode | null, computed: boolean): string {
  if (key === null) {
    return "[computed]";
  }
  if (!computed && key.type === "Identifier" && typeof key.name === "string") {
    return key.name;
  }
  if (key.type === "StringLiteral" && typeof key.value === "string") {
    return key.value;
  }
  if (key.type === "NumericLiteral") {
    return String(key.value);
  }
  if (key.type === "PrivateName") {
    const id = asNode(key.id);
    return `#${identifierName(id) ?? "private"}`;
  }
  return "[computed]";
}

function normalizeJsDoc(value: string): string {
  return value
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\*?\s?/, "").replace(/\s+$/, ""))
    .join("\n")
    .trim();
}

function jsDocFrom(nodes: ReadonlyArray<AstNode | null>): string | undefined {
  for (const node of nodes) {
    if (node === null) {
      continue;
    }
    const comments = node.leadingComments;
    if (!Array.isArray(comments) || comments.length === 0) {
      continue;
    }
    const last = comments[comments.length - 1] as BabelComment | undefined;
    if (last !== undefined && last.type === "CommentBlock" && last.value.startsWith("*")) {
      const doc = normalizeJsDoc(last.value);
      return doc.length > 0 ? doc : undefined;
    }
  }
  return undefined;
}

function simpleChain(node: AstNode | null): string | null {
  if (node === null) {
    return null;
  }
  if (node.type === "Identifier" && typeof node.name === "string") {
    return node.name;
  }
  if (node.type === "ThisExpression") {
    return "this";
  }
  if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
    if (node.computed === true) {
      return null;
    }
    const property = asNode(node.property);
    const objectText = simpleChain(asNode(node.object));
    const propertyName = property !== null && property.type === "Identifier" ? identifierName(property) : null;
    if (objectText !== null && propertyName !== null) {
      return `${objectText}.${propertyName}`;
    }
  }
  return null;
}

function calleeText(callee: AstNode, content: string): string {
  const chain = simpleChain(callee);
  if (chain !== null) {
    return chain;
  }
  if (callee.type === "Super") {
    return "super";
  }
  return truncate(normalizeHeader(content.slice(callee.start, callee.end)), 80);
}

function paramName(node: AstNode, content: string): string | null {
  switch (node.type) {
    case "Identifier": {
      const name = identifierName(node);
      return name === "this" ? null : name;
    }
    case "AssignmentPattern": {
      const left = asNode(node.left);
      return left === null ? null : paramName(left, content);
    }
    case "RestElement": {
      const argument = asNode(node.argument);
      const inner = argument === null ? null : paramName(argument, content);
      return inner === null ? null : `...${inner}`;
    }
    case "TSParameterProperty": {
      const parameter = asNode(node.parameter);
      return parameter === null ? null : paramName(parameter, content);
    }
    default:
      return truncate(normalizeHeader(content.slice(node.start, node.end)), 60);
  }
}

function decoratorTexts(node: AstNode, content: string): string[] {
  return asNodes(node.decorators).map((decorator) => {
    const expression = asNode(decorator.expression) ?? decorator;
    return normalizeHeader(content.slice(expression.start, expression.end));
  });
}

interface CollectContext {
  relPath: string;
  content: string;
  tokens: TokenIndex;
  raws: RawSymbol[];
  exportedLocals: Set<string>;
}

function pushFunction(
  ctx: CollectContext,
  args: {
    fn: AstNode;
    outer: AstNode;
    docNodes: ReadonlyArray<AstNode | null>;
    qualifiedName: string;
    name: string;
    kind: StructuralSymbolKind;
    exported: boolean;
    decoratorHost: AstNode | null;
  },
): boolean {
  const body = asNode(args.fn.body);
  if (body === null) {
    return false;
  }
  const header = normalizeHeader(ctx.content.slice(args.fn.start, body.start));
  const params: string[] = [];
  for (const param of asNodes(args.fn.params)) {
    const name = paramName(param, ctx.content);
    if (name !== null) {
      params.push(name);
    }
  }
  const symbol: StructuralSymbol = {
    file: ctx.relPath,
    language: "ts",
    qualifiedName: args.qualifiedName,
    name: args.name,
    kind: args.kind,
    exported: args.exported,
    async: args.fn.async === true,
    decorators: args.decoratorHost === null ? [] : decoratorTexts(args.decoratorHost, ctx.content),
    params,
    signature: args.kind === "arrow_function" ? `${args.name} = ${header}` : header,
    range: toRange(args.outer),
    bodyFingerprint: ctx.tokens.fingerprint(body.start, body.end),
    calls: [],
    doc: jsDocFrom(args.docNodes),
  };
  ctx.raws.push({ symbol, boundary: args.fn, callRoot: body });
  return true;
}

function visitNode(
  ctx: CollectContext,
  node: AstNode,
  scope: readonly string[],
  exportWrap: AstNode | null,
): void {
  switch (node.type) {
    case "ExportNamedDeclaration":
    case "ExportDefaultDeclaration": {
      const declaration = asNode(node.declaration);
      if (declaration === null) {
        if (node.type === "ExportNamedDeclaration" && node.source === null) {
          for (const specifier of asNodes(node.specifiers)) {
            const local = identifierName(asNode(specifier.local));
            if (local !== null) {
              ctx.exportedLocals.add(local);
            }
          }
        }
        return;
      }
      if (declaration.type === "Identifier") {
        const local = identifierName(declaration);
        if (local !== null) {
          ctx.exportedLocals.add(local);
        }
        return;
      }
      if (FUNCTION_VALUE_TYPES.has(declaration.type)) {
        const name = "default";
        const qualifiedName = [...scope, name].join(".");
        const pushed = pushFunction(ctx, {
          fn: declaration,
          outer: node,
          docNodes: [node],
          qualifiedName,
          name,
          kind: "arrow_function",
          exported: true,
          decoratorHost: null,
        });
        if (pushed) {
          visitNode(ctx, asNode(declaration.body) as AstNode, [...scope, name], null);
        }
        return;
      }
      visitNode(ctx, declaration, scope, node);
      return;
    }
    case "FunctionDeclaration": {
      const name = identifierName(asNode(node.id)) ?? "default";
      const qualifiedName = [...scope, name].join(".");
      const pushed = pushFunction(ctx, {
        fn: node,
        outer: exportWrap ?? node,
        docNodes: [exportWrap, node],
        qualifiedName,
        name,
        kind: "function",
        exported: exportWrap !== null && scope.length === 0,
        decoratorHost: null,
      });
      if (pushed) {
        visitNode(ctx, asNode(node.body) as AstNode, [...scope, name], null);
      }
      return;
    }
    case "ClassDeclaration": {
      visitClass(ctx, node, scope, exportWrap);
      return;
    }
    case "VariableDeclaration": {
      visitVariables(ctx, node, scope, exportWrap);
      return;
    }
    default:
      for (const child of childNodes(node)) {
        visitNode(ctx, child, scope, null);
      }
  }
}

function visitClass(
  ctx: CollectContext,
  node: AstNode,
  scope: readonly string[],
  exportWrap: AstNode | null,
): void {
  const body = asNode(node.body);
  if (body === null) {
    return;
  }
  const name = identifierName(asNode(node.id)) ?? "default";
  const qualifiedName = [...scope, name].join(".");
  const exported = exportWrap !== null && scope.length === 0;
  const classSymbol: StructuralSymbol = {
    file: ctx.relPath,
    language: "ts",
    qualifiedName,
    name,
    kind: "class",
    exported,
    async: false,
    decorators: decoratorTexts(node, ctx.content),
    params: [],
    signature: normalizeHeader(ctx.content.slice(node.start, body.start)),
    range: toRange(exportWrap ?? node),
    bodyFingerprint: ctx.tokens.fingerprint(node.start, body.start),
    calls: [],
    doc: jsDocFrom([exportWrap, node]),
  };
  ctx.raws.push({ symbol: classSymbol, boundary: node, callRoot: null });

  const classScope = [...scope, name];
  for (const member of asNodes(body.body)) {
    if (member.type === "ClassMethod" || member.type === "ClassPrivateMethod") {
      const memberName = memberKeyName(asNode(member.key), member.computed === true);
      const isPrivate =
        member.type === "ClassPrivateMethod" ||
        member.accessibility === "private" ||
        member.accessibility === "protected";
      const pushed = pushFunction(ctx, {
        fn: member,
        outer: member,
        docNodes: [member],
        qualifiedName: [...classScope, memberName].join("."),
        name: memberName,
        kind: "method",
        exported: exported && !isPrivate,
        decoratorHost: member,
      });
      if (pushed) {
        visitNode(ctx, asNode(member.body) as AstNode, [...classScope, memberName], null);
      }
    } else if (
      member.type === "ClassProperty" ||
      member.type === "ClassPrivateProperty" ||
      member.type === "ClassAccessorProperty"
    ) {
      const value = asNode(member.value);
      if (value === null || !FUNCTION_VALUE_TYPES.has(value.type)) {
        continue;
      }
      const memberName = memberKeyName(asNode(member.key), member.computed === true);
      const isPrivate =
        member.type === "ClassPrivateProperty" ||
        member.accessibility === "private" ||
        member.accessibility === "protected";
      const pushed = pushFunction(ctx, {
        fn: value,
        outer: member,
        docNodes: [member],
        qualifiedName: [...classScope, memberName].join("."),
        name: memberName,
        kind: "arrow_function",
        exported: exported && !isPrivate,
        decoratorHost: member,
      });
      if (pushed) {
        visitNode(ctx, asNode(value.body) as AstNode, [...classScope, memberName], null);
      }
    }
  }
}

function visitVariables(
  ctx: CollectContext,
  declaration: AstNode,
  scope: readonly string[],
  exportWrap: AstNode | null,
): void {
  const declarators = asNodes(declaration.declarations);
  const single = declarators.length === 1;
  for (const declarator of declarators) {
    const name = identifierName(asNode(declarator.id));
    const init = asNode(declarator.init);
    if (name === null) {
      if (init !== null) {
        visitNode(ctx, init, scope, null);
      }
      continue;
    }
    const outer = single ? (exportWrap ?? declaration) : declarator;
    const qualifiedName = [...scope, name].join(".");
    const exported = exportWrap !== null && scope.length === 0;

    if (init !== null && FUNCTION_VALUE_TYPES.has(init.type)) {
      const pushed = pushFunction(ctx, {
        fn: init,
        outer,
        docNodes: [exportWrap, declaration],
        qualifiedName,
        name,
        kind: "arrow_function",
        exported,
        decoratorHost: null,
      });
      if (pushed) {
        visitNode(ctx, asNode(init.body) as AstNode, [...scope, name], null);
      }
      continue;
    }

    if (scope.length === 0) {
      const fingerprintStart = init?.start ?? declarator.start;
      const fingerprintEnd = init?.end ?? declarator.end;
      const header = normalizeHeader(
        ctx.content.slice(declarator.start, init?.start ?? declarator.end),
      ).replace(/\s*=$/, "");
      const symbol: StructuralSymbol = {
        file: ctx.relPath,
        language: "ts",
        qualifiedName,
        name,
        kind: "const",
        exported,
        async: false,
        decorators: [],
        params: [],
        signature: `${String(declaration.kind)} ${header}`,
        range: toRange(outer),
        bodyFingerprint: ctx.tokens.fingerprint(fingerprintStart, fingerprintEnd),
        calls: [],
        doc: jsDocFrom([exportWrap, declaration]),
      };
      ctx.raws.push({ symbol, boundary: declarator, callRoot: init });
    }
    if (init !== null) {
      visitNode(ctx, init, scope, null);
    }
  }
}

function collectCalls(
  root: AstNode,
  boundaries: ReadonlySet<AstNode>,
  content: string,
  out: SyntacticCall[],
): void {
  const walk = (node: AstNode, isRoot: boolean): void => {
    if (!isRoot && boundaries.has(node)) {
      return;
    }
    if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
      const callee = asNode(node.callee);
      if (callee !== null && callee.type !== "Import") {
        out.push({
          callee: calleeText(callee, content),
          line: node.loc.start.line,
          column: node.loc.start.column,
        });
      }
    }
    for (const child of childNodes(node)) {
      walk(child, false);
    }
  };
  walk(root, true);
}

function stringLiteralValue(node: AstNode | null): string | null {
  if (node === null) {
    return null;
  }
  if (node.type === "StringLiteral" && typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "TemplateLiteral" && asNodes(node.expressions).length === 0) {
    const quasi = asNodes(node.quasis)[0];
    const cooked = quasi === undefined ? undefined : (quasi.value as { cooked?: string } | undefined)?.cooked;
    return typeof cooked === "string" ? cooked : null;
  }
  return null;
}

function moduleBindingName(node: AstNode | null): string | null {
  if (node === null) {
    return null;
  }
  if (node.type === "StringLiteral" && typeof node.value === "string") {
    return node.value;
  }
  return identifierName(node);
}

function isRelativeSpecifier(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..";
}

function staticImport(node: AstNode): StructuralImport | null {
  const source = stringLiteralValue(asNode(node.source));
  if (source === null) {
    return null;
  }
  const names: string[] = [];
  let aliased = false;
  let typeOnlyDeclaration = node.importKind === "type" || node.exportKind === "type";
  let specifierCount = 0;
  let typeOnlySpecifiers = 0;

  if (node.type === "ImportDeclaration") {
    for (const specifier of asNodes(node.specifiers)) {
      specifierCount += 1;
      if (specifier.importKind === "type") {
        typeOnlySpecifiers += 1;
      }
      const local = identifierName(asNode(specifier.local)) ?? "?";
      if (specifier.type === "ImportDefaultSpecifier") {
        names.push(`default as ${local}`);
      } else if (specifier.type === "ImportNamespaceSpecifier") {
        names.push(`* as ${local}`);
        aliased = true;
      } else {
        const imported = moduleBindingName(asNode(specifier.imported)) ?? local;
        if (imported === local) {
          names.push(imported);
        } else {
          names.push(`${imported} as ${local}`);
          aliased = true;
        }
      }
    }
  } else if (node.type === "ExportAllDeclaration") {
    names.push("*");
    aliased = true;
  } else {
    for (const specifier of asNodes(node.specifiers)) {
      specifierCount += 1;
      if (specifier.exportKind === "type") {
        typeOnlySpecifiers += 1;
      }
      const exported = moduleBindingName(asNode(specifier.exported)) ?? "?";
      if (specifier.type === "ExportNamespaceSpecifier") {
        names.push(`* as ${exported}`);
        aliased = true;
      } else if (specifier.type === "ExportDefaultSpecifier") {
        names.push(`default as ${exported}`);
      } else {
        const local = moduleBindingName(asNode(specifier.local)) ?? exported;
        if (local === exported) {
          names.push(local);
        } else {
          names.push(`${local} as ${exported}`);
          aliased = true;
        }
      }
    }
  }

  if (!typeOnlyDeclaration && specifierCount > 0 && typeOnlySpecifiers === specifierCount) {
    typeOnlyDeclaration = true;
  }

  return {
    specifier: source,
    names,
    isRelative: isRelativeSpecifier(source),
    isNamespaceOrAlias: aliased,
    isDynamic: false,
    isTypeOnly: typeOnlyDeclaration,
    line: node.loc.start.line,
  };
}

function collectImports(program: AstNode): StructuralImport[] {
  const imports: StructuralImport[] = [];

  for (const statement of asNodes(program.body)) {
    if (
      statement.type === "ImportDeclaration" ||
      statement.type === "ExportAllDeclaration" ||
      (statement.type === "ExportNamedDeclaration" && statement.source !== null && statement.source !== undefined)
    ) {
      const found = staticImport(statement);
      if (found !== null) {
        imports.push(found);
      }
    } else if (statement.type === "TSImportEqualsDeclaration") {
      const reference = asNode(statement.moduleReference);
      const specifier =
        reference !== null && reference.type === "TSExternalModuleReference"
          ? stringLiteralValue(asNode(reference.expression))
          : null;
      const local = identifierName(asNode(statement.id));
      if (specifier !== null && local !== null) {
        imports.push({
          specifier,
          names: [`* as ${local}`],
          isRelative: isRelativeSpecifier(specifier),
          isNamespaceOrAlias: true,
          isDynamic: false,
          isTypeOnly: statement.importKind === "type",
          line: statement.loc.start.line,
        });
      }
    }
  }

  const walk = (node: AstNode): void => {
    let argument: AstNode | null | undefined;
    if (node.type === "ImportExpression") {
      argument = asNode(node.source);
    } else if (node.type === "CallExpression") {
      const callee = asNode(node.callee);
      if (callee !== null && callee.type === "Import") {
        argument = asNodes(node.arguments)[0] ?? null;
      }
    }
    if (argument !== undefined) {
      const literal = stringLiteralValue(argument);
      const specifier = literal ?? "<non-literal>";
      imports.push({
        specifier,
        names: [],
        isRelative: literal !== null && isRelativeSpecifier(literal),
        isNamespaceOrAlias: false,
        isDynamic: true,
        isTypeOnly: false,
        line: node.loc.start.line,
      });
    }
    for (const child of childNodes(node)) {
      walk(child);
    }
  };
  walk(program);

  return imports.sort(
    (a, b) =>
      a.line - b.line ||
      (a.specifier < b.specifier ? -1 : a.specifier > b.specifier ? 1 : 0) ||
      a.names.join(",").localeCompare(b.names.join(",")),
  );
}

function failedAnalysis(
  relPath: string,
  contentHash: string,
  parseErrors: StructuralParseError[],
): StructuralFileAnalysis {
  return {
    path: relPath,
    language: "ts",
    contentHash,
    parseStatus: "parse_error",
    parserUsed: "babel",
    symbols: [],
    imports: [],
    ambiguousSymbols: [],
    parseErrors,
    warnings: [`PARSE_ERROR: ${relPath} could not be parsed; no symbols or imports were extracted.`],
  };
}

export function analyzeJsTsStructure(relPath: string, content: string): StructuralFileAnalysis {
  const contentHash = sha256Hex(content);

  let ast: ParsedAst;
  try {
    ast = parse(content, babelOptions(relPath)) as unknown as ParsedAst;
  } catch (error) {
    const loc = (error as { loc?: Position }).loc;
    const message = error instanceof Error ? stripPositionSuffix(error.message) : "Unknown parse error";
    return failedAnalysis(relPath, contentHash, [
      { line: loc?.line ?? 1, column: loc?.column ?? 0, message },
    ]);
  }

  // errorRecovery:true reports recoverable syntax errors here instead of throwing.
  const recovered = ast.errors ?? [];
  if (recovered.length > 0) {
    return failedAnalysis(
      relPath,
      contentHash,
      recovered.map((entry) => ({
        line: entry.loc?.line ?? 1,
        column: entry.loc?.column ?? 0,
        message: stripPositionSuffix(entry.message),
      })),
    );
  }

  const ctx: CollectContext = {
    relPath,
    content,
    tokens: new TokenIndex(ast.tokens ?? []),
    raws: [],
    exportedLocals: new Set<string>(),
  };
  for (const statement of asNodes(ast.program.body)) {
    visitNode(ctx, statement, [], null);
  }

  const boundaries = new Set<AstNode>(ctx.raws.map((raw) => raw.boundary));
  const symbols: StructuralSymbol[] = ctx.raws.map((raw) => {
    const calls: SyntacticCall[] = [];
    if (raw.callRoot !== null) {
      collectCalls(raw.callRoot, boundaries, content, calls);
    }
    const exported =
      raw.symbol.exported ||
      (!raw.symbol.qualifiedName.includes(".") && ctx.exportedLocals.has(raw.symbol.name));
    return { ...raw.symbol, exported, calls };
  });

  return {
    path: relPath,
    language: "ts",
    contentHash,
    parseStatus: "parsed",
    parserUsed: "babel",
    symbols,
    imports: collectImports(ast.program),
    ambiguousSymbols: duplicateNames(symbols.map((s) => s.qualifiedName)),
    parseErrors: [],
    warnings: [],
  };
}
