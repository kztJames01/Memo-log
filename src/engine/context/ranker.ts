// Transparent, fixed-weight candidate ranking. Every score is a sum of integer weights
// listed in WEIGHTS and every selection carries the reasons that produced it.
import type { StructuralSymbol } from "../../parsers/structuralTypes.js";
import type {
  ChangeFindingRecord,
  EvidenceRef,
  SelectedContextCandidate,
  SelectionReason,
  TaskContextMode,
} from "../../types/context.js";
import type { AnalyzedSnapshot, SnapshotFile } from "../snapshots.js";
import {
  buildEvidence,
  countLines,
  evidenceRangeForSymbol,
  fileEvidenceRange,
  splitLines,
} from "./evidence.js";
import {
  directImportersOfSymbol,
  findRelatedTests,
  isTestFile,
  type RelationshipGraph,
} from "./relationships.js";
import { pathMatchesFocus, type NormalizedFocus } from "./focus.js";
import { identifierWords, stemSet, tokenizeTask, type TaskTerm } from "./tokenize.js";
import { compareStrings } from "./util.js";

export const WEIGHTS = {
  NAME_PER_TERM: 3,
  NAME_TERM_CAP: 3,
  NAME_ALL_TERMS_BONUS: 4,
  EXACT_NAME: 8,
  PATH_PER_TERM: 2,
  PATH_TERM_CAP: 3,
  SIGNATURE_PER_TERM: 1,
  SIGNATURE_TERM_CAP: 2,
  DOC_PER_TERM: 1,
  DOC_TERM_CAP: 2,
  CHANGED: 5,
  CHANGED_AND_NAME_MATCH: 4,
  DIRECT_IMPORTER: 2,
  RELATED_TEST: 2,
  FALLBACK: 1,
  /** The candidate's path equals a focus path or lives under a focus directory. */
  FOCUS_PATH_MATCH: 6,
  /** The candidate's name or qualified name equals a focus symbol exactly. */
  FOCUS_SYMBOL_MATCH: 8,
} as const;

export const MAX_CANDIDATES = 50;
export const FALLBACK_LIMIT = 5;

const CHANGED_KINDS = new Set(["signature_changed", "calls_changed", "body_changed", "symbol_added"]);

export interface RankInput {
  task: string;
  mode: TaskContextMode;
  current: AnalyzedSnapshot;
  graph: RelationshipGraph;
  findings: readonly ChangeFindingRecord[];
  /** Validated focus hints. They only add weight; they never remove a candidate. */
  focus?: NormalizedFocus | undefined;
}

export interface RankResult {
  /** Ranked, deduplicated candidates (before any budget is applied). */
  candidates: SelectedContextCandidate[];
  noMatch: boolean;
  /** Candidates dropped before budgeting, by reason. */
  omitted: Record<string, number>;
  warnings: string[];
  /** Candidate score by `path\0qualifiedName`, used to order findings by task relevance. */
  scoreBySymbol: Map<string, number>;
}

interface Work {
  id: string;
  path: string;
  file: SnapshotFile;
  symbol: StructuralSymbol | null;
  nameWords: string[];
  exactName: boolean;
  allNameTermsMatched: boolean;
  pathWords: string[];
  signatureWords: string[];
  docWords: string[];
  changedKinds: string[];
  /** Focus paths this candidate's path equals or lives under (sorted). */
  focusPaths: string[];
  /** Focus symbols equal to this candidate's name or qualified name (sorted). */
  focusSymbols: string[];
  importer: { target: string; symbol: string } | null;
  test: { target: string; symbol: string; via: "direct_import" | "name_heuristic" } | null;
  unknowns: string[];
}

function lexicalScore(work: Work): number {
  const name = Math.min(work.nameWords.length, WEIGHTS.NAME_TERM_CAP) * WEIGHTS.NAME_PER_TERM;
  const nameBonus =
    work.nameWords.length > 0 && work.allNameTermsMatched ? WEIGHTS.NAME_ALL_TERMS_BONUS : 0;
  const exact = work.exactName ? WEIGHTS.EXACT_NAME : 0;
  const path = Math.min(work.pathWords.length, WEIGHTS.PATH_TERM_CAP) * WEIGHTS.PATH_PER_TERM;
  const signature =
    Math.min(work.signatureWords.length, WEIGHTS.SIGNATURE_TERM_CAP) * WEIGHTS.SIGNATURE_PER_TERM;
  const doc = Math.min(work.docWords.length, WEIGHTS.DOC_TERM_CAP) * WEIGHTS.DOC_PER_TERM;
  return name + nameBonus + exact + path + signature + doc;
}

