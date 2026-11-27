import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { analyzeFileStructure, utf8ByteColumnToUtf16 } from "../src/parsers/structural.js";
import type {
  StructuralFileAnalysis,
  StructuralSymbol,
} from "../src/parsers/structuralTypes.js";

const FIXTURES = path.resolve("test/fixtures/day1-review");

function readFixture(fixture: string, side: "before" | "after", rel: string): string {
  return fs.readFileSync(path.join(FIXTURES, fixture, side, rel), "utf8");
}

function analyzeFixture(
  fixture: string,
  side: "before" | "after",
  rel: string,
): StructuralFileAnalysis {
  return analyzeFileStructure(rel, readFixture(fixture, side, rel));
}

function symbol(analysis: StructuralFileAnalysis, qualifiedName: string): StructuralSymbol {
  const found = analysis.symbols.filter((s) => s.qualifiedName === qualifiedName);
  expect(found, `symbol ${qualifiedName}`).toHaveLength(1);
  return found[0]!;
}

describe("structural parsers: JS/TS (Babel)", () => {
  const session = analyzeFixture("ts-auth", "after", "src/auth/session.ts");

  it("reports a clean parse and lists top-level symbols in source order", () => {
    expect(session.parseStatus).toBe("parsed");
    expect(session.parserUsed).toBe("babel");
    expect(session.language).toBe("ts");
    expect(session.parseErrors).toEqual([]);
    expect(session.ambiguousSymbols).toEqual([]);
    expect(session.symbols.map((s) => s.qualifiedName)).toEqual([
      "refreshSession",
      "buildSessionPayload",
      "revokeSession",
      "formatSessionAudit",
    ]);
    expect(session.contentHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("extracts exact signature, params, JSDoc and 1-based line range for an exported function", () => {
    const refresh = symbol(session, "refreshSession");
    expect(refresh.file).toBe("src/auth/session.ts");
    expect(refresh.language).toBe("ts");
    expect(refresh.name).toBe("refreshSession");
    expect(refresh.kind).toBe("function");
    expect(refresh.exported).toBe(true);
    expect(refresh.async).toBe(false);
    expect(refresh.decorators).toEqual([]);
    expect(refresh.params).toEqual(["userId", "currentToken", "rotationToken"]);
    expect(refresh.signature).toBe(
      "function refreshSession(userId: string, currentToken: string, rotationToken: string): SessionRecord",
    );
    expect(refresh.range).toEqual({ startLine: 13, endLine: 20, startColumn: 0, endColumn: 1 });
    expect(refresh.doc).toBe(
      "Refreshes an active user session token with rotation support.\nUpdated comment for rotation token auditing.",
    );
  });

  it("extracts scoped syntactic calls with exact positions", () => {
    expect(symbol(session, "refreshSession").calls).toEqual([
      { callee: "hashRefreshToken", line: 18, column: 17 },
      { callee: "buildSessionPayload", line: 19, column: 9 },
    ]);
    const before = analyzeFixture("ts-auth", "before", "src/auth/session.ts");
    expect(symbol(before, "refreshSession").calls.map((c) => c.callee)).toEqual([
      "validateToken",
      "hashRefreshToken",
      "buildSessionPayload",
    ]);
    // `throw new Error(...)` is a constructor expression, not a syntactic call.
    expect(symbol(before, "refreshSession").calls.map((c) => c.callee)).not.toContain("Error");
  });

  it("extracts methods, arrow functions, nested functions, async and non-exported symbols without leaking nested calls", () => {
    const source = [
      "export class Store extends Base {",
      "  rotate(token: string): string {",
      "    return helper(token);",
      "  }",
      "  static create = (x: number) => make(x);",
      "}",
      "function outer(a: number) {",
      "  function inner(b: number) {",
      "    return deep(b);",
      "  }",
      "  return inner(a);",
      "}",
      "const arrow = async (p: string) => load(p);",
      "export const LIMIT = 10;",
      "",
    ].join("\n");
    const analysis = analyzeFileStructure("src/mixed.ts", source);
    expect(analysis.parseStatus).toBe("parsed");
    expect(analysis.symbols.map((s) => `${s.kind}:${s.qualifiedName}`)).toEqual([
      "class:Store",
      "method:Store.rotate",
      "arrow_function:Store.create",
      "function:outer",
      "function:outer.inner",
      "arrow_function:arrow",
      "const:LIMIT",
    ]);

    const store = symbol(analysis, "Store");
    expect(store.exported).toBe(true);
    expect(store.signature).toBe("class Store extends Base");
    expect(store.range).toEqual({ startLine: 1, endLine: 6, startColumn: 0, endColumn: 1 });

    const rotate = symbol(analysis, "Store.rotate");
    expect(rotate.params).toEqual(["token"]);
    expect(rotate.range.startLine).toBe(2);
    expect(rotate.range.endLine).toBe(4);
    expect(rotate.calls.map((c) => c.callee)).toEqual(["helper"]);

    expect(symbol(analysis, "Store.create").calls.map((c) => c.callee)).toEqual(["make"]);

    const outer = symbol(analysis, "outer");
    expect(outer.exported).toBe(false);
    expect(outer.range.startLine).toBe(7);
    expect(outer.range.endLine).toBe(12);
    expect(outer.calls.map((c) => c.callee)).toEqual(["inner"]);

    const inner = symbol(analysis, "outer.inner");
    expect(inner.exported).toBe(false);
    expect(inner.params).toEqual(["b"]);
    expect(inner.range.startLine).toBe(8);
    expect(inner.range.endLine).toBe(10);
    expect(inner.calls.map((c) => c.callee)).toEqual(["deep"]);

    const arrow = symbol(analysis, "arrow");
    expect(arrow.async).toBe(true);
    expect(arrow.params).toEqual(["p"]);
    expect(arrow.calls.map((c) => c.callee)).toEqual(["load"]);

    const limit = symbol(analysis, "LIMIT");
    expect(limit.exported).toBe(true);
    expect(limit.calls).toEqual([]);
  });

  it("gives comment-only and whitespace-only edits an identical bodyFingerprint", () => {
    const beforeFormat = analyzeFixture("ts-auth", "before", "src/auth/session.ts");
    expect(symbol(session, "formatSessionAudit").bodyFingerprint).toBe(
      symbol(beforeFormat, "formatSessionAudit").bodyFingerprint,
    );

    const beforeValidator = analyzeFixture("ts-auth", "before", "src/auth/validator.ts");
    const afterValidator = analyzeFixture("ts-auth", "after", "src/auth/validator.ts");
    expect(symbol(afterValidator, "validateToken").bodyFingerprint).toBe(
      symbol(beforeValidator, "validateToken").bodyFingerprint,
    );

    const reformatted = analyzeFileStructure(
      "src/ws.ts",
      "export function f(a: number) {\n\n\n      return   a+1;   // trailing\n}\n",
    );
    const compact = analyzeFileStructure("src/ws.ts", "export function f(a: number) { return a + 1; }\n");
    expect(symbol(reformatted, "f").bodyFingerprint).toBe(symbol(compact, "f").bodyFingerprint);
  });

  it("gives logic edits a different bodyFingerprint", () => {
    const before = analyzeFixture("ts-auth", "before", "src/auth/session.ts");
    expect(symbol(session, "buildSessionPayload").bodyFingerprint).not.toBe(
      symbol(before, "buildSessionPayload").bodyFingerprint,
    );
    expect(symbol(session, "refreshSession").bodyFingerprint).not.toBe(
      symbol(before, "refreshSession").bodyFingerprint,
    );
    expect(symbol(session, "buildSessionPayload").bodyFingerprint).toMatch(/^[a-f0-9]{64}$/);
  });

  it("records duplicate qualified names in ambiguousSymbols", () => {
    const analysis = analyzeFileStructure(
      "src/box.ts",
      "export class Box {\n  get size() { return 1; }\n  set size(v: number) { }\n}\n",
    );
    expect(analysis.parseStatus).toBe("parsed");
    expect(analysis.symbols.filter((s) => s.qualifiedName === "Box.size")).toHaveLength(2);
    expect(analysis.ambiguousSymbols).toEqual(["Box.size"]);
  });

  it("extracts relative, namespace, type-only and dynamic imports", () => {
    const login = analyzeFixture("ts-auth", "after", "src/routes/login.ts");
    expect(login.imports).toEqual([
      {
        specifier: "../auth/session.js",
        names: ["refreshSession"],
        isRelative: true,
        isNamespaceOrAlias: false,
        isDynamic: false,
        isTypeOnly: false,
        line: 1,
      },
      {
        specifier: "../auth/session.js",
        names: ["* as sessionNs"],
        isRelative: true,
        isNamespaceOrAlias: true,
        isDynamic: false,
        isTypeOnly: false,
        line: 2,
      },
    ]);
    expect(login.symbols.map((s) => `${s.kind}:${s.qualifiedName}`)).toEqual([
      "function:handleTokenRefreshRoute",
      "const:aliasedSessionBuilder",
    ]);
    expect(symbol(login, "handleTokenRefreshRoute").calls.map((c) => c.callee)).toEqual([
      "refreshSession",
    ]);

    const mixed = analyzeFileStructure(
      "src/imports.ts",
      [
        'import type { Foo } from "./types.js";',
        'import def, { a as b, c } from "./mod.js";',
        'import external from "react";',
        'export * from "./barrel.js";',
        "export async function lazy() {",
        '  return import("./lazy.js");',
        "}",
        "",
      ].join("\n"),
    );
    expect(mixed.parseStatus).toBe("parsed");
    expect(mixed.imports).toEqual([
      {
        specifier: "./types.js",
        names: ["Foo"],
        isRelative: true,
        isNamespaceOrAlias: false,
        isDynamic: false,
        isTypeOnly: true,
        line: 1,
      },
      {
        specifier: "./mod.js",
        names: ["default as def", "a as b", "c"],
        isRelative: true,
        isNamespaceOrAlias: true,
        isDynamic: false,
        isTypeOnly: false,
        line: 2,
      },
      {
        specifier: "react",
        names: ["default as external"],
        isRelative: false,
        isNamespaceOrAlias: false,
        isDynamic: false,
        isTypeOnly: false,
        line: 3,
      },
      {
        specifier: "./barrel.js",
        names: ["*"],
        isRelative: true,
        isNamespaceOrAlias: true,
        isDynamic: false,
        isTypeOnly: false,
        line: 4,
      },
      {
        specifier: "./lazy.js",
        names: [],
        isRelative: true,
        isNamespaceOrAlias: false,
        isDynamic: true,
        isTypeOnly: false,
        line: 6,
      },
    ]);
  });

  it("flags unrecoverable and recovered Babel syntax errors as parse_error with no symbols", () => {
    const broken = analyzeFixture("ts-auth", "after", "src/broken/syntaxError.ts");
    expect(broken.parseStatus).toBe("parse_error");
    expect(broken.parserUsed).toBe("babel");
    expect(broken.symbols).toEqual([]);
    expect(broken.imports).toEqual([]);
    expect(broken.parseErrors.length).toBeGreaterThan(0);
    expect(broken.parseErrors[0]!.line).toBe(1);
    expect(broken.parseErrors[0]!.message.length).toBeGreaterThan(0);

    // errorRecovery:true reports this one in ast.errors instead of throwing.
    const recovered = analyzeFileStructure("src/dup.ts", "let a = 1;\nlet a = 2;\n");
    expect(recovered.parseStatus).toBe("parse_error");
    expect(recovered.parseErrors.length).toBeGreaterThan(0);
    expect(recovered.symbols).toEqual([]);
  });

  it("reports UTF-16 columns for lines containing multibyte characters", () => {
    const line = 'export function f() { const s = "こんにちは🚀"; return g(s); }';
    const analysis = analyzeFileStructure("src/uni.ts", `${line}\n`);
    expect(analysis.parseStatus).toBe("parsed");
    const f = symbol(analysis, "f");
    expect(f.calls).toEqual([{ callee: "g", line: 1, column: line.indexOf("g(s)") }]);
    expect(f.range.endColumn).toBe(line.length);
  });

  it("marks unsupported languages without claiming a parser", () => {
    for (const rel of ["README.md", "src/lib.rs", "config.json"]) {
      const analysis = analyzeFileStructure(rel, "anything\n");
      expect(analysis.parseStatus).toBe("unsupported");
      expect(analysis.parserUsed).toBe("none");
      expect(analysis.language).toBe("other");
      expect(analysis.symbols).toEqual([]);
      expect(analysis.imports).toEqual([]);
    }
  });
});

describe("structural parsers: Python (Tree-sitter)", () => {
  const session = analyzeFixture("py-auth", "after", "auth/session.py");

  it("parses with Tree-sitter and lists symbols in source order including nested and methods", () => {
    expect(session.parseStatus).toBe("parsed");
    expect(session.parserUsed).toBe("tree-sitter-python");
    expect(session.language).toBe("py");
    expect(session.parseErrors).toEqual([]);
    expect(session.symbols.map((s) => `${s.kind}:${s.qualifiedName}`)).toEqual([
      "function:require_auth",
      "function:refresh_session",
      "function:refresh_session._combine_tokens",
      "function:build_session_payload",
      "function:revoke_session",
      "class:SessionStore",
      "method:SessionStore.rotate",
      "function:format_session_audit",
    ]);
  });

  it("extracts the decorated multiline async def with decorator-inclusive range", () => {
    const refresh = symbol(session, "refresh_session");
    expect(refresh.file).toBe("auth/session.py");
    expect(refresh.language).toBe("py");
    expect(refresh.async).toBe(true);
    expect(refresh.decorators).toEqual(["require_auth"]);
    expect(refresh.params).toEqual(["user_id", "current_token", "rotation_token"]);
    expect(refresh.signature).toBe(
      "async def refresh_session(user_id: str, current_token: str, rotation_token: str) -> Dict[str, Any]",
    );
    expect(refresh.range).toEqual({ startLine: 9, endLine: 21, startColumn: 0, endColumn: 49 });
    expect(refresh.doc).toBe("Refresh an active user session token with rotation support.");
    expect(refresh.exported).toBe(true);
  });

  it("extracts nested functions, class methods (filtering self) and scoped calls", () => {
    const nested = symbol(session, "refresh_session._combine_tokens");
    expect(nested.name).toBe("_combine_tokens");
    expect(nested.exported).toBe(false);
    expect(nested.params).toEqual(["primary", "secondary"]);
    expect(nested.range.startLine).toBe(16);
    expect(nested.range.endLine).toBe(17);
    expect(nested.calls).toEqual([]);

    expect(symbol(session, "refresh_session").calls).toEqual([
      { callee: "_combine_tokens", line: 19, column: 15 },
      { callee: "hash_refresh_token", line: 20, column: 13 },
      { callee: "build_session_payload", line: 21, column: 11 },
    ]);

    const rotate = symbol(session, "SessionStore.rotate");
    expect(rotate.kind).toBe("method");
    expect(rotate.params).toEqual(["user_id", "token", "rotation_token"]);
    expect(rotate.signature).toBe(
      "def rotate(self, user_id: str, token: str, rotation_token: str) -> str",
    );
    expect(rotate.range).toEqual({ startLine: 38, endLine: 39, startColumn: 4, endColumn: 52 });
    expect(symbol(session, "SessionStore").range.startLine).toBe(37);
    expect(symbol(session, "SessionStore").range.endLine).toBe(39);

    expect(symbol(session, "revoke_session").calls).toEqual([
      { callee: "bool", line: 34, column: 11 },
    ]);
  });

  it("does not record the exception constructor in a raise statement as a syntactic call", () => {
    const before = analyzeFixture("py-auth", "before", "auth/session.py");
    expect(symbol(before, "refresh_session").calls.map((c) => c.callee)).toEqual([
      "validate_token",
      "hash_refresh_token",
      "build_session_payload",
    ]);
  });

  it("gives comment-only edits identical fingerprints and logic edits different ones", () => {
    const beforeSession = analyzeFixture("py-auth", "before", "auth/session.py");
    expect(symbol(session, "format_session_audit").bodyFingerprint).toBe(
      symbol(beforeSession, "format_session_audit").bodyFingerprint,
    );
    const beforeValidator = analyzeFixture("py-auth", "before", "auth/validator.py");
    const afterValidator = analyzeFixture("py-auth", "after", "auth/validator.py");
    expect(symbol(afterValidator, "validate_token").bodyFingerprint).toBe(
      symbol(beforeValidator, "validate_token").bodyFingerprint,
    );
    expect(symbol(session, "build_session_payload").bodyFingerprint).not.toBe(
      symbol(beforeSession, "build_session_payload").bodyFingerprint,
    );
    expect(symbol(session, "refresh_session").bodyFingerprint).not.toBe(
      symbol(beforeSession, "refresh_session").bodyFingerprint,
    );
  });

  it("ignores comments placed between and after statements inside the body", () => {
    const commented = analyzeFileStructure(
      "a.py",
      "def f(x):\n    y = x  # trailing\n    # between statements\n    if y:\n        # nested comment\n        return y\n    return 0\n",
    );
    const plain = analyzeFileStructure("a.py", "def f(x):\n    y = x\n    if y:\n        return y\n    return 0\n");
    expect(symbol(commented, "f").bodyFingerprint).toBe(symbol(plain, "f").bodyFingerprint);
  });

  it("distinguishes statements moved in or out of a block even though the leaf tokens are identical", () => {
    const inside = analyzeFileStructure("a.py", "def f(x):\n    if x:\n        a()\n        b()\n");
    const outside = analyzeFileStructure("a.py", "def f(x):\n    if x:\n        a()\n    b()\n");
    expect(symbol(inside, "f").bodyFingerprint).not.toBe(symbol(outside, "f").bodyFingerprint);
  });

  it("extracts relative, aliased and absolute imports", () => {
    expect(session.imports).toEqual([
      {
        specifier: "typing",
        names: ["Dict", "Any"],
        isRelative: false,
        isNamespaceOrAlias: false,
        isDynamic: false,
        isTypeOnly: false,
        line: 1,
      },
      {
        specifier: ".validator",
        names: ["hash_refresh_token"],
        isRelative: true,
        isNamespaceOrAlias: false,
        isDynamic: false,
        isTypeOnly: false,
        line: 2,
      },
    ]);

    const login = analyzeFixture("py-auth", "after", "routes/login.py");
    expect(login.imports).toEqual([
      {
        specifier: "..auth.session",
        names: ["refresh_session"],
        isRelative: true,
        isNamespaceOrAlias: false,
        isDynamic: false,
        isTypeOnly: false,
        line: 1,
      },
      {
        specifier: "..auth",
        names: ["session as session_mod"],
        isRelative: true,
        isNamespaceOrAlias: true,
        isDynamic: false,
        isTypeOnly: false,
        line: 2,
      },
    ]);
    expect(login.symbols.map((s) => `${s.kind}:${s.qualifiedName}`)).toEqual([
      "function:handle_token_refresh_route",
      "const:aliased_builder",
    ]);
    expect(symbol(login, "handle_token_refresh_route").async).toBe(true);
    expect(symbol(login, "handle_token_refresh_route").calls.map((c) => c.callee)).toEqual([
      "refresh_session",
    ]);

    const plain = analyzeFileStructure(
      "m.py",
      "import os.path\nimport numpy as np\nfrom pkg import *\nfrom . import sibling\n",
    );
    expect(plain.imports.map((i) => [i.specifier, i.names, i.isNamespaceOrAlias, i.isRelative])).toEqual([
      ["os.path", ["* as os.path"], true, false],
      ["numpy", ["* as np"], true, false],
      ["pkg", ["*"], true, false],
      [".", ["sibling"], false, true],
    ]);
  });

  it("flags Python syntax errors as parse_error with no symbols", () => {
    const broken = analyzeFixture("py-auth", "after", "broken/syntax_error.py");
    expect(broken.parseStatus).toBe("parse_error");
    expect(broken.parserUsed).toBe("tree-sitter-python");
    expect(broken.symbols).toEqual([]);
    expect(broken.imports).toEqual([]);
    expect(broken.parseErrors.length).toBeGreaterThan(0);
    expect(broken.parseErrors[0]!.line).toBeGreaterThanOrEqual(1);
    expect(broken.parseErrors[0]!.message.length).toBeGreaterThan(0);
  });

  it("maps columns to exact UTF-16 code-unit positions on multibyte lines", () => {
    const lines = [
      "# café 🚀",
      "def greet(name):",
      '    msg = "こんにちは"; helper_call(msg)',
      '    return "🚀🚀" + shout(name)',
      "",
    ];
    const analysis = analyzeFileStructure("uni.py", lines.join("\n"));
    expect(analysis.parseStatus).toBe("parsed");
    const greet = symbol(analysis, "greet");
    expect(greet.calls).toEqual([
      { callee: "helper_call", line: 3, column: lines[2]!.indexOf("helper_call") },
      { callee: "shout", line: 4, column: lines[3]!.indexOf("shout") },
    ]);
    expect(greet.range).toEqual({
      startLine: 2,
      endLine: 4,
      startColumn: 0,
      endColumn: lines[3]!.length,
    });
  });

  it("converts UTF-8 byte columns to UTF-16 code-unit columns", () => {
    const line = 'msg = "こんにちは🚀"; foo()';
    const index = line.indexOf("foo()");
    const byteColumn = Buffer.byteLength(line.slice(0, index), "utf8");
    expect(byteColumn).toBe(index + 10 + 2);
    expect(utf8ByteColumnToUtf16(line, byteColumn)).toBe(index);
    expect(utf8ByteColumnToUtf16("ascii only", 5)).toBe(5);
    expect(utf8ByteColumnToUtf16("", 0)).toBe(0);
  });

  it("records duplicate qualified names such as property setters as ambiguous", () => {
    const analysis = analyzeFileStructure(
      "box.py",
      [
        "class Box:",
        "    @property",
        "    def size(self):",
        "        return 1",
        "",
        "    @size.setter",
        "    def size(self, value):",
        "        pass",
        "",
      ].join("\n"),
    );
    expect(analysis.parseStatus).toBe("parsed");
    expect(analysis.ambiguousSymbols).toEqual(["Box.size"]);
  });

  it("degrades to a clearly labeled regex inventory that makes no body claims", () => {
    const source = readFixture("py-auth", "after", "auth/session.py");
    const analysis = analyzeFileStructure("auth/session.py", source, { pythonParser: "regex" });
    expect(analysis.parseStatus).toBe("fallback");
    expect(analysis.parserUsed).toBe("python-regex-fallback");
    expect(analysis.symbols.map((s) => s.qualifiedName)).toEqual([
      "require_auth",
      "refresh_session",
      "build_session_payload",
      "revoke_session",
      "SessionStore",
      "format_session_audit",
    ]);
    expect(analysis.symbols.every((s) => s.calls.length === 0)).toBe(true);
    expect(analysis.warnings.some((w) => w.includes("python-regex-fallback"))).toBe(true);
  });
});
