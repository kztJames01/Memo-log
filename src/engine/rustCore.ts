// Optional Rust analysis core.
//
// The Rust binary is a pure stdin/stdout JSON process: no network, no shell,
// no environment-derived behavior. It is discovered only when explicitly
// enabled (env var or config), so the TypeScript pipeline stays deterministic
// in tests and on machines without a Rust toolchain.
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

import { CliError, ExitCode } from "./errors.js";
import {
  detectBreakingChanges as detectBreakingChangesFallback,
  type BreakingChange,
  type StateV2,
} from "./diff.js";
import type { AstExtract } from "../types/scan.js";
import type { RustCoreMode } from "../types/config.js";
import type { ImpactWeights } from "../types/ranking.js";

export const RUST_CORE_BINARY = "memolog-core";
export const RUST_CORE_TIMEOUT_MS = 30_000;

/** Engine that actually produced a result. `rust` always means the binary ran. */
export type AnalysisEngine = "ts" | "rust";

export function rustCoreBinaryName(): string {
  return process.platform === "win32" ? `${RUST_CORE_BINARY}.exe` : RUST_CORE_BINARY;
}

export const WalkFileSchema = z
  .object({
    path: z.string().min(1),
    size: z.number().int().nonnegative(),
    hash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  })
  .strict();

export const WalkOutputSchema = z
  .object({
    root: z.string(),
    files: z.array(WalkFileSchema),
    warnings: z.array(z.string()),
  })
  .strict();

export const RustStructuralChangeSchema = z
  .object({
    path: z.string().min(1),
    changeType: z.enum(["ADDED", "MODIFIED", "REMOVED"]),
    exportsAdded: z.array(z.string()),
    exportsRemoved: z.array(z.string()),
    signaturesChanged: z.array(z.string()),
    kindsChanged: z.array(z.string()),
  })
  .strict();

export const RustBreakingChangeSchema = z
  .object({
    path: z.string().min(1),
    kind: z.enum([
      "EXPORT_REMOVED",
      "EXPORT_KIND_CHANGED",
      "SIGNATURE_CHANGED",
      "FILE_REMOVED",
    ]),
    exportName: z.string().min(1).optional(),
    previous: z.string().optional(),
    current: z.string().optional(),
    line: z.number().int().nonnegative().optional(),
  })
  .strict();

export const RustStructuralDiffOutputSchema = z
  .object({
    changes: z.array(RustStructuralChangeSchema),
    breakingChanges: z.array(RustBreakingChangeSchema),
  })
  .strict();

export const RustRankedEntrySchema = z
  .object({
    ref: z.string().min(1),
    score: z.number().min(0).max(1),
    category: z.string().min(1),
  })
  .strict();

export const RustRankOutputSchema = z
  .object({
    ranked: z.array(RustRankedEntrySchema),
  })
  .strict();

export type WalkFile = z.infer<typeof WalkFileSchema>;
export type WalkOutput = z.infer<typeof WalkOutputSchema>;
export type RustStructuralDiffOutput = z.infer<typeof RustStructuralDiffOutputSchema>;
export type RustRankOutput = z.infer<typeof RustRankOutputSchema>;

