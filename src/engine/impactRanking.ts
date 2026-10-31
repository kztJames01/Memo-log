// Deterministic impact ranking.
//
// The score is a weighted sum of five code-derived factors. Nothing here uses
// wall-clock time, randomness, or free-text generation, so the same inputs
// always produce the same scores and ordering.
import {
  CATEGORY_PRIORITY,
  type Category,
} from "../types/categories.js";
import {
  DEFAULT_IMPACT_WEIGHTS,
  type ImpactWeights,
} from "../types/ranking.js";

export type ChangeStatus = "ADDED" | "MODIFIED" | "REMOVED" | "UNTOUCHED" | "UNKNOWN";

export type ImpactKind = "function" | "class" | "type" | "const" | "default" | "other";

export interface ImpactEntry {
  ref: string;
  category: string;
  tech?: string | undefined;
  simple?: string | undefined;
}

export interface ImpactContext {
  changeType?: ChangeStatus | undefined;
  entriesInFile?: number | undefined;
  maxEntriesInFile?: number | undefined;
  dependentCount?: number | undefined;
  maxDependentCount?: number | undefined;
  kind?: ImpactKind | undefined;
}

export interface ImpactFactors {
  changeSize: number;
  exportChange: number;
  category: number;
  recency: number;
  dependents: number;
}

export interface ImpactScore {
  total: number;
  factors: ImpactFactors;
}

export interface RankedEntry<T extends ImpactEntry = ImpactEntry> {
  entry: T;
  score: ImpactScore;
}

const KIND_WEIGHT: Record<ImpactKind, number> = {
  function: 1,
  class: 1,
  default: 0.8,
  type: 0.7,
  const: 0.5,
  other: 0.3,
};

const CATEGORY_WEIGHT_DIVISOR = 100;
const SCORE_PRECISION = 1_000_000;

export function inferKindFromTech(tech: string | undefined): ImpactKind {
  if (!tech) {
    return "other";
  }

  const lower = tech.toLowerCase();
  if (
    lower.includes("function/method") ||
    lower.includes("function:") ||
    lower.includes("react hook") ||
    lower.includes("event handler")
  ) {
    return "function";
  }
  if (
    lower.includes("class/type") ||
    lower.includes("class/component") ||
    lower.includes("data structure")
  ) {
    return "class";
  }
  if (lower.includes("constant/module") || lower.includes("constant or config")) {
    return "const";
  }
  if (lower.includes("default export")) {
    return "default";
  }
  if (lower.includes("module export")) {
    return "other";
  }

  // Registry-backed labels look like "Authentication & session middleware: `login`".
  const symbol = tech.match(/`([^`]+)`/)?.[1];
  if (!symbol) {
    return "other";
  }
  if (/^[A-Z0-9_]+$/.test(symbol)) {
    return "const";
  }
  if (/^[A-Z]/.test(symbol)) {
    return "class";
  }
  return "function";
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return value >= 1 ? 1 : value;
}

function roundScore(value: number): number {
  return Math.round(value * SCORE_PRECISION) / SCORE_PRECISION;
}

function normalizeWeights(weights?: Partial<ImpactWeights>): ImpactWeights {
  const merged: ImpactWeights = {
    changeSize: weights?.changeSize ?? DEFAULT_IMPACT_WEIGHTS.changeSize,
    exportChange: weights?.exportChange ?? DEFAULT_IMPACT_WEIGHTS.exportChange,
    category: weights?.category ?? DEFAULT_IMPACT_WEIGHTS.category,
    recency: weights?.recency ?? DEFAULT_IMPACT_WEIGHTS.recency,
    dependents: weights?.dependents ?? DEFAULT_IMPACT_WEIGHTS.dependents,
  };
  const total =
    merged.changeSize +
    merged.exportChange +
    merged.category +
    merged.recency +
    merged.dependents;

  if (total <= 0) {
    return {
      changeSize: 0,
      exportChange: 0,
      category: 0,
      recency: 0,
      dependents: 0,
    };
  }

  return {
    changeSize: merged.changeSize / total,
    exportChange: merged.exportChange / total,
    category: merged.category / total,
    recency: merged.recency / total,
    dependents: merged.dependents / total,
  };
}

function categoryFactor(category: string): number {
  const priority = CATEGORY_PRIORITY[category as Category];
  return typeof priority === "number" ? priority / CATEGORY_WEIGHT_DIVISOR : 0;
}

function recencyFactor(changeType: ChangeStatus): number {
  switch (changeType) {
    case "ADDED":
    case "MODIFIED":
      return 1;
    case "UNTOUCHED":
      return 0.2;
    case "REMOVED":
      return 0.1;
    default:
      return 0.5;
  }
}

function exportChangeFactor(kind: ImpactKind, changeType: ChangeStatus): number {
  const base = KIND_WEIGHT[kind];
  if (changeType === "ADDED" || changeType === "MODIFIED") {
    return base;
  }
  if (changeType === "UNTOUCHED") {
    return base * 0.35;
  }
  return base * 0.6;
}

export function scoreEntryImpact(
  entry: ImpactEntry,
  context: ImpactContext = {},
  weights?: Partial<ImpactWeights>,
): ImpactScore {
  const normalizedWeights = normalizeWeights(weights);
  const kind = context.kind ?? inferKindFromTech(entry.tech);
  const changeType = context.changeType ?? "UNKNOWN";

  const maxEntriesInFile = context.maxEntriesInFile ?? 0;
  const changeSize = maxEntriesInFile > 0
    ? clamp01((context.entriesInFile ?? 0) / maxEntriesInFile)
    : 0;

  const maxDependentCount = context.maxDependentCount ?? 0;
  const dependents = maxDependentCount > 0
    ? clamp01((context.dependentCount ?? 0) / maxDependentCount)
    : 0;

  const factors: ImpactFactors = {
    changeSize: roundScore(changeSize),
    exportChange: roundScore(exportChangeFactor(kind, changeType)),
    category: roundScore(categoryFactor(entry.category)),
    recency: roundScore(recencyFactor(changeType)),
    dependents: roundScore(dependents),
  };

  const total = roundScore(
    factors.changeSize * normalizedWeights.changeSize +
    factors.exportChange * normalizedWeights.exportChange +
    factors.category * normalizedWeights.category +
    factors.recency * normalizedWeights.recency +
    factors.dependents * normalizedWeights.dependents,
  );

  return { total, factors };
}

export function rankEntries<T extends ImpactEntry>(
  entries: readonly T[],
  contextForEntry: (entry: T) => ImpactContext,
  weights?: Partial<ImpactWeights>,
): Array<RankedEntry<T>> {
  const ranked = entries.map((entry) => ({
    entry,
    score: scoreEntryImpact(entry, contextForEntry(entry), weights),
  }));

  ranked.sort((a, b) => {
    const byScore = b.score.total - a.score.total;
    if (byScore !== 0) {
      return byScore;
    }

    const byCategory =
      categoryFactor(b.entry.category) - categoryFactor(a.entry.category);
    if (byCategory !== 0) {
      return byCategory;
    }

    const byRef = a.entry.ref.localeCompare(b.entry.ref);
    if (byRef !== 0) {
      return byRef;
    }

    return (a.entry.tech ?? "").localeCompare(b.entry.tech ?? "");
  });

  return ranked;
}
