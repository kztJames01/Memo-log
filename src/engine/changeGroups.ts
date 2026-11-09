// Deterministic change grouping for ticket review (M1).
//
// The ticket summary shows one row per group, not one row per exported symbol.
// Every group carries nested [file:line] audit refs; the summary never embeds
// source text. Classification uses only facts already in the scan diff.
import { createHash } from "node:crypto";
import { posix } from "node:path";

import { createFileRef } from "./anti-hallucination.js";
import { CommitGrouper } from "./commit-grouper.js";
import type { GitChange } from "./git.js";
import { normalizeModulePath } from "./moduleResolution.js";
import type { FileDiff } from "./diff.js";
import type { AstExtract, ExportInfo } from "../types/scan.js";
import type {
  AuditRef,
  ChangeGroup,
  ChangeGroupKind,
  ChangeGroupRisk,
  ChangeFact,
  ChangeSet,
  ChecklistItem,
} from "../types/ticket.js";

const MANIFEST_NAMES = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "pnpm-lock.yml",
  "yarn.lock",
  "bun.lockb",
  "cargo.toml",
  "cargo.lock",
  "go.mod",
  "go.sum",
  "poetry.lock",
  "gemfile.lock",
  "requirements.txt",
]);

const GENERATED_PREFIXES = ["vendor/", "third_party/", "generated/", "dist/", "build/"];
const DOC_EXTENSIONS = [".md", ".mdx", ".rst", ".adoc"];
const CONFIG_PATTERNS = [
  /^\.github\/workflows\//,
  /^\.github\//,
  /^\.vscode\//,
  /^\.devcontainer\//,
  /^dockerfile$/i,
  /^docker-compose\.ya?ml$/i,
  /^tsconfig(\..+)?\.json$/i,
  /^eslint\.config\./,
  /^vitest\.config\./,
  /^tsup\.config\./,
  /^\.npmrc$/,
  /^\.nvmrc$/,
  /^\.gitignore$/,
  /^\.dockerignore$/,
  /^\.editorconfig$/,
];

