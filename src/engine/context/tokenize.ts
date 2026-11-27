// Deterministic lexical helpers for task/symbol/path matching. No models, no embeddings.

const STOP_WORDS = new Set([
  "a", "an", "the", "to", "of", "and", "or", "in", "on", "for", "with", "is", "are", "be", "by",
  "at", "from", "as", "it", "its", "this", "that", "these", "those", "all", "any", "do", "does",
  "how", "what", "when", "where", "why", "i", "we", "our", "my", "me", "you", "your", "can",
  "should", "would", "will", "into", "up", "out", "not", "no", "if", "then", "so", "via",
  "about", "over", "under", "between", "since", "also", "just", "please",
  // generic task verbs and nouns that say nothing about which code is relevant
  "review", "inspect", "find", "fix", "change", "changes", "changed", "update", "updated",
  "look", "check", "show", "make", "task", "work", "baseline", "code", "file", "files",
]);

export interface TaskTerm {
  /** Normalized stem used for matching. */
  stem: string;
  /** First original word that produced the stem, for human-readable reasons. */
  word: string;
}

/** Splits camelCase, PascalCase, snake_case, kebab-case and path separators into lowercase words. */
export function splitIdentifier(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([A-Za-z])([0-9])/g, "$1 $2")
    .replace(/([0-9])([A-Za-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.toLowerCase());
}

/**
 * A deliberately small suffix stemmer. It only needs to map the same word family to one
 * key on both the task side and the code side (handlers/handle, rotation/rotate,
 * revocation/revoke). It is symmetric, so over-stemming never creates a one-sided match.
 */
export function stem(word: string): string {
  let w = word;
  if (w.length > 3) {
    if (w.endsWith("ies")) {
      w = `${w.slice(0, -3)}y`;
    } else if (w.endsWith("sses")) {
      w = w.slice(0, -2);
    } else if (w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us") && !w.endsWith("is")) {
      w = w.slice(0, -1);
    }
  }
  if (w.length > 6 && w.endsWith("ing")) {
    w = w.slice(0, -3);
  } else if (w.length > 5 && w.endsWith("ion")) {
    w = w.slice(0, -3);
  } else if (w.length > 4 && w.endsWith("ed")) {
    w = w.slice(0, -2);
  } else if (w.length > 4 && w.endsWith("er")) {
    w = w.slice(0, -2);
  } else if (w.length > 3 && w.endsWith("e")) {
    w = w.slice(0, -1);
  }
  // validation/validate -> valid, revocation/revoke -> revoc (c/k folded)
  if (w.length > 5 && w.endsWith("at")) {
    w = w.slice(0, -2);
  }
  if (w.length > 3 && w.endsWith("k")) {
    w = `${w.slice(0, -1)}c`;
  }
  return w;
}

/** Task terms: identifier-split, stop-word filtered, stemmed, unique, in first-seen order. */
export function tokenizeTask(text: string): TaskTerm[] {
  const seen = new Set<string>();
  const terms: TaskTerm[] = [];
  for (const word of splitIdentifier(text)) {
    if (word.length < 2 || STOP_WORDS.has(word)) {
      continue;
    }
    const stemmed = stem(word);
    if (stemmed.length < 2 || seen.has(stemmed)) {
      continue;
    }
    seen.add(stemmed);
    terms.push({ stem: stemmed, word });
  }
  return terms;
}

/** Stemmed word set for matching code-side text (identifiers, paths, parameters, docs). */
export function stemSet(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of splitIdentifier(text)) {
    if (word.length >= 2 && !STOP_WORDS.has(word)) {
      const stemmed = stem(word);
      if (stemmed.length >= 2) {
        out.add(stemmed);
      }
    }
  }
  return out;
}

/** Whole identifier-like words in the task, lowercased, for exact symbol-name matches. */
export function identifierWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const match of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/g)) {
    out.add(match[0].toLowerCase());
  }
  return out;
}