function baseScore(work: Work): number {
  const changed = work.changedKinds.length > 0;
  return (
    lexicalScore(work) +
    (changed ? WEIGHTS.CHANGED : 0) +
    (changed && work.nameWords.length > 0 ? WEIGHTS.CHANGED_AND_NAME_MATCH : 0)
  );
}

function focusScore(work: Work): number {
  return (
    (work.focusPaths.length > 0 ? WEIGHTS.FOCUS_PATH_MATCH : 0) +
    (work.focusSymbols.length > 0 ? WEIGHTS.FOCUS_SYMBOL_MATCH : 0)
  );
}

function totalScore(work: Work): number {
  return (
    baseScore(work) +
    focusScore(work) +
    (work.importer !== null ? WEIGHTS.DIRECT_IMPORTER : 0) +
    (work.test !== null ? WEIGHTS.RELATED_TEST : 0)
  );
}

function matchedWords(terms: readonly TaskTerm[], available: ReadonlySet<string>): string[] {
  return terms.filter((term) => available.has(term.stem)).map((term) => term.word);
}

function topLevelName(qualifiedName: string): string {
  return qualifiedName.split(".")[0] ?? qualifiedName;
}

function reasonsFor(work: Work, mode: TaskContextMode): SelectionReason[] {
  const reasons: SelectionReason[] = [];
  const changed = work.changedKinds.length > 0;
  const changedDetail = `changed since baseline (${work.changedKinds.join(", ")})`;

  if (work.nameWords.length > 0) {
    const explicit = work.exactName ? "; named explicitly in the task" : "";
    if (changed) {
      reasons.push({
        code: "EXACT_CHANGED_SYMBOL_MATCH",
        detail: `Symbol name matches task term(s): ${work.nameWords.join(", ")}${explicit}; ${changedDetail}.`,
      });
    } else {
      reasons.push({
        code: "EXACT_SYMBOL_MATCH",
        detail: `Symbol name matches task term(s): ${work.nameWords.join(", ")}${explicit}.`,
      });
    }
  } else if (changed) {
    reasons.push({ code: "CHANGED_SYMBOL", detail: `Symbol ${changedDetail}.` });
  }
  if (work.pathWords.length > 0) {
    reasons.push({ code: "PATH_MATCH", detail: `Path matches task term(s): ${work.pathWords.join(", ")}.` });
  }
  if (work.signatureWords.length > 0) {
    reasons.push({
      code: "SIGNATURE_MATCH",
      detail: `Parameter name(s) match task term(s): ${work.signatureWords.join(", ")}.`,
    });
  }
  if (work.docWords.length > 0) {
    reasons.push({
      code: "DOC_MATCH",
      detail: `Documentation matches task term(s): ${work.docWords.join(", ")}.`,
    });
  }
  if (work.focusPaths.length > 0) {
    reasons.push({
      code: "FOCUS_PATH_MATCH",
      detail: `Path equals or is under focus path ${work.focusPaths.map((p) => JSON.stringify(p)).join(", ")} (+${WEIGHTS.FOCUS_PATH_MATCH}; ranking boost only, not evidence of relevance).`,
    });
  }
  if (work.focusSymbols.length > 0) {
    reasons.push({
      code: "FOCUS_SYMBOL_MATCH",
      detail: `Name or qualified name equals focus symbol ${work.focusSymbols.map((s) => JSON.stringify(s)).join(", ")} (+${WEIGHTS.FOCUS_SYMBOL_MATCH}; ranking boost only, not evidence of relevance).`,
    });
  }
  const anchorWord = mode === "review" ? "changed" : "matched";
  if (work.importer !== null) {
    reasons.push({
      code: "DIRECT_IMPORTER",
      detail: `Imports ${work.importer.target}, which contains ${anchorWord} symbol ${work.importer.symbol} (module-level import only; not evidence of a call).`,
    });
  }
  if (work.test !== null) {
    reasons.push({
      code: "RELATED_TEST",
      detail:
        work.test.via === "direct_import"
          ? `Test file imports ${work.test.target} (direct import), which contains ${anchorWord} symbol ${work.test.symbol}.`
          : `File name matches ${work.test.target} (name-based heuristic; not verified by an import).`,
    });
  }
  return reasons;
}

