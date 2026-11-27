import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { reviewWorkspaceChanges } from "../src/engine/changeReview.js";
import { createBaseline } from "../src/engine/baseline.js";
import { ExitCode } from "../src/engine/errors.js";
import type { ChangeFindingRecord } from "../src/types/context.js";
import {
  applyAfter,
  createFixtureWorkspace,
  hashTree,
  lineRangeText,
  makeTempDir,
  readFixtureFile,
  sha256,
  writeProjectFiles,
  type FixtureName,
} from "./helpers/reviewFixtures.js";

function tuples(findings: ChangeFindingRecord[]): string[] {
  return findings.map((f) => `${f.path}|${f.symbol ?? "-"}|${f.kind}`);
}

function find(
  findings: ChangeFindingRecord[],
  kind: string,
  file: string,
  symbol?: string,
): ChangeFindingRecord {
  const matches = findings.filter(
    (f) => f.kind === kind && f.path === file && (symbol === undefined || f.symbol === symbol),
  );
  expect(matches, `${kind} ${file} ${symbol ?? ""}`).toHaveLength(1);
  return matches[0]!;
}

describe("change review (Day 2/3): structural findings against hand-authored fixtures", () => {
  const dirs: string[] = [];

  async function workspace(fixture: FixtureName): Promise<string> {
    const { dir } = await createFixtureWorkspace(fixture);
    dirs.push(dir);
    await applyAfter(dir, fixture);
    return dir;
  }

  async function scratch(files: Record<string, string>): Promise<string> {
    const dir = await makeTempDir("memolog-review-");
    dirs.push(dir);
    await writeProjectFiles(dir, files);
    return dir;
  }

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  describe("TypeScript fixture (ts-auth)", () => {
    it("reports exactly the expected set of findings in deterministic order", async () => {
      const dir = await workspace("ts-auth");
      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      expect(tuples(result.findings)).toEqual([
        "src/auth/session.spec.ts|verifyRefreshSessionFlow|calls_changed",
        "src/auth/session.ts|refreshSession|signature_changed",
        "src/auth/session.ts|buildSessionPayload|body_changed",
        "src/auth/session.ts|revokeSession|symbol_added",
        "src/auth/session.ts|formatSessionAudit|no_behavioral_claim",
        "src/auth/validator.ts|validateToken|no_behavioral_claim",
        "src/broken/syntaxError.ts|-|file_added",
        "src/legacy/deprecated.ts|-|file_removed",
        "src/legacy/deprecated.ts|legacyTokenCheck|symbol_removed",
        "src/routes/login.ts|handleTokenRefreshRoute|signature_changed",
        "src/routes/login.ts|aliasedSessionBuilder|symbol_added",
      ]);
      expect(result.warnings).toEqual([]);
    });

    it("explains the refreshSession signature change with grounded, bounded evidence", async () => {
      const dir = await workspace("ts-auth");
      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      const finding = find(result.findings, "signature_changed", "src/auth/session.ts", "refreshSession");

      expect(finding.summary).toBe(
        "Signature changed (added parameter(s): rotationToken; removed syntactic call(s): validateToken).",
      );
      expect(finding.addedParameters).toEqual(["rotationToken"]);
      expect(finding.removedParameters).toEqual([]);
      expect(finding.removedSyntacticCalls).toEqual(["validateToken"]);
      expect(finding.addedSyntacticCalls).toEqual([]);
      expect(finding.directImporters).toEqual(["src/auth/session.spec.ts", "src/routes/login.ts"]);
      expect(finding.unknowns).toEqual([
        "Static analysis cannot prove that callers of refreshSession are compatible with the new signature or what the runtime behavior is.",
        "Syntactic call validateToken was removed from refreshSession; static analysis cannot prove whether the behavior it provided still occurs elsewhere or what the runtime behavior is.",
      ]);

      // The hand-authored expected-facts.json has off-by-one line numbers for this fixture;
      // evidence must match the real source lines (before: 12-19, after: 13-20).
      const beforeSource = await readFixtureFile("ts-auth", "before", "src/auth/session.ts");
      const afterSource = await readFixtureFile("ts-auth", "after", "src/auth/session.ts");
      const beforeText = lineRangeText(beforeSource, 12, 19);
      const afterText = lineRangeText(afterSource, 13, 20);
      expect(finding.baselineEvidence).toEqual({
        snapshot: "baseline",
        path: "src/auth/session.ts",
        range: { startLine: 12, endLine: 19, startColumn: 0, endColumn: 1 },
        contentSha256: sha256(beforeText),
        excerpt: beforeText,
        untrustedSource: true,
      });
      expect(finding.currentEvidence).toEqual({
        snapshot: "current",
        path: "src/auth/session.ts",
        range: { startLine: 13, endLine: 20, startColumn: 0, endColumn: 1 },
        contentSha256: sha256(afterText),
        excerpt: afterText,
        untrustedSource: true,
      });
      expect(beforeText.startsWith("export function refreshSession(userId: string, currentToken: string)")).toBe(true);
    });

    it("reports body-only changes with no inferred meaning", async () => {
      const dir = await workspace("ts-auth");
      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      const finding = find(result.findings, "body_changed", "src/auth/session.ts", "buildSessionPayload");
      expect(finding.summary).toBe("Implementation changed; semantic effect unknown.");
      expect(finding.unknowns).toEqual([
        "Static analysis cannot determine the semantic effect of this implementation change.",
      ]);
      expect(finding.baselineEvidence?.range).toEqual({ startLine: 21, endLine: 27, startColumn: 0, endColumn: 1 });
      expect(finding.currentEvidence?.range).toEqual({ startLine: 22, endLine: 29, startColumn: 0, endColumn: 1 });
      // login.ts reaches buildSessionPayload through `import * as sessionNs`; spec.ts imports other names.
      expect(finding.directImporters).toEqual(["src/routes/login.ts"]);
      expect(finding.addedParameters).toBeUndefined();
      expect(finding.removedSyntacticCalls).toBeUndefined();
    });

    it("reports an added symbol with current evidence only", async () => {
      const dir = await workspace("ts-auth");
      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      const finding = find(result.findings, "symbol_added", "src/auth/session.ts", "revokeSession");
      expect(finding.summary).toBe("Symbol added: revokeSession (function).");
      expect(finding.baselineEvidence).toBeUndefined();
      expect(finding.currentEvidence?.snapshot).toBe("current");
      expect(finding.currentEvidence?.range).toEqual({ startLine: 31, endLine: 33, startColumn: 0, endColumn: 1 });
      expect(finding.currentEvidence?.untrustedSource).toBe(true);
    });

    it("makes no behavioral claim for comment-only and whitespace-only edits", async () => {
      const dir = await workspace("ts-auth");
      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      for (const [file, symbol] of [
        ["src/auth/session.ts", "formatSessionAudit"],
        ["src/auth/validator.ts", "validateToken"],
      ] as const) {
        const forSymbol = result.findings.filter((f) => f.path === file && f.symbol === symbol);
        expect(forSymbol.map((f) => f.kind)).toEqual(["no_behavioral_claim"]);
        expect(forSymbol[0]!.summary).toBe("Comment/whitespace-only edit; no behavioral change claimed.");
        expect(forSymbol[0]!.unknowns).toEqual([]);
      }
    });

    it("preserves baseline evidence for removed files and symbols", async () => {
      const dir = await workspace("ts-auth");
      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      const source = await readFixtureFile("ts-auth", "before", "src/legacy/deprecated.ts");

      const fileFinding = find(result.findings, "file_removed", "src/legacy/deprecated.ts");
      expect(fileFinding.summary).toBe("File removed (1 symbol(s)).");
      expect(fileFinding.currentEvidence).toBeUndefined();
      expect(fileFinding.baselineEvidence).toEqual({
        snapshot: "baseline",
        path: "src/legacy/deprecated.ts",
        range: { startLine: 1, endLine: 3 },
        contentSha256: sha256(lineRangeText(source, 1, 3)),
        excerpt: lineRangeText(source, 1, 3),
        untrustedSource: true,
      });

      const symbolFinding = find(result.findings, "symbol_removed", "src/legacy/deprecated.ts", "legacyTokenCheck");
      expect(symbolFinding.summary).toBe("Symbol removed: legacyTokenCheck (function).");
      expect(symbolFinding.baselineEvidence?.range).toEqual({ startLine: 1, endLine: 3, startColumn: 0, endColumn: 1 });
      expect(symbolFinding.baselineEvidence?.excerpt).toBe(lineRangeText(source, 1, 3));
      expect(symbolFinding.currentEvidence).toBeUndefined();
    });

    it("surfaces the syntax-error file in unparsedFiles and does not invent its symbols", async () => {
      const dir = await workspace("ts-auth");
      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      expect(result.unparsedFiles).toHaveLength(1);
      expect(result.unparsedFiles[0]!.path).toBe("src/broken/syntaxError.ts");
      expect(result.unparsedFiles[0]!.reason).toMatch(/^parse_error: .+ \(line 1\)$/);

      const forBroken = result.findings.filter((f) => f.path === "src/broken/syntaxError.ts");
      expect(forBroken.map((f) => f.kind)).toEqual(["file_added"]);
      expect(forBroken[0]!.summary).toBe("File added (symbols unknown).");
      expect(forBroken[0]!.unknowns).toHaveLength(1);
      expect(forBroken[0]!.unknowns[0]).toMatch(
        /^The new file could not be fully analyzed \(parse_error: .+ \(line 1\)\); its symbols are unknown\.$/,
      );
    });
  });

  describe("Python fixture (py-auth)", () => {
    it("reports exactly the expected set of findings in deterministic order", async () => {
      const dir = await workspace("py-auth");
      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      expect(tuples(result.findings)).toEqual([
        "auth/session.py|refresh_session|signature_changed",
        "auth/session.py|refresh_session._combine_tokens|symbol_added",
        "auth/session.py|build_session_payload|body_changed",
        "auth/session.py|revoke_session|symbol_added",
        "auth/session.py|SessionStore.rotate|signature_changed",
        "auth/session.py|format_session_audit|no_behavioral_claim",
        "auth/validator.py|validate_token|no_behavioral_claim",
        "broken/syntax_error.py|-|file_added",
        "legacy/old_helper.py|-|file_removed",
        "legacy/old_helper.py|legacy_token_check|symbol_removed",
        "routes/login.py|handle_token_refresh_route|signature_changed",
        "routes/login.py|aliased_builder|symbol_added",
        "tests/test_session.py|test_refresh_session_flow|calls_changed",
      ]);
      expect(result.warnings).toEqual([]);
    });

    it("explains the refresh_session signature change including decorator-inclusive ranges", async () => {
      const dir = await workspace("py-auth");
      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      const finding = find(result.findings, "signature_changed", "auth/session.py", "refresh_session");

      expect(finding.summary).toBe(
        "Signature changed (added parameter(s): rotation_token; removed syntactic call(s): validate_token; added syntactic call(s): _combine_tokens).",
      );
      expect(finding.addedParameters).toEqual(["rotation_token"]);
      expect(finding.removedParameters).toEqual([]);
      expect(finding.removedSyntacticCalls).toEqual(["validate_token"]);
      expect(finding.addedSyntacticCalls).toEqual(["_combine_tokens"]);
      expect(finding.directImporters).toEqual(["routes/login.py", "tests/test_session.py"]);
      expect(finding.unknowns).toEqual([
        "Static analysis cannot prove that callers of refresh_session are compatible with the new signature or what the runtime behavior is.",
        "Syntactic call validate_token was removed from refresh_session; static analysis cannot prove whether the behavior it provided still occurs elsewhere or what the runtime behavior is.",
        "Syntactic call _combine_tokens was added to refresh_session; static analysis cannot prove its runtime effect.",
      ]);

      const beforeSource = await readFixtureFile("py-auth", "before", "auth/session.py");
      const afterSource = await readFixtureFile("py-auth", "after", "auth/session.py");
      expect(finding.baselineEvidence).toEqual({
        snapshot: "baseline",
        path: "auth/session.py",
        range: { startLine: 9, endLine: 15, startColumn: 0, endColumn: 49 },
        contentSha256: sha256(lineRangeText(beforeSource, 9, 15)),
        excerpt: lineRangeText(beforeSource, 9, 15),
        untrustedSource: true,
      });
      expect(finding.currentEvidence).toEqual({
        snapshot: "current",
        path: "auth/session.py",
        range: { startLine: 9, endLine: 21, startColumn: 0, endColumn: 49 },
        contentSha256: sha256(lineRangeText(afterSource, 9, 21)),
        excerpt: lineRangeText(afterSource, 9, 21),
        untrustedSource: true,
      });
      expect(lineRangeText(afterSource, 9, 9)).toBe("@require_auth");
    });

    it("reports the SessionStore.rotate parameter addition with self filtered out", async () => {
      const dir = await workspace("py-auth");
      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      const finding = find(result.findings, "signature_changed", "auth/session.py", "SessionStore.rotate");
      expect(finding.addedParameters).toEqual(["rotation_token"]);
      expect(finding.removedParameters).toEqual([]);
      expect(finding.addedSyntacticCalls).toEqual([]);
      expect(finding.removedSyntacticCalls).toEqual([]);
      expect(finding.baselineEvidence?.range).toEqual({ startLine: 27, endLine: 28, startColumn: 4, endColumn: 35 });
      expect(finding.currentEvidence?.range).toEqual({ startLine: 38, endLine: 39, startColumn: 4, endColumn: 52 });
    });

    it("reports body-only, added, removed and comment-only changes without overreach", async () => {
      const dir = await workspace("py-auth");
      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });

      const body = find(result.findings, "body_changed", "auth/session.py", "build_session_payload");
      expect(body.summary).toBe("Implementation changed; semantic effect unknown.");
      expect(body.currentEvidence?.range).toEqual({ startLine: 24, endLine: 30, startColumn: 0, endColumn: 5 });
      // routes/login.py binds the module itself (`from ..auth import session as session_mod`);
      // tests/test_session.py imports only other names.
      expect(body.directImporters).toEqual(["routes/login.py"]);

      const added = find(result.findings, "symbol_added", "auth/session.py", "revoke_session");
      expect(added.currentEvidence?.range).toEqual({ startLine: 33, endLine: 34, startColumn: 0, endColumn: 35 });
      expect(added.baselineEvidence).toBeUndefined();

      for (const [file, symbol] of [
        ["auth/session.py", "format_session_audit"],
        ["auth/validator.py", "validate_token"],
      ] as const) {
        const forSymbol = result.findings.filter((f) => f.path === file && f.symbol === symbol);
        expect(forSymbol.map((f) => f.kind)).toEqual(["no_behavioral_claim"]);
      }

      const source = await readFixtureFile("py-auth", "before", "legacy/old_helper.py");
      const removed = find(result.findings, "symbol_removed", "legacy/old_helper.py", "legacy_token_check");
      expect(removed.baselineEvidence?.excerpt).toBe(lineRangeText(source, 1, 2));
      expect(removed.currentEvidence).toBeUndefined();
      find(result.findings, "file_removed", "legacy/old_helper.py");
    });

    it("surfaces the syntax-error file in unparsedFiles", async () => {
      const dir = await workspace("py-auth");
      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      expect(result.unparsedFiles).toHaveLength(1);
      expect(result.unparsedFiles[0]!.path).toBe("broken/syntax_error.py");
      expect(result.unparsedFiles[0]!.reason).toMatch(/^parse_error: .+ \(line \d+\)$/);
      expect(result.findings.filter((f) => f.path === "broken/syntax_error.py").map((f) => f.kind)).toEqual([
        "file_added",
      ]);
    });

    it("never makes symbol claims when only the labeled regex fallback is available", async () => {
      const dir = await workspace("py-auth");
      const result = await reviewWorkspaceChanges({
        targetDir: dir,
        baselineName: "base",
        analyze: { pythonParser: "regex" },
      });
      expect(tuples(result.findings)).toEqual([
        "broken/syntax_error.py|-|file_added",
        "legacy/old_helper.py|-|file_removed",
      ]);
      expect(result.unparsedFiles.map((f) => f.path)).toEqual([
        "auth/session.py",
        "auth/validator.py",
        "broken/syntax_error.py",
        "legacy/old_helper.py",
        "routes/login.py",
        "tests/test_session.py",
      ]);
      for (const entry of result.unparsedFiles) {
        expect(entry.reason).toMatch(/^(baseline snapshot: )?python-regex-fallback: /);
      }
    });
  });

  describe("honesty edge cases", () => {
    it("reports a rename as one removal plus one addition and never pairs them", async () => {
      const dir = await scratch({ "src/m.ts": "export function alpha(a: number) {\n  return a + 1;\n}\n" });
      await createBaseline({ targetDir: dir, name: "base" });
      await writeProjectFiles(dir, { "src/m.ts": "export function beta(a: number) {\n  return a + 1;\n}\n" });

      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      expect(tuples(result.findings)).toEqual(["src/m.ts|alpha|symbol_removed", "src/m.ts|beta|symbol_added"]);
      expect(result.findings.every((f) => f.addedParameters === undefined && f.removedParameters === undefined)).toBe(true);
    });

    it("does not pair duplicate symbol names and records an ambiguity unknown and warning", async () => {
      const dir = await scratch({
        "src/box.ts": "export class Box {\n  get size() { return 1; }\n  set size(v: number) { }\n}\n",
      });
      await createBaseline({ targetDir: dir, name: "base" });
      await writeProjectFiles(dir, {
        "src/box.ts": "export class Box {\n  get size() { return 2; }\n  set size(v: number) { }\n}\n",
      });

      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      expect(tuples(result.findings)).toEqual(["src/box.ts|Box.size|no_behavioral_claim"]);
      const finding = result.findings[0]!;
      expect(finding.summary).toBe("Ambiguous symbol name appears more than once; changes were not paired.");
      expect(finding.unknowns).toEqual([
        "Symbol name Box.size occurs 2 time(s) in the baseline and 2 time(s) now; memo-log does not pair duplicate names, so changes to it are unknown.",
      ]);
      expect(result.warnings).toEqual([
        "AMBIGUOUS_SYMBOL: src/box.ts has more than one symbol named Box.size; it was not paired.",
      ]);
    });

    it("makes no symbol claims when the current file stops parsing", async () => {
      const dir = await scratch({ "src/ok.ts": "export function ok() {\n  return 1;\n}\n" });
      await createBaseline({ targetDir: dir, name: "base" });
      await writeProjectFiles(dir, { "src/ok.ts": "export function ok({\n" });

      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      expect(result.findings).toEqual([]);
      expect(result.unparsedFiles).toHaveLength(1);
      expect(result.unparsedFiles[0]!.path).toBe("src/ok.ts");
      expect(result.unparsedFiles[0]!.reason).toMatch(/^parse_error: /);
    });

    it("labels a baseline-side parse failure instead of claiming everything is new", async () => {
      const dir = await scratch({ "src/ok.ts": "export function ok({\n" });
      await createBaseline({ targetDir: dir, name: "base" });
      await writeProjectFiles(dir, { "src/ok.ts": "export function ok() {\n  return 1;\n}\n" });

      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      expect(result.findings).toEqual([]);
      expect(result.unparsedFiles).toHaveLength(1);
      expect(result.unparsedFiles[0]!.path).toBe("src/ok.ts");
      expect(result.unparsedFiles[0]!.reason).toMatch(/^baseline snapshot: parse_error: /);
    });

    it("emits nothing for an unchanged workspace", async () => {
      const { dir } = await createFixtureWorkspace("ts-auth");
      dirs.push(dir);
      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      expect(result).toEqual({ findings: [], unparsedFiles: [], warnings: [] });
    });

    it("emits nothing for a pure line shift of unchanged symbols", async () => {
      const dir = await scratch({ "src/shift.ts": "export function keep(a: number) {\n  return a;\n}\n" });
      await createBaseline({ targetDir: dir, name: "base" });
      await writeProjectFiles(dir, {
        "src/shift.ts": "// header added above\n\nexport function keep(a: number) {\n  return a;\n}\n",
      });
      const result = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      expect(result.findings).toEqual([]);
    });
  });

  describe("read-only guarantee and error semantics", () => {
    let dir: string;

    beforeEach(async () => {
      dir = await workspace("ts-auth");
    });

    async function workspace(fixture: FixtureName): Promise<string> {
      const created = await createFixtureWorkspace(fixture);
      dirs.push(created.dir);
      await applyAfter(created.dir, fixture);
      return created.dir;
    }

    it("does not mutate the workspace, the baseline store or create state.json", async () => {
      const workspaceBefore = await hashTree(dir);
      const stateBefore = await hashTree(path.join(dir, ".memo-log"));

      await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });

      expect(await hashTree(dir)).toEqual(workspaceBefore);
      expect(await hashTree(path.join(dir, ".memo-log"))).toEqual(stateBefore);
      expect(fs.existsSync(path.join(dir, ".memo-log", "state.json"))).toBe(false);
      expect(Object.keys(stateBefore).every((rel) => rel.startsWith("baselines/base/"))).toBe(true);
    });

    it("is deterministic across repeated runs", async () => {
      const first = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      const second = await reviewWorkspaceChanges({ targetDir: dir, baselineName: "base" });
      expect(second).toEqual(first);
    });

    it("fails with a ConfigError for a missing baseline", async () => {
      await expect(reviewWorkspaceChanges({ targetDir: dir, baselineName: "nope" })).rejects.toMatchObject({
        exitCode: ExitCode.ConfigError,
      });
    });
  });
});
