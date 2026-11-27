// Pure, read-only comparison of a baseline snapshot against the current workspace.
// Findings are static structural evidence; they never assert runtime behavior.
import type { AnalyzeFileOptions, StructuralSymbol } from "../parsers/structural.js";
import type { ChangeFindingRecord, EvidenceRef } from "../types/context.js";
import { loadBaseline } from "./baseline.js";
import {
  buildEvidence,
  countLines,
  evidenceRangeForSymbol,
  fileEvidenceRange,
  splitLines,
} from "./context/evidence.js";
import {
  buildRelationshipGraph,
  directImportersOfSymbol,
  type RelationshipGraph,
} from "./context/relationships.js";
import { arraysEqual, compareStrings, uniqueSorted } from "./context/util.js";
import { resolveWorkspaceScope } from "./context/workspace.js";
import {
  collectUnparsedFiles,
  describeUnparsed,
  loadBaselineSnapshot,
  loadCurrentSnapshot,
  type AnalyzedSnapshot,
  type SnapshotFile,
  type UnparsedFile,
} from "./snapshots.js";
import { resolveSecureRoot } from "../security/index.js";

export interface ChangeReviewResult {
  findings: ChangeFindingRecord[];
  unparsedFiles: UnparsedFile[];
  warnings: string[];
}

export interface CompareSnapshotsInput {
  baseline: AnalyzedSnapshot;
  current: AnalyzedSnapshot;
  baselineGraph: RelationshipGraph;
  currentGraph: RelationshipGraph;
}

const SEMANTIC_UNKNOWN = "Static analysis cannot determine the semantic effect of this implementation change.";

class LineCache {
  private readonly cache = new Map<string, string[]>();

  public get(snapshot: "baseline" | "current", file: SnapshotFile): string[] {
    const key = `${snapshot}\u0000${file.path}`;
    let lines = this.cache.get(key);
    if (lines === undefined) {
      lines = splitLines(file.content);
      this.cache.set(key, lines);
    }
    return lines;
  }
}

function symbolText(lines: readonly string[], symbol: StructuralSymbol): string {
  if (symbol.kind === "class") {
    return lines[symbol.range.startLine - 1] ?? "";
  }
  return lines.slice(symbol.range.startLine - 1, symbol.range.endLine).join("\n");
}

function topLevelName(qualifiedName: string): string {
  return qualifiedName.split(".")[0] ?? qualifiedName;
}

function diffList(before: readonly string[], after: readonly string[]): { added: string[]; removed: string[] } {
  return {
    added: after.filter((item) => !before.includes(item)),
    removed: before.filter((item) => !after.includes(item)),
  };
}

function uniqueCallees(symbol: StructuralSymbol): string[] {
  return uniqueSorted(symbol.calls.map((call) => call.callee));
}

function callUnknowns(qualifiedName: string, removed: readonly string[], added: readonly string[]): string[] {
  return [
    ...removed.map(
      (callee) =>
        `Syntactic call ${callee} was removed from ${qualifiedName}; static analysis cannot prove whether the behavior it provided still occurs elsewhere or what the runtime behavior is.`,
    ),
    ...added.map(
      (callee) =>
        `Syntactic call ${callee} was added to ${qualifiedName}; static analysis cannot prove its runtime effect.`,
    ),
  ];
}

function signatureDetails(before: StructuralSymbol, after: StructuralSymbol): string[] {
  const params = diffList(before.params, after.params);
  const details: string[] = [];
  if (params.added.length > 0) {
    details.push(`added parameter(s): ${params.added.join(", ")}`);
  }
  if (params.removed.length > 0) {
    details.push(`removed parameter(s): ${params.removed.join(", ")}`);
  }
  if (params.added.length === 0 && params.removed.length === 0 && !arraysEqual(before.params, after.params)) {
    details.push("parameter order changed");
  }
  if (before.exported !== after.exported) {
    details.push(after.exported ? "now exported" : "no longer exported");
  }
  if (!arraysEqual(before.decorators, after.decorators)) {
    details.push("decorators changed");
  }
  if (before.async !== after.async) {
    details.push("async modifier changed");
  }
  if (before.kind !== after.kind) {
    details.push(`kind changed (${before.kind} -> ${after.kind})`);
  }
  if (details.length === 0) {
    details.push("declaration header changed (types, defaults or modifiers)");
  }
  return details;
}

