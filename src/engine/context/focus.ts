// Validation and normalization of the optional focus hints (`focusPaths`, `focusSymbols`).
// Focus only boosts ranking; this module only decides what counts as a well-formed hint.
import { normalizeRelativePath } from "../../security/index.js";
import { CliError, ExitCode } from "../errors.js";
import { sortStrings } from "./util.js";

export const MAX_FOCUS_ENTRIES = 20;
export const MAX_FOCUS_PATH_LENGTH = 300;
export const MAX_FOCUS_SYMBOL_LENGTH = 200;

export interface FocusInput {
  focusPaths?: readonly string[] | undefined;
  focusSymbols?: readonly string[] | undefined;
}

export interface NormalizedFocus {
  /** POSIX paths relative to the project root, no leading `./`, no trailing `/`, sorted, unique. */
  paths: string[];
  /** Exact symbol names or qualified names, sorted, unique. */
  symbols: string[];
}

function fail(message: string): never {
  throw new CliError(message, ExitCode.ConfigError);
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function normalizeFocusPath(raw: unknown): string {
  if (typeof raw !== "string") {
    return fail("focusPaths entries must be strings.");
  }
  if (raw.includes("\u0000")) {
    return fail("A focus path must not contain a null byte.");
  }
  if (raw.length === 0 || raw.trim().length === 0) {
    return fail("A focus path must not be empty.");
  }
  if (raw.length > MAX_FOCUS_PATH_LENGTH) {
    return fail(`A focus path is too long (max ${MAX_FOCUS_PATH_LENGTH} characters).`);
  }
  const slashed = raw.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) {
    return fail(`A focus path must be relative to the project root: ${JSON.stringify(raw)}.`);
  }
  if (slashed.split("/").some((segment) => segment === "..")) {
    return fail(`A focus path must not contain "..": ${JSON.stringify(raw)}.`);
  }
  const normalized = normalizeRelativePath(slashed).replace(/\/+$/, "");
  if (normalized.length === 0) {
    return fail(`A focus path must name a file or directory inside the project: ${JSON.stringify(raw)}.`);
  }
  return normalized;
}

function normalizeFocusSymbol(raw: unknown): string {
  if (typeof raw !== "string") {
    return fail("focusSymbols entries must be strings.");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return fail("A focus symbol must not be empty.");
  }
  if (trimmed.length > MAX_FOCUS_SYMBOL_LENGTH) {
    return fail(`A focus symbol is too long (max ${MAX_FOCUS_SYMBOL_LENGTH} characters).`);
  }
  if (CONTROL_CHARACTERS.test(trimmed)) {
    return fail("A focus symbol must not contain control characters.");
  }
  return trimmed;
}

/** Throws a ConfigError for malformed hints; otherwise returns canonical, sorted, unique lists. */
export function normalizeFocus(input: FocusInput): NormalizedFocus {
  const rawPaths = input.focusPaths ?? [];
  const rawSymbols = input.focusSymbols ?? [];
  if (rawPaths.length > MAX_FOCUS_ENTRIES) {
    fail(`Too many focus paths (max ${MAX_FOCUS_ENTRIES}).`);
  }
  if (rawSymbols.length > MAX_FOCUS_ENTRIES) {
    fail(`Too many focus symbols (max ${MAX_FOCUS_ENTRIES}).`);
  }
  return {
    paths: sortStrings(new Set(rawPaths.map(normalizeFocusPath))),
    symbols: sortStrings(new Set(rawSymbols.map(normalizeFocusSymbol))),
  };
}

/** A path is covered by a focus path when it is that file or lives under that directory. */
export function pathMatchesFocus(candidatePath: string, focusPath: string): boolean {
  return candidatePath === focusPath || candidatePath.startsWith(`${focusPath}/`);
}