function compareCandidates(a: SelectedContextCandidate, b: SelectedContextCandidate): number {
  return (
    b.score - a.score ||
    compareStrings(a.path, b.path) ||
    compareStrings(a.symbol ?? "", b.symbol ?? "") ||
    compareStrings(a.id, b.id)
  );
}

export function rankCandidates(input: RankInput): RankResult {
  const { task, mode, current, graph, findings } = input;
  const focusPathList = input.focus?.paths ?? [];
  const focusSymbolList = input.focus?.symbols ?? [];
  const focusPathsFor = (candidatePath: string): string[] =>
    focusPathList.filter((focusPath) => pathMatchesFocus(candidatePath, focusPath));
  const terms = tokenizeTask(task);
  const taskStems = new Set(terms.map((term) => term.stem));
  const explicitWords = identifierWords(task);
  const warnings: string[] = [];
  const omitted: Record<string, number> = {};

  const lineCache = new Map<string, string[]>();
  const linesOf = (file: SnapshotFile): string[] => {
    let lines = lineCache.get(file.path);
    if (lines === undefined) {
      lines = splitLines(file.content);
      lineCache.set(file.path, lines);
    }
    return lines;
  };

  const changedBySymbol = new Map<string, string[]>();
  if (mode === "review") {
    for (const finding of findings) {
      if (finding.symbol !== undefined && CHANGED_KINDS.has(finding.kind)) {
        const key = `${finding.path}\u0000${finding.symbol}`;
        const kinds = changedBySymbol.get(key) ?? [];
        kinds.push(finding.kind);
        changedBySymbol.set(key, kinds);
      }
    }
  }

  // Pass 1: one work item per symbol that is lexically relevant or (in review) changed.
  const works: Work[] = [];
  const worksByFile = new Map<string, Work[]>();
  const addWork = (work: Work): void => {
    works.push(work);
    const list = worksByFile.get(work.path) ?? [];
    list.push(work);
    worksByFile.set(work.path, list);
  };

  for (const file of current.files.values()) {
    if (file.analysis.parseStatus !== "parsed") {
      continue;
    }
    const pathWords = matchedWords(terms, stemSet(file.path));
    const ambiguous = new Set(file.analysis.ambiguousSymbols);
    for (const symbol of file.analysis.symbols) {
      const nameStems = stemSet(symbol.qualifiedName);
      const nameWords = matchedWords(terms, nameStems);
      const lowerName = symbol.name.toLowerCase();
      const lowerQualified = symbol.qualifiedName.toLowerCase();
      const changedKinds = changedBySymbol.get(`${file.path}\u0000${symbol.qualifiedName}`) ?? [];
      const work: Work = {
        id: ambiguous.has(symbol.qualifiedName)
          ? `symbol:${file.path}#${symbol.qualifiedName}@${symbol.range.startLine}`
          : `symbol:${file.path}#${symbol.qualifiedName}`,
        path: file.path,
        file,
        symbol,
        nameWords,
        // Explicit naming only counts when at least one real (non stop-word, multi-character) word of
        // the symbol matched a task term: the bonus must always be explainable by a reason. A symbol
        // such as `a`, `all`, `on` or `v2` therefore never scores just because the task contains it.
        exactName: nameWords.length > 0 && (explicitWords.has(lowerName) || explicitWords.has(lowerQualified)),
        allNameTermsMatched:
          nameStems.size > 0 && Array.from(nameStems).every((stemmed) => taskStems.has(stemmed)),
        pathWords,
        signatureWords: matchedWords(terms, stemSet(symbol.params.join(" "))),
        docWords: matchedWords(terms, stemSet((symbol.doc ?? "").slice(0, 400))),
        changedKinds,
        focusPaths: focusPathsFor(file.path),
        focusSymbols: focusSymbolList.filter(
          (focusSymbol) => focusSymbol === symbol.name || focusSymbol === symbol.qualifiedName,
        ),
        importer: null,
        test: null,
        unknowns: ambiguous.has(symbol.qualifiedName)
          ? ["Symbol name occurs more than once in this file; this is one of several same-named symbols."]
          : [],
      };
      if (lexicalScore(work) > 0 || changedKinds.length > 0 || work.focusSymbols.length > 0) {
        addWork(work);
      }
    }
  }

  // Pass 2: relationships anchored on the best lexically relevant symbol of each file.
  const anchors: Array<{ path: string; symbol: string; top: string; score: number }> = [];
  for (const [filePath, list] of worksByFile) {
    if (isTestFile(filePath)) {
      continue; // tests are labeled as related tests of anchors, never anchors themselves
    }
    const eligible = list.filter(
      (work) => lexicalScore(work) > 0 && (mode === "prepare" || work.changedKinds.length > 0),
    );
    const best = [...eligible].sort(
      (a, b) =>
        baseScore(b) - baseScore(a) ||
        compareStrings(a.symbol?.qualifiedName ?? "", b.symbol?.qualifiedName ?? ""),
    )[0];
    if (best?.symbol) {
      anchors.push({
        path: filePath,
        symbol: best.symbol.qualifiedName,
        top: topLevelName(best.symbol.qualifiedName),
        score: baseScore(best),
      });
    }
  }
  anchors.sort((a, b) => b.score - a.score || compareStrings(a.path, b.path));

  const fileWorkFor = (filePath: string): Work | null => {
    const file = current.files.get(filePath);
    if (file === undefined || file.analysis.parseStatus !== "parsed") {
      return null;
    }
    const work: Work = {
      id: `file:${filePath}`,
      path: filePath,
      file,
      symbol: null,
      nameWords: [],
      exactName: false,
      allNameTermsMatched: false,
      pathWords: matchedWords(terms, stemSet(filePath)),
      signatureWords: [],
      docWords: [],
      changedKinds: [],
      focusPaths: focusPathsFor(filePath),
      focusSymbols: [],
      importer: null,
      test: null,
      unknowns: [],
    };
    addWork(work);
    return work;
  };

  const targetsFor = (relatedPath: string): Work[] => {
    const existing = worksByFile.get(relatedPath);
    if (existing !== undefined && existing.length > 0) {
      return existing;
    }
    const created = fileWorkFor(relatedPath);
    return created === null ? [] : [created];
  };

  const anchorPaths = new Set(anchors.map((anchor) => anchor.path));
  const labeledImporters = new Set<string>();
  for (const anchor of anchors) {
    for (const importer of directImportersOfSymbol(graph, anchor.path, anchor.top)) {
      if (importer === anchor.path || isTestFile(importer) || labeledImporters.has(importer)) {
        continue;
      }
      labeledImporters.add(importer);
      for (const work of targetsFor(importer)) {
        work.importer = { target: anchor.path, symbol: anchor.symbol };
      }
    }
  }

  const symbolOfAnchor = new Map(anchors.map((anchor) => [anchor.path, anchor.symbol]));
  const labeledTests = new Set<string>();
  const related = findRelatedTests(graph, Array.from(anchorPaths).sort(compareStrings), current.files.keys());
  related.sort(
    (a, b) =>
      (a.via === b.via ? 0 : a.via === "direct_import" ? -1 : 1) ||
      compareStrings(a.testPath, b.testPath) ||
      compareStrings(a.targetPath, b.targetPath),
  );
  for (const relation of related) {
    if (labeledTests.has(relation.testPath)) {
      continue;
    }
    labeledTests.add(relation.testPath);
    for (const work of targetsFor(relation.testPath)) {
      work.test = {
        target: relation.targetPath,
        symbol: symbolOfAnchor.get(relation.targetPath) ?? relation.targetPath,
        via: relation.via,
      };
    }
  }

  // Pass 3: finalize candidates.
  const toCandidate = (work: Work): SelectedContextCandidate => {
    const lines = linesOf(work.file);
    const evidence: EvidenceRef =
      work.symbol !== null
        ? buildEvidence({
            snapshot: "current",
            path: work.path,
            lines,
            range: evidenceRangeForSymbol(work.symbol),
          })
        : buildEvidence({
            snapshot: "current",
            path: work.path,
            lines,
            range: fileEvidenceRange(countLines(lines)),
          });
    return {
      id: work.id,
      path: work.path,
      ...(work.symbol !== null ? { symbol: work.symbol.qualifiedName } : {}),
      kind: work.symbol !== null ? work.symbol.kind : "file",
      score: totalScore(work),
      reasons: reasonsFor(work, mode),
      evidence: [evidence],
      unknowns: work.unknowns,
    };
  };

  const lexicalWorks = works.filter((work) => lexicalScore(work) > 0);
  // A focus symbol is an explicit user selection, so it counts as a match; a focus path alone
  // never does (it only boosts candidates that already matched or changed).
  const hasLexicalMatch = lexicalWorks.length > 0 || works.some((work) => work.focusSymbols.length > 0);
  let noMatch = false;
  let candidates: SelectedContextCandidate[];

  if (!hasLexicalMatch && !(terms.length === 0 && mode === "review")) {
    noMatch = true;
    const changedWorks = works.filter((work) => work.changedKinds.length > 0);
    warnings.push(
      mode === "review" && changedWorks.length > 0
        ? `NO_TASK_MATCH: No task term matched any symbol, path, parameter or documentation; showing up to ${FALLBACK_LIMIT} changed symbol(s) as FALLBACK candidates that are not task-relevant.`
        : "NO_TASK_MATCH: No task term matched any symbol, path, parameter or documentation; nothing was selected.",
    );
    const ordered = [...changedWorks].sort(
      (a, b) =>
        compareStrings(a.path, b.path) ||
        (a.symbol?.range.startLine ?? 0) - (b.symbol?.range.startLine ?? 0) ||
        compareStrings(a.id, b.id),
    );
    if (ordered.length > FALLBACK_LIMIT) {
      omitted.FALLBACK_CAP = ordered.length - FALLBACK_LIMIT;
    }
    candidates = ordered.slice(0, FALLBACK_LIMIT).map((work) => ({
      ...toCandidate(work),
      score: WEIGHTS.FALLBACK,
      reasons: [
        {
          code: "FALLBACK" as const,
          detail: "No task terms matched; shown only because this symbol changed since the baseline (not task-relevant).",
        },
      ],
      unknowns: [...work.unknowns, "Selected as a fallback; relevance to the task is unknown."],
    }));
  } else {
    if (terms.length === 0) {
      warnings.push("NO_TASK_TERMS: The task contained no searchable terms; candidates are ranked by changes only.");
    }
    // Invariant (also enforced by the result schema): every candidate carries a reason. The scoring
    // predicates and the reason builder use the same fields, so this should never drop anything; if
    // it ever does, the candidate is omitted and counted rather than failing the whole result.
    const explained = works.map(toCandidate).filter((candidate) => candidate.reasons.length > 0);
    if (explained.length < works.length) {
      omitted.UNEXPLAINED_CANDIDATE = works.length - explained.length;
    }
    candidates = explained;
  }

  candidates.sort(compareCandidates);

  // Drop candidates whose range is contained in a higher-ranked candidate of the same file.
  const keptByPath = new Map<string, SelectedContextCandidate[]>();
  const deduped: SelectedContextCandidate[] = [];
  let overlapping = 0;
  for (const candidate of candidates) {
    const range = candidate.evidence[0]?.range;
    const kept = keptByPath.get(candidate.path) ?? [];
    const contained =
      range !== undefined &&
      kept.some((other) => {
        const otherRange = other.evidence[0]?.range;
        return (
          otherRange !== undefined &&
          otherRange.startLine <= range.startLine &&
          range.endLine <= otherRange.endLine
        );
      });
    if (contained) {
      overlapping += 1;
      continue;
    }
    kept.push(candidate);
    keptByPath.set(candidate.path, kept);
    deduped.push(candidate);
  }
  if (overlapping > 0) {
    omitted.OVERLAPPING_RANGE = overlapping;
  }

  let finalCandidates = deduped;
  if (finalCandidates.length > MAX_CANDIDATES) {
    omitted.CANDIDATE_CAP = finalCandidates.length - MAX_CANDIDATES;
    finalCandidates = finalCandidates.slice(0, MAX_CANDIDATES);
  }

  const scoreBySymbol = new Map<string, number>();
  for (const candidate of candidates) {
    if (candidate.symbol !== undefined) {
      scoreBySymbol.set(`${candidate.path}\u0000${candidate.symbol}`, candidate.score);
    }
  }

  return { candidates: finalCandidates, noMatch, omitted, warnings, scoreBySymbol };
}