function findingOrder(finding: ChangeFindingRecord): number {
  return (
    finding.currentEvidence?.range.startLine ?? finding.baselineEvidence?.range.startLine ?? 0
  );
}

function sortFindings(findings: ChangeFindingRecord[]): ChangeFindingRecord[] {
  return findings.sort(
    (a, b) =>
      compareStrings(a.path, b.path) ||
      findingOrder(a) - findingOrder(b) ||
      compareStrings(a.symbol ?? "", b.symbol ?? "") ||
      compareStrings(a.kind, b.kind),
  );
}

function sortUnparsed(items: UnparsedFile[]): UnparsedFile[] {
  const seen = new Set<string>();
  const unique = items.filter((item) => {
    const key = `${item.path}\u0000${item.reason}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
  return unique.sort((a, b) => compareStrings(a.path, b.path) || compareStrings(a.reason, b.reason));
}

/**
 * Compares two analyzed snapshots. Symbols are paired only on an unambiguous qualified
 * name; renames are reported honestly as one removal plus one addition.
 */
export function compareSnapshots(input: CompareSnapshotsInput): ChangeReviewResult {
  const { baseline, current, baselineGraph, currentGraph } = input;
  const lines = new LineCache();
  const findings: ChangeFindingRecord[] = [];
  const warnings: string[] = [];
  const unparsed: UnparsedFile[] = collectUnparsedFiles(current);

  const evidenceFor = (snapshot: "baseline" | "current", file: SnapshotFile, symbol: StructuralSymbol): EvidenceRef =>
    buildEvidence({
      snapshot,
      path: file.path,
      lines: lines.get(snapshot, file),
      range: evidenceRangeForSymbol(symbol),
    });

  const fileEvidence = (snapshot: "baseline" | "current", file: SnapshotFile): EvidenceRef => {
    const fileLines = lines.get(snapshot, file);
    return buildEvidence({
      snapshot,
      path: file.path,
      lines: fileLines,
      range: fileEvidenceRange(countLines(fileLines)),
    });
  };

  const withImporters = (
    base: ChangeFindingRecord,
    graph: RelationshipGraph,
    targetPath: string,
    symbolName: string | null,
  ): ChangeFindingRecord => {
    const importers =
      symbolName === null
        ? uniqueSorted(
            graph
              .importersOf(targetPath)
              .map((edge) => edge.importer)
              .filter((importer) => current.files.has(importer)),
          )
        : directImportersOfSymbol(graph, targetPath, symbolName, (importer) => current.files.has(importer));
    return importers.length > 0 ? { ...base, directImporters: importers } : base;
  };

  const allPaths = uniqueSorted([...baseline.files.keys(), ...current.files.keys()]);

  for (const filePath of allPaths) {
    const before = baseline.files.get(filePath);
    const after = current.files.get(filePath);

    if (before === undefined && after !== undefined) {
      findings.push(...addedFileFindings(after, fileEvidence, evidenceFor));
      continue;
    }

    if (before !== undefined && after === undefined) {
      const reason = describeUnparsed(before.analysis);
      if (reason !== null) {
        unparsed.push({ path: filePath, reason: `baseline snapshot: ${reason}` });
      }
      findings.push(
        ...removedFileFindings(before, fileEvidence, evidenceFor, (finding, symbolName) =>
          withImporters(finding, baselineGraph, filePath, symbolName),
        ),
      );
      continue;
    }

    if (before === undefined || after === undefined) {
      continue;
    }
    if (before.analysis.contentHash === after.analysis.contentHash) {
      continue;
    }

    if (before.analysis.parseStatus !== "parsed" || after.analysis.parseStatus !== "parsed") {
      const baselineReason = describeUnparsed(before.analysis);
      if (baselineReason !== null && after.analysis.parseStatus === "parsed") {
        unparsed.push({ path: filePath, reason: `baseline snapshot: ${baselineReason}` });
      }
      continue; // no symbol-level claims when either side could not be parsed
    }

    compareFile(before, after, {
      lines,
      evidenceFor,
      withImporters: (finding, symbolName) => withImporters(finding, currentGraph, filePath, symbolName),
      findings,
      warnings,
    });
  }

  return {
    findings: sortFindings(findings),
    unparsedFiles: sortUnparsed(unparsed),
    warnings,
  };
}

type EvidenceFor = (snapshot: "baseline" | "current", file: SnapshotFile, symbol: StructuralSymbol) => EvidenceRef;
type FileEvidence = (snapshot: "baseline" | "current", file: SnapshotFile) => EvidenceRef;

function addedFileFindings(
  file: SnapshotFile,
  fileEvidence: FileEvidence,
  evidenceFor: EvidenceFor,
): ChangeFindingRecord[] {
  const out: ChangeFindingRecord[] = [];
  const parsed = file.analysis.parseStatus === "parsed";
  const unparsedReason = describeUnparsed(file.analysis);
  out.push({
    kind: "file_added",
    path: file.path,
    summary: parsed ? `File added (${file.analysis.symbols.length} symbol(s)).` : "File added (symbols unknown).",
    currentEvidence: fileEvidence("current", file),
    unknowns:
      unparsedReason === null
        ? []
        : [`The new file could not be fully analyzed (${unparsedReason}); its symbols are unknown.`],
  });
  if (parsed) {
    for (const symbol of file.analysis.symbols) {
      out.push({
        kind: "symbol_added",
        path: file.path,
        symbol: symbol.qualifiedName,
        summary: `Symbol added: ${symbol.qualifiedName} (${symbol.kind}).`,
        currentEvidence: evidenceFor("current", file, symbol),
        unknowns: [],
      });
    }
  }
  return out;
}

function removedFileFindings(
  file: SnapshotFile,
  fileEvidence: FileEvidence,
  evidenceFor: EvidenceFor,
  attachImporters: (finding: ChangeFindingRecord, symbolName: string | null) => ChangeFindingRecord,
): ChangeFindingRecord[] {
  const out: ChangeFindingRecord[] = [];
  const parsed = file.analysis.parseStatus === "parsed";
  const fileFinding = attachImporters(
    {
      kind: "file_removed",
      path: file.path,
      summary: parsed ? `File removed (${file.analysis.symbols.length} symbol(s)).` : "File removed (symbols unknown).",
      baselineEvidence: fileEvidence("baseline", file),
      unknowns: [],
    },
    null,
  );
  out.push(
    fileFinding.directImporters === undefined
      ? fileFinding
      : {
          ...fileFinding,
          unknowns: [
            "Files that imported this module in the baseline may be affected; static analysis cannot prove runtime behavior.",
          ],
        },
  );
  if (parsed) {
    for (const symbol of file.analysis.symbols) {
      out.push(
        attachImporters(
          {
            kind: "symbol_removed",
            path: file.path,
            symbol: symbol.qualifiedName,
            summary: `Symbol removed: ${symbol.qualifiedName} (${symbol.kind}).`,
            baselineEvidence: evidenceFor("baseline", file, symbol),
            unknowns: [
              `Static analysis cannot prove that no remaining code references ${symbol.qualifiedName}.`,
            ],
          },
          topLevelName(symbol.qualifiedName),
        ),
      );
    }
  }
  return out;
}

interface CompareFileContext {
  lines: LineCache;
  evidenceFor: EvidenceFor;
  withImporters: (finding: ChangeFindingRecord, symbolName: string | null) => ChangeFindingRecord;
  findings: ChangeFindingRecord[];
  warnings: string[];
}

function groupByName(symbols: readonly StructuralSymbol[]): Map<string, StructuralSymbol[]> {
  const groups = new Map<string, StructuralSymbol[]>();
  for (const symbol of symbols) {
    const group = groups.get(symbol.qualifiedName) ?? [];
    group.push(symbol);
    groups.set(symbol.qualifiedName, group);
  }
  return groups;
}

function compareFile(before: SnapshotFile, after: SnapshotFile, ctx: CompareFileContext): void {
  const beforeGroups = groupByName(before.analysis.symbols);
  const afterGroups = groupByName(after.analysis.symbols);
  const ambiguous = new Set<string>([
    ...before.analysis.ambiguousSymbols,
    ...after.analysis.ambiguousSymbols,
  ]);
  const names = uniqueSorted([...beforeGroups.keys(), ...afterGroups.keys()]);

  for (const name of names) {
    const beforeGroup = beforeGroups.get(name) ?? [];
    const afterGroup = afterGroups.get(name) ?? [];

    if (ambiguous.has(name)) {
      const fingerprint = (group: StructuralSymbol[]): string =>
        group
          .map((symbol) => `${symbol.signature}\u0001${symbol.bodyFingerprint}`)
          .sort(compareStrings)
          .join("\u0002");
      if (fingerprint(beforeGroup) === fingerprint(afterGroup)) {
        continue;
      }
      const firstBefore = beforeGroup[0];
      const firstAfter = afterGroup[0];
      const finding: ChangeFindingRecord = {
        kind: "no_behavioral_claim",
        path: after.path,
        symbol: name,
        summary: "Ambiguous symbol name appears more than once; changes were not paired.",
        unknowns: [
          `Symbol name ${name} occurs ${beforeGroup.length} time(s) in the baseline and ${afterGroup.length} time(s) now; memo-log does not pair duplicate names, so changes to it are unknown.`,
        ],
        ...(firstBefore !== undefined
          ? { baselineEvidence: ctx.evidenceFor("baseline", before, firstBefore) }
          : {}),
        ...(firstAfter !== undefined ? { currentEvidence: ctx.evidenceFor("current", after, firstAfter) } : {}),
      };
      ctx.findings.push(finding);
      ctx.warnings.push(`AMBIGUOUS_SYMBOL: ${after.path} has more than one symbol named ${name}; it was not paired.`);
      continue;
    }

    const b = beforeGroup[0];
    const a = afterGroup[0];

    if (b === undefined && a !== undefined) {
      ctx.findings.push({
        kind: "symbol_added",
        path: after.path,
        symbol: name,
        summary: `Symbol added: ${name} (${a.kind}).`,
        currentEvidence: ctx.evidenceFor("current", after, a),
        unknowns: [],
      });
      continue;
    }

    if (a === undefined && b !== undefined) {
      ctx.findings.push(
        ctx.withImporters(
          {
            kind: "symbol_removed",
            path: before.path,
            symbol: name,
            summary: `Symbol removed: ${name} (${b.kind}).`,
            baselineEvidence: ctx.evidenceFor("baseline", before, b),
            unknowns: [`Static analysis cannot prove that no remaining code references ${name}.`],
          },
          topLevelName(name),
        ),
      );
      continue;
    }

    if (a === undefined || b === undefined) {
      continue;
    }

    const finding = comparePair(b, a, before, after, ctx);
    if (finding !== null) {
      ctx.findings.push(finding);
    }
  }
}

function comparePair(
  b: StructuralSymbol,
  a: StructuralSymbol,
  before: SnapshotFile,
  after: SnapshotFile,
  ctx: CompareFileContext,
): ChangeFindingRecord | null {
  const name = a.qualifiedName;
  const signatureChanged =
    b.signature !== a.signature ||
    b.exported !== a.exported ||
    b.kind !== a.kind ||
    b.async !== a.async ||
    !arraysEqual(b.params, a.params) ||
    !arraysEqual(b.decorators, a.decorators);
  const bodyChanged = b.bodyFingerprint !== a.bodyFingerprint;
  const beforeCalls = uniqueCallees(b);
  const afterCalls = uniqueCallees(a);
  const calls = diffList(beforeCalls, afterCalls);
  const callsChanged = calls.added.length > 0 || calls.removed.length > 0;

  const baselineEvidence = ctx.evidenceFor("baseline", before, b);
  const currentEvidence = ctx.evidenceFor("current", after, a);
  const top = topLevelName(name);

  if (signatureChanged) {
    const params = diffList(b.params, a.params);
    const details = signatureDetails(b, a);
    if (calls.removed.length > 0) {
      details.push(`removed syntactic call(s): ${calls.removed.join(", ")}`);
    }
    if (calls.added.length > 0) {
      details.push(`added syntactic call(s): ${calls.added.join(", ")}`);
    }
    return ctx.withImporters(
      {
        kind: "signature_changed",
        path: after.path,
        symbol: name,
        summary: `Signature changed (${details.join("; ")}).`,
        addedParameters: params.added,
        removedParameters: params.removed,
        addedSyntacticCalls: calls.added,
        removedSyntacticCalls: calls.removed,
        baselineEvidence,
        currentEvidence,
        unknowns: [
          `Static analysis cannot prove that callers of ${name} are compatible with the new signature or what the runtime behavior is.`,
          ...callUnknowns(name, calls.removed, calls.added),
        ],
      },
      top,
    );
  }

  if (bodyChanged && callsChanged) {
    const details: string[] = [];
    if (calls.removed.length > 0) {
      details.push(`removed: ${calls.removed.join(", ")}`);
    }
    if (calls.added.length > 0) {
      details.push(`added: ${calls.added.join(", ")}`);
    }
    return ctx.withImporters(
      {
        kind: "calls_changed",
        path: after.path,
        symbol: name,
        summary: `Syntactic calls changed (${details.join("; ")}).`,
        addedSyntacticCalls: calls.added,
        removedSyntacticCalls: calls.removed,
        baselineEvidence,
        currentEvidence,
        unknowns: callUnknowns(name, calls.removed, calls.added),
      },
      top,
    );
  }

  if (bodyChanged) {
    return ctx.withImporters(
      {
        kind: "body_changed",
        path: after.path,
        symbol: name,
        summary: "Implementation changed; semantic effect unknown.",
        baselineEvidence,
        currentEvidence,
        unknowns: [SEMANTIC_UNKNOWN],
      },
      top,
    );
  }

  const rawChanged =
    symbolText(ctx.lines.get("baseline", before), b) !== symbolText(ctx.lines.get("current", after), a) ||
    (b.doc ?? "") !== (a.doc ?? "");
  if (rawChanged) {
    return {
      kind: "no_behavioral_claim",
      path: after.path,
      symbol: name,
      summary: "Comment/whitespace-only edit; no behavioral change claimed.",
      baselineEvidence,
      currentEvidence,
      unknowns: [],
    };
  }

  return null;
}

export interface ReviewWorkspaceChangesOptions {
  targetDir: string;
  baselineName: string;
  config?: string | undefined;
  analyze?: AnalyzeFileOptions | undefined;
}

/**
 * Loads the named baseline and the live workspace and compares them.
 * Read-only: nothing under the workspace, `.memo-log/state.json` or `.memo-log/baselines/` is written.
 */
export async function reviewWorkspaceChanges(
  options: ReviewWorkspaceChangesOptions,
): Promise<ChangeReviewResult> {
  const rootDir = await resolveSecureRoot(options.targetDir);
  const loaded = await loadBaseline(rootDir, options.baselineName, { verifyBlobs: false });
  const scope = resolveWorkspaceScope({
    rootDir,
    baseline: loaded,
    ...(options.config !== undefined ? { config: options.config } : {}),
  });
  const analyze = options.analyze ?? {};
  const [baseline, current] = await Promise.all([
    loadBaselineSnapshot(loaded, analyze),
    loadCurrentSnapshot(rootDir, scope.scope, analyze),
  ]);
  return compareSnapshots({
    baseline,
    current,
    baselineGraph: buildRelationshipGraph(analysisMap(baseline)),
    currentGraph: buildRelationshipGraph(analysisMap(current)),
  });
}

export function analysisMap(snapshot: AnalyzedSnapshot): Map<string, SnapshotFile["analysis"]> {
  const map = new Map<string, SnapshotFile["analysis"]>();
  for (const [filePath, file] of snapshot.files) {
    map.set(filePath, file.analysis);
  }
  return map;
}