export interface RustCoreOptions {
  mode?: RustCoreMode | undefined;
  cwd?: string | undefined;
  timeoutMs?: number | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

export interface WalkRequest {
  root: string;
  excludes?: string[];
  maxDepth?: number;
  maxFileSizeBytes?: number;
  hash?: boolean;
}

export interface RustRankEntry {
  ref: string;
  category: string;
  kind?: string;
  changeType?: string;
  entriesInFile?: number;
  maxEntriesInFile?: number;
  dependentCount?: number;
  maxDependentCount?: number;
}

function isExecutableFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveCandidate(candidate: string, cwd: string): string {
  return isAbsolute(candidate) ? candidate : resolve(cwd, candidate);
}

/**
 * Locate the Rust binary without guessing.
 *
 * Search order:
 * 1. `MEMO_LOG_RUST_CORE` (explicit path; highest priority)
 * 2. `MEMO_LOG_RUST_CORE_PATH` directories (PATH-like, explicit opt-in)
 * 3. Development builds under `<cwd>/rust/target/{release,debug}` only when
 *    `MEMO_LOG_RUST_CORE_DEV=1`.
 */
export function findRustCoreBinary(options: RustCoreOptions = {}): string | null {
  const mode = options.mode ?? "auto";
  if (mode === "off") {
    return null;
  }

  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;

  const explicit = env.MEMO_LOG_RUST_CORE;
  if (explicit !== undefined && explicit.trim().length > 0) {
    const candidate = resolveCandidate(explicit.trim(), cwd);
    return isExecutableFile(candidate) ? candidate : null;
  }

  const searchPath = env.MEMO_LOG_RUST_CORE_PATH;
  if (searchPath !== undefined && searchPath.trim().length > 0) {
    for (const directory of searchPath.split(delimiter)) {
      if (directory.trim().length === 0) {
        continue;
      }
      const candidate = join(directory.trim(), rustCoreBinaryName());
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  if (env.MEMO_LOG_RUST_CORE_DEV === "1") {
    for (const profile of ["release", "debug"] as const) {
      const candidate = join(cwd, "rust", "target", profile, rustCoreBinaryName());
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

export interface RustCoreInfo {
  mode: RustCoreMode;
  available: boolean;
  binary?: string | undefined;
}

export function getRustCoreInfo(options: RustCoreOptions = {}): RustCoreInfo {
  const mode = options.mode ?? "auto";
  const binary = findRustCoreBinary(options);
  return {
    mode,
    available: binary !== null,
    ...(binary !== null ? { binary } : {}),
  };
}

function requiredBinary(options: RustCoreOptions): string {
  const binary = findRustCoreBinary(options);
  if (binary === null) {
    throw new CliError(
      "Rust core is required (rustCore: \"required\") but no memolog-core binary was found. " +
        "Set MEMO_LOG_RUST_CORE to its path or run `cargo build --release` in rust/.",
      ExitCode.ConfigError,
    );
  }
  return binary;
}

/**
 * Run one JSON request. In `auto` mode a missing/failing binary returns null so
 * the caller can fall back to the TypeScript implementation. In `required`
 * mode every failure is fatal.
 */
export function runRustCore<T>(
  request: Record<string, unknown>,
  schema: z.ZodType<T>,
  options: RustCoreOptions = {},
): T | null {
  const mode = options.mode ?? "auto";
  if (mode === "off") {
    return null;
  }

  const binary = mode === "required" ? requiredBinary(options) : findRustCoreBinary(options);
  if (binary === null) {
    return null;
  }

  const result = spawnSync(binary, [], {
    input: JSON.stringify(request),
    encoding: "utf8",
    timeout: options.timeoutMs ?? RUST_CORE_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });

  const fail = (message: string): null => {
    if (mode === "required") {
      throw new CliError(`Rust core failed: ${message}`, ExitCode.RuntimeError);
    }
    return null;
  };

  if (result.error) {
    return fail(result.error.message);
  }
  if (result.status !== 0) {
    const stderr = (result.stderr ?? "").trim();
    return fail(stderr.length > 0 ? stderr : `exit code ${String(result.status)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    return fail(`invalid JSON output (${error instanceof Error ? error.message : String(error)})`);
  }

  if (
    parsed !== null &&
    typeof parsed === "object" &&
    typeof (parsed as { error?: unknown }).error === "string"
  ) {
    return fail((parsed as { error: string }).error);
  }

  const validated = schema.safeParse(parsed);
  if (!validated.success) {
    return fail(`schema mismatch (${validated.error.message})`);
  }
  return validated.data;
}

export function rustWalk(
  request: WalkRequest,
  options: RustCoreOptions = {},
): WalkOutput | null {
  return runRustCore(
    {
      op: "walk",
      root: request.root,
      excludes: request.excludes ?? [],
      maxDepth: request.maxDepth ?? 64,
      maxFileSizeBytes: request.maxFileSizeBytes ?? 2 * 1024 * 1024,
      hash: request.hash ?? false,
    },
    WalkOutputSchema,
    options,
  );
}

function buildStructuralDiffRequest(
  previousState: StateV2 | null,
  extracts: readonly AstExtract[],
): Record<string, unknown> {
  const previousFiles: Record<string, { exports: Record<string, unknown> }> = {};
  if (previousState !== null) {
    for (const [path, file] of Object.entries(previousState.files)) {
      const exports: Record<string, unknown> = {};
      for (const [name, state] of Object.entries(file.exports ?? {})) {
        exports[name] = {
          kind: state.kind,
          ...(state.line !== undefined ? { line: state.line } : {}),
          ...(state.signature !== undefined ? { signature: state.signature } : {}),
        };
      }
      previousFiles[path] = { exports };
    }
  }

  return {
    op: "structural_diff",
    previous: { files: previousFiles },
    current: extracts.map((extract) => ({
      file: extract.file.replace(/\\/g, "/"),
      exports: extract.exports.map((exp) => ({
        name: exp.name,
        kind: exp.kind,
        ...(exp.line !== undefined ? { line: exp.line } : {}),
        ...(exp.signature !== undefined ? { signature: exp.signature } : {}),
      })),
    })),
  };
}

export function rustStructuralDiff(
  previousState: StateV2 | null,
  extracts: readonly AstExtract[],
  options: RustCoreOptions = {},
): RustStructuralDiffOutput | null {
  return runRustCore(
    buildStructuralDiffRequest(previousState, extracts),
    RustStructuralDiffOutputSchema,
    options,
  );
}

export function rustRank(
  entries: readonly RustRankEntry[],
  weights?: Partial<ImpactWeights> | undefined,
  options: RustCoreOptions = {},
): RustRankOutput | null {
  return runRustCore(
    {
      op: "rank",
      entries: entries.map((entry) => ({
        ref: entry.ref,
        category: entry.category,
        ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
        ...(entry.changeType !== undefined ? { changeType: entry.changeType } : {}),
        ...(entry.entriesInFile !== undefined ? { entriesInFile: entry.entriesInFile } : {}),
        ...(entry.maxEntriesInFile !== undefined
          ? { maxEntriesInFile: entry.maxEntriesInFile }
          : {}),
        ...(entry.dependentCount !== undefined ? { dependentCount: entry.dependentCount } : {}),
        ...(entry.maxDependentCount !== undefined
          ? { maxDependentCount: entry.maxDependentCount }
          : {}),
      })),
      ...(weights !== undefined ? { weights } : {}),
    },
    RustRankOutputSchema,
    options,
  );
}

function toBreakingChange(change: z.infer<typeof RustBreakingChangeSchema>): BreakingChange {
  return {
    path: change.path,
    kind: change.kind,
    ...(change.exportName !== undefined ? { exportName: change.exportName } : {}),
    ...(change.previous !== undefined ? { previous: change.previous } : {}),
    ...(change.current !== undefined ? { current: change.current } : {}),
    ...(change.line !== undefined ? { line: change.line } : {}),
  };
}

export interface BreakingChangesResult {
  /** `rust` only when the Rust binary returned a validated result. */
  engine: AnalysisEngine;
  changes: BreakingChange[];
}

/**
 * Prefer the Rust structural diff when available, otherwise use the TypeScript
 * implementation. Both consume the same persisted state shape, so switching
 * engines cannot change what facts are considered.
 */
export function detectBreakingChangesWithEngine(
  previousState: StateV2 | null,
  extracts: readonly AstExtract[],
  options: RustCoreOptions = {},
): BreakingChangesResult {
  const output = rustStructuralDiff(previousState, extracts, options);
  if (output === null) {
    return { engine: "ts", changes: detectBreakingChangesFallback(previousState, extracts) };
  }
  return { engine: "rust", changes: output.breakingChanges.map(toBreakingChange) };
}

export function detectBreakingChangesWithRust(
  previousState: StateV2 | null,
  extracts: readonly AstExtract[],
  options: RustCoreOptions = {},
): BreakingChange[] {
  return detectBreakingChangesWithEngine(previousState, extracts, options).changes;
}

/**
 * Engine that would handle the next structural diff call. This is a discovery
 * check only; `detectBreakingChangesWithEngine` reports what actually ran.
 */
export function resolveAnalysisEngine(options: RustCoreOptions = {}): AnalysisEngine {
  return findRustCoreBinary(options) === null ? "ts" : "rust";
}

export interface RustFileStateParity {
  path: string;
  size: number;
  hash?: string | undefined;
}

/**
 * Map a Rust walk result onto the subset of FileState data used by the state
 * writer. Only files already present in the scan are considered; the walk is a
 * verification pass, not an alternate scanner.
 */
export function rustWalkHashes(
  rootDir: string,
  options: RustCoreOptions = {},
): Map<string, RustFileStateParity> | null {
  const output = rustWalk(
    {
      root: rootDir,
      maxDepth: 64,
      maxFileSizeBytes: 2 * 1024 * 1024,
      hash: true,
    },
    options,
  );
  if (output === null) {
    return null;
  }

  const map = new Map<string, RustFileStateParity>();
  for (const file of output.files) {
    map.set(file.path, {
      path: file.path,
      size: file.size,
      ...(file.hash !== undefined ? { hash: file.hash } : {}),
    });
  }
  return map;
}