const SECURITY_PATH_PATTERN = /(^|\/)(auth|security|crypto|secrets?|permissions?)(\/|$)/i;
const SECURITY_IMPORT_PATTERN = /(?:^|:)(?:child_process|crypto|dgram|fs|http|https|net|tls|vm)(?:$|\/)/i;
const SECURITY_CALL_PATTERN = /\b(?:fetch|eval|exec|execFile|spawn|writeFile|readFile|createHash|randomBytes)\s*\(/;

const RISK_BY_KIND: Record<ChangeGroupKind, ChangeGroupRisk> = {
  baseline: "P3",
  api_break: "P0",
  security_sink: "P0",
  deps: "P1",
  api_add: "P2",
  behavior: "P2",
  rename_move: "P2",
  tests: "P2",
  config_ci: "P2",
  misc: "P2",
  reexport_churn: "P3",
  formatting: "P3",
  docs: "P3",
  generated: "P3",
};

export interface BuildChangeGroupsInput {
  changes: readonly ChangeSet[];
  fileDiffs: readonly FileDiff[];
  extracts: readonly AstExtract[];
  /** True when the session started without a persisted scan baseline. */
  baselineMissing?: boolean | undefined;
  /** Optional source snapshots used to distinguish formatting from behavior. */
  contents?: ReadonlyMap<string, string> | undefined;
  previousContents?: ReadonlyMap<string, string> | undefined;
  /** Optional reverse dependency counts used to elevate high fan-in behavior. */
  dependencyCounts?: ReadonlyMap<string, number> | undefined;
}

interface FileFact {
  change: ChangeSet;
  diff: FileDiff;
  kind: ChangeGroupKind;
  scopeKey: string;
  audit: AuditRef[];
  signatureChanges: number;
  reexports: number;
  factIds: string[];
  hunkIds: string[];
  securitySink: boolean;
  dependencyComponent: string;
  fanIn: number;
}

function sha16(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function basename(file: string): string {
  return posix.basename(file);
}

function isTestPath(file: string): boolean {
  return (
    /(^|\/)(__tests__|test|tests)\//.test(file) ||
    /\.(test|spec)\.[a-z0-9]+$/i.test(file)
  );
}

function isManifest(file: string): boolean {
  return MANIFEST_NAMES.has(basename(file).toLowerCase());
}

function isGenerated(file: string): boolean {
  return (
    GENERATED_PREFIXES.some((prefix) => file.startsWith(prefix)) ||
    /\.generated\.[a-z0-9]+$/i.test(file)
  );
}

function isDoc(file: string): boolean {
  return DOC_EXTENSIONS.some((extension) => file.toLowerCase().endsWith(extension));
}

function isConfig(file: string): boolean {
  return CONFIG_PATTERNS.some((pattern) => pattern.test(file));
}

function isBarrel(file: string): boolean {
  return /(^|\/)(index|mod|__init__)\.[a-z0-9]+$/i.test(file);
}

function contentFor(contents: ReadonlyMap<string, string> | undefined, file: string): string | undefined {
  return contents?.get(normalizeModulePath(file));
}

function normalizedSource(content: string): string {
  return content
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/\s+/g, "");
}

function isFormattingOnly(
  change: ChangeSet,
  diff: FileDiff,
  currentContent: string | undefined,
  previousContent: string | undefined,
): boolean {
  if (
    change.changeType !== "MODIFIED" ||
    change.exportsAdded.length > 0 ||
    change.exportsRemoved.length > 0 ||
    change.signaturesChanged.length > 0
  ) {
    return false;
  }
  if (currentContent !== undefined && previousContent !== undefined) {
    return normalizedSource(currentContent) === normalizedSource(previousContent);
  }
  return diff.previousState?.normalizedContentHash !== undefined &&
    diff.previousState.normalizedContentHash === diff.currentState?.normalizedContentHash &&
    diff.previousState.hash !== diff.currentState?.hash;
}

function hasSecuritySink(
  file: string,
  change: ChangeSet,
  extract: AstExtract | undefined,
  content: string | undefined,
): boolean {
  if (change.category === "auth" || SECURITY_PATH_PATTERN.test(file)) return true;
  if (extract?.imports.some((entry) => SECURITY_IMPORT_PATTERN.test(entry))) return true;
  return content !== undefined && SECURITY_CALL_PATTERN.test(content);
}

/** Top-level package scope. `src/<area>` keeps repo areas readable. */
function packageScope(file: string): string {
  const parts = file.split("/").filter((part) => part.length > 0);
  if (parts.length === 0) return "root";
  if (parts[0] === "src" && parts.length > 1) return `${parts[0]}/${parts[1]}`;
  return parts[0] ?? "root";
}

function exportLine(
  extracts: Map<string, AstExtract>,
  file: string,
  symbol: string,
): ExportInfo | undefined {
  return extracts.get(file)?.exports.find((exp) => exp.name === symbol);
}

function fileAuditRef(
  file: string,
  line: number,
  hash: string | undefined,
  symbol: string | undefined,
  rule: string,
): AuditRef {
  return {
    path: file,
    startLine: line,
    endLine: line,
    ref: createFileRef(file, line),
    ...(hash !== undefined ? { contentHash: hash } : {}),
    ...(symbol !== undefined ? { symbol } : {}),
    rule,
  };
}

function classify(input: {
  change: ChangeSet;
  diff: FileDiff;
  extracts: Map<string, AstExtract>;
  rename: boolean;
  currentContent?: string | undefined;
  previousContent?: string | undefined;
}): { kind: ChangeGroupKind; scopeKey: string; audit: AuditRef[]; securitySink: boolean } {
  const { change, diff, extracts } = input;
  const file = change.path;
  const hash = diff.currentState?.hash ?? diff.previousState?.hash;
  const audit: AuditRef[] = [fileAuditRef(file, 1, hash, undefined, "file")];

  for (const name of change.exportsAdded) {
    const exp = exportLine(extracts, file, name);
    audit.push(fileAuditRef(file, exp?.line ?? 1, hash, name, "export_added"));
  }
  for (const name of change.exportsRemoved) {
    audit.push(fileAuditRef(file, 1, hash, name, "export_removed"));
  }
  for (const name of change.signaturesChanged) {
    const exp = exportLine(extracts, file, name);
    audit.push(fileAuditRef(file, exp?.line ?? 1, hash, name, "signature_changed"));
  }

  const extract = extracts.get(normalizeModulePath(file));
  const formatting = isFormattingOnly(change, diff, input.currentContent, input.previousContent);
  const securitySink = hasSecuritySink(file, change, extract, input.currentContent);
  const hasApiAdd = change.exportsAdded.some((name) => {
    const kind = extract?.exports.find((entry) => entry.name === name)?.kind;
    return kind === "function" || kind === "class" || kind === "default";
  });
  let kind: ChangeGroupKind;
  if (isGenerated(file)) {
    kind = "generated";
  } else if (isManifest(file)) {
    kind = "deps";
  } else if (formatting) {
    kind = "formatting";
  } else if (input.rename) {
    kind = "rename_move";
  } else if (change.exportsRemoved.length > 0 || change.signaturesChanged.length > 0) {
    kind = "api_break";
  } else if (hasApiAdd && !isTestPath(file) && !isGenerated(file) && !isBarrel(file)) {
    kind = "api_add";
  } else if (change.changeType === "MODIFIED" && !isBarrel(file)) {
    kind = "behavior";
  } else if (isBarrel(file)) {
    kind = "reexport_churn";
  } else if (isTestPath(file)) {
    kind = "tests";
  } else if (isConfig(file)) {
    kind = "config_ci";
  } else if (isDoc(file)) {
    kind = "docs";
  } else if (change.changeType === "MODIFIED") {
    kind = "behavior";
  } else {
    kind = securitySink ? "security_sink" : "misc";
  }

  const scopeKey =
    kind === "reexport_churn"
      ? posix.dirname(file) || "."
      : kind === "deps"
        ? "manifests"
        : kind === "api_break" || kind === "api_add" || kind === "behavior"
          ? packageScope(file)
          : kind;

  return { kind, scopeKey, audit, securitySink };
}

function groupId(kind: ChangeGroupKind, scopeKey: string, factIds: readonly string[]): string {
  return `G:${sha16(`${kind}\0${scopeKey}\0${[...factIds].sort((a, b) => a.localeCompare(b)).join(",")}`)}`;
}

function groupTitle(group: {
  kind: ChangeGroupKind;
  scopeKey: string;
  fileCount: number;
  signatureChanges: number;
}): string {
  if (group.kind === "baseline") {
    return `baseline snapshot · ${group.fileCount} file(s)`;
  }
  const churn = group.kind === "reexport_churn" ? " · re-exports only" : "";
  return `${group.kind} · ${group.scopeKey} · ${group.fileCount} file(s)${churn}`;
}

function summarizeFacts(facts: readonly FileFact[]): ChangeGroup[] {
  const buckets = new Map<string, FileFact[]>();
  for (const fact of facts) {
    const key = `${fact.kind}\0${fact.scopeKey}`;
    const bucket = buckets.get(key) ?? [];
    bucket.push(fact);
    buckets.set(key, bucket);
  }

  const groups = [...buckets.values()].map((bucket) => {
    const first = bucket[0]!;
    const paths = [...new Set(bucket.map((fact) => fact.change.path))].sort((a, b) =>
      a.localeCompare(b),
    );
    const audit = bucket
      .flatMap((fact) => fact.audit)
      .sort(
        (a, b) =>
          a.path.localeCompare(b.path) ||
          a.startLine - b.startLine ||
          (a.symbol ?? "").localeCompare(b.symbol ?? "") ||
          (a.rule ?? "").localeCompare(b.rule ?? ""),
      );
    const signatureChanges = bucket.reduce((sum, fact) => sum + fact.signatureChanges, 0);
    const reexports = bucket.reduce((sum, fact) => sum + fact.reexports, 0);
    const securitySinks = bucket.filter((fact) => fact.securitySink).length;
    const dependencyComponents = new Set(bucket.map((fact) => fact.dependencyComponent)).size;
    const factIds = [...new Set(bucket.flatMap((fact) => fact.factIds))].sort((a, b) => a.localeCompare(b));
    const hunkIds = [...new Set(bucket.flatMap((fact) => fact.hunkIds))].sort((a, b) => a.localeCompare(b));
    const lineCount = audit.reduce((sum, ref) => sum + ref.endLine - ref.startLine + 1, 0);
    const risk: ChangeGroupRisk = securitySinks > 0
      ? "P0"
      : first.kind === "behavior" && bucket.some((fact) => fact.fanIn >= 5)
        ? "P1"
      : first.change.changeType === "REMOVED" && first.kind === "tests"
        ? "P1"
        : RISK_BY_KIND[first.kind];
    const title = groupTitle({
      kind: first.kind,
      scopeKey: first.scopeKey,
      fileCount: paths.length,
      signatureChanges,
    });
    return {
      id: groupId(first.kind, first.scopeKey, factIds),
      kind: first.kind,
      scopeKey: first.scopeKey,
      title,
      risk,
      hunkIds,
      factIds,
      fileCount: paths.length,
      lineCount,
      auditRefCount: audit.length,
      summaryStats: {
        files: paths.length,
        auditRefs: audit.length,
        signatureChanges,
        ...(securitySinks > 0 ? { securitySinks } : {}),
        ...(Math.max(...bucket.map((fact) => fact.fanIn), 0) > 0
          ? { maxFanIn: Math.max(...bucket.map((fact) => fact.fanIn)) }
          : {}),
        ...(dependencyComponents > 1 ? { dependencyComponents } : {}),
        ...(reexports > 0 ? { reexports } : {}),
      },
      audit,
    } satisfies ChangeGroup;
  });

  return groups.sort(
    (a, b) => a.risk.localeCompare(b.risk) ||
      a.kind.localeCompare(b.kind) ||
      a.scopeKey.localeCompare(b.scopeKey) ||
      a.id.localeCompare(b.id),
  );
}

function uniqueKinds(kinds: readonly ChangeGroupKind[]): ChangeGroupKind[] {
  return [...new Set(kinds)];
}

function factId(payload: Omit<ChangeFact, "id">): string {
  return `F:${sha16(JSON.stringify(payload))}`;
}

interface PreparedChangeFacts {
  change: ChangeSet;
  diff: FileDiff;
  classified: ReturnType<typeof classify>;
  facts: ChangeFact[];
}

function prepareChangeFacts(
  input: BuildChangeGroupsInput,
  extractMap: ReadonlyMap<string, AstExtract>,
  diffMap: ReadonlyMap<string, FileDiff>,
  renamedPaths: ReadonlySet<string>,
  renamePairs: ReadonlyMap<string, string>,
): PreparedChangeFacts[] {
  const prepared: PreparedChangeFacts[] = [];
  for (const change of input.changes) {
    const diff = diffMap.get(normalizeModulePath(change.path));
    if (!diff) continue;
    const classified = classify({
      change,
      diff,
      extracts: new Map(extractMap),
      rename: renamedPaths.has(change.path),
      currentContent: contentFor(input.contents, change.path),
      previousContent: contentFor(input.previousContents, change.path),
    });
    const hash = diff.currentState?.hash ?? diff.previousState?.hash;
    const hunkId = `H:${sha16(`${change.path}\0${classified.audit[0]?.startLine ?? 1}\0${classified.audit[0]?.endLine ?? 1}\0${hash ?? ""}`)}`;
    const symbols: Array<{ symbol: string | undefined; hint: ChangeGroupKind }> = [
      ...change.exportsAdded.map((symbol) => ({ symbol, hint: classified.kind })),
      ...change.exportsRemoved.map((symbol) => ({ symbol, hint: "api_break" as ChangeGroupKind })),
      ...change.signaturesChanged.map((symbol) => ({ symbol, hint: "api_break" as ChangeGroupKind })),
    ];
    const hasSymbolFacts = symbols.length > 0;
    if (!hasSymbolFacts) {
      symbols.push({
        symbol: undefined,
        hint: classified.kind,
      });
    }
    const facts = symbols.map(({ symbol, hint }) => {
      const refs = classified.audit.filter((ref) => symbol === undefined || ref.symbol === symbol);
      const scopedRefs = refs.length > 0 ? refs : classified.audit.slice(0, 1);
      const payload: Omit<ChangeFact, "id"> = {
        kindHints: uniqueKinds([
          hint,
          ...(classified.securitySink ? ["security_sink" as ChangeGroupKind] : []),
          ...(classified.kind === "formatting" ? ["formatting" as ChangeGroupKind] : []),
        ]),
        path: change.path,
        ...(renamePairs.get(change.path) !== undefined
          ? { oldPath: renamePairs.get(change.path) }
          : {}),
        ...(symbol !== undefined ? { symbol } : {}),
        ...(symbol !== undefined && diff.previousState?.exports?.[symbol]?.signature !== undefined
          ? { oldSignature: diff.previousState.exports[symbol]?.signature }
          : {}),
        ...(symbol !== undefined && diff.currentState?.exports?.[symbol]?.signature !== undefined
          ? { newSignature: diff.currentState.exports[symbol]?.signature }
          : {}),
        hunkId,
        refs: scopedRefs,
      };
      return { ...payload, id: factId(payload) } satisfies ChangeFact;
    });
    // A modified file with exports and a signature change carries a body fact
    // as well as its symbol facts; this preserves the M2 body/logic detector.
    if (
      hasSymbolFacts &&
      change.changeType === "MODIFIED" &&
      symbols.length > 0 &&
      change.exportsAdded.length === 0 &&
      change.exportsRemoved.length === 0 &&
      change.signaturesChanged.length === 0
    ) {
      const bodyPayload: Omit<ChangeFact, "id"> = {
        kindHints: uniqueKinds([
          classified.kind,
          ...(classified.securitySink ? ["security_sink" as ChangeGroupKind] : []),
        ]),
        path: change.path,
        hunkId,
        refs: classified.audit,
      };
      facts.push({ ...bodyPayload, id: factId(bodyPayload) });
    }
    prepared.push({ change, diff, classified, facts });
  }
  return prepared;
}

/** Extract deterministic symbol/file facts before they are grouped. */
export function buildChangeFacts(input: BuildChangeGroupsInput): ChangeFact[] {
  if (input.baselineMissing === true) return [];
  const extractMap = new Map<string, AstExtract>();
  for (const extract of input.extracts) extractMap.set(normalizeModulePath(extract.file), extract);
  const diffMap = new Map<string, FileDiff>();
  for (const diff of input.fileDiffs) diffMap.set(normalizeModulePath(diff.path), diff);
  const addedByHash = new Map<string, string>();
  for (const diff of input.fileDiffs) {
    const hash = diff.currentState?.hash;
    if (diff.changeType === "ADDED" && hash !== undefined) addedByHash.set(hash, diff.path);
  }
  const renamedPaths = new Set<string>();
  const renamePairs = new Map<string, string>();
  for (const diff of input.fileDiffs) {
    const hash = diff.previousState?.hash;
    const addedPath = hash === undefined ? undefined : addedByHash.get(hash);
    if (diff.changeType === "REMOVED" && addedPath !== undefined) {
      renamedPaths.add(diff.path);
      renamedPaths.add(addedPath);
      renamePairs.set(addedPath, diff.path);
      renamePairs.set(diff.path, addedPath);
    }
  }
  return prepareChangeFacts(input, extractMap, diffMap, renamedPaths, renamePairs)
    .flatMap((entry) => entry.facts)
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Collapse a ticket's file changes into review groups.
 *
 * A missing baseline becomes one `baseline` group: the first scan is not a
 * 637-row review of every export in the repository.
 */
export function buildChangeGroups(input: BuildChangeGroupsInput): ChangeGroup[] {
  if (input.changes.length === 0) {
    return [];
  }

  if (input.baselineMissing === true) {
    const paths = input.changes.map((change) => change.path).sort((a, b) => a.localeCompare(b));
    const audit = input.changes
      .map((change) => {
        const diff = input.fileDiffs.find((candidate) => candidate.path === change.path);
        const hash = diff?.currentState?.hash ?? diff?.previousState?.hash;
        return fileAuditRef(change.path, 1, hash, undefined, change.changeType.toLowerCase());
      })
      .sort((a, b) => a.path.localeCompare(b.path) || a.startLine - b.startLine);
    return [
      {
        id: groupId(
          "baseline",
          "initial snapshot",
          paths.map((path) => `F:${sha16(`baseline\0${path}`)}`),
        ),
        kind: "baseline",
        scopeKey: "initial snapshot",
        title: groupTitle({
          kind: "baseline",
          scopeKey: "initial snapshot",
          fileCount: paths.length,
          signatureChanges: 0,
        }),
        risk: RISK_BY_KIND.baseline,
        hunkIds: paths.map((path) => `H:${sha16(`baseline\0${path}`)}`).sort(),
        factIds: paths.map((path) => `F:${sha16(`baseline\0${path}`)}`).sort(),
        fileCount: paths.length,
        lineCount: audit.length,
        auditRefCount: audit.length,
        summaryStats: { files: paths.length, auditRefs: audit.length, signatureChanges: 0 },
        audit,
      },
    ];
  }

  const extractMap = new Map<string, AstExtract>();
  for (const extract of input.extracts) {
    extractMap.set(normalizeModulePath(extract.file), extract);
  }
  const diffMap = new Map<string, FileDiff>();
  for (const diff of input.fileDiffs) {
    diffMap.set(normalizeModulePath(diff.path), diff);
  }

  const gitChanges: GitChange[] = input.changes.map((change) => ({
    status: change.changeType === "ADDED" ? "A" : change.changeType === "REMOVED" ? "D" : "M",
    filePath: normalizeModulePath(change.path),
  }));
  // Build the dependency components once. Classification keeps its explicit
  // taxonomy scopes, while this component map supplies deterministic soft-edge
  // evidence in each fact.
  const dependencyComponents = CommitGrouper.groupChangesByDependency(gitChanges, [...input.extracts]);
  const componentByPath = new Map<string, string>();
  for (const component of dependencyComponents) {
    const componentKey = component.files[0] ?? "root";
    for (const file of component.files) componentByPath.set(file, componentKey);
  }

  const addedByHash = new Map<string, string[]>();
  for (const fileDiff of input.fileDiffs) {
    const hash = fileDiff.currentState?.hash;
    if (fileDiff.changeType === "ADDED" && hash !== undefined) {
      const paths = addedByHash.get(hash) ?? [];
      paths.push(fileDiff.path);
      addedByHash.set(hash, paths);
    }
  }
  const renamedPaths = new Set<string>();
  const renamePairs = new Map<string, string>();
  for (const fileDiff of input.fileDiffs) {
    const hash = fileDiff.previousState?.hash;
    if (fileDiff.changeType === "REMOVED" && hash !== undefined && (addedByHash.get(hash)?.length ?? 0) > 0) {
      renamedPaths.add(fileDiff.path);
      for (const path of addedByHash.get(hash) ?? []) {
        renamedPaths.add(path);
        renamePairs.set(path, fileDiff.path);
        renamePairs.set(fileDiff.path, path);
      }
    }
  }

  const facts: FileFact[] = [];
  for (const prepared of prepareChangeFacts(input, extractMap, diffMap, renamedPaths, renamePairs)) {
    const { change, diff, classified, facts: changeFacts } = prepared;
    facts.push({
      change,
      diff,
      kind: classified.kind,
      scopeKey: classified.scopeKey,
      audit: classified.audit,
      signatureChanges: change.signaturesChanged.length,
      reexports: classified.kind === "reexport_churn"
        ? change.exportsAdded.length + change.exportsRemoved.length
        : 0,
      factIds: changeFacts.map((fact) => fact.id),
      hunkIds: changeFacts.map((fact) => fact.hunkId),
      securitySink: classified.securitySink,
      dependencyComponent: componentByPath.get(normalizeModulePath(change.path)) ?? normalizeModulePath(change.path),
      fanIn: input.dependencyCounts?.get(normalizeModulePath(change.path)) ?? 0,
    });
  }

  return summarizeFacts(facts);
}

function groupItemId(ticketId: string, groupIdValue: string): string {
  return `C-${createHash("sha256")
    .update(`${ticketId}|group_review|${groupIdValue}`)
    .digest("hex")
    .slice(0, 12)}`;
}

/** One checklist row per group. Nested audit refs stay on the group. */
export function buildGroupChecklist(
  ticketId: string,
  groups: readonly ChangeGroup[],
): ChecklistItem[] {
  return groups.map((group) => ({
    id: groupItemId(ticketId, group.id),
    rule: "group_review",
    text: `${group.risk} ${group.title} (${group.fileCount} file(s), ${group.auditRefCount} audit ref(s))`.slice(0, 500),
    ref: group.audit[0]?.ref ?? createFileRef(group.scopeKey, 1),
    status: "pending",
    verified: true,
    groupId: group.id,
  }));
}
