// Versioned cache of structural parse results (`analyzeFileStructure`). It is an optimization
// only: a cached value is exactly what a cold parse returns, and any doubt (corrupt file,
// version mismatch, oversize, symlinked path, mismatching content hash) means a cold parse.
//
// Threat model: the file is NOT a trust boundary. A writer of `.memo-log/` could plant wrong
// analyses for a given content hash; use `--no-cache` or the in-memory cache when that matters.
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { analyzeFileStructure, type AnalyzeFileOptions, type StructuralFileAnalysis } from "../parsers/structural.js";
import { structuralParserVersion } from "../parsers/parserVersions.js";
import type { StructuralParserUsed } from "../parsers/structuralTypes.js";
import { sha256Hex } from "../parsers/structuralUtil.js";
import { detectLang } from "../parsers/types.js";
import { resolveSafeWritePath, resolveSecureRoot } from "../security/index.js";
import { BASELINE_ANALYZER_VERSION } from "../types/baseline.js";

export const STRUCTURAL_CACHE_SCHEMA_VERSION = 1 as const;
export const STRUCTURAL_CACHE_FILE = ".memo-log/structural-cache.json";
export const DEFAULT_STRUCTURAL_CACHE_MAX_ENTRIES = 2000;
export const DEFAULT_STRUCTURAL_CACHE_MAX_BYTES = 25 * 1024 * 1024;
export const DEFAULT_STRUCTURAL_CACHE_MAX_FILE_BYTES = 10 * 1024 * 1024;

export interface StructuralCacheStats {
  hits: number;
  misses: number;
  sets: number;
  evictions: number;
  /** Entries found but discarded because they did not match the content they were keyed by. */
  rejected: number;
  entries: number;
  bytes: number;
}

export interface StructuralCache {
  /**
   * "memory" caches live and die with the process. "disk" caches are read back from a file that
   * anything able to write `.memo-log/` could have altered, so their contents are NOT integrity
   * verified and the context core refuses to use them when a baseline digest is pinned.
   */
  readonly kind: "memory" | "disk";
  /** A deep copy of the stored analysis, or `undefined`. A hit refreshes its LRU position. */
  get(key: string): StructuralFileAnalysis | undefined;
  set(key: string, value: StructuralFileAnalysis): void;
  /** Drops an entry that failed validation and reclassifies the lookup as a miss. */
  markRejected(key: string): void;
  clear(): Promise<void>;
  /** Persists pending changes for caches that have a backing store; a no-op otherwise. Never throws. */
  flush(): Promise<void>;
  stats(): StructuralCacheStats;
}

// ---------------------------------------------------------------------------------------------
// Keys

export interface StructuralCacheKeyParts {
  relPath: string;
  contentHash: string;
  language: string;
  parserUsed: string;
  parserVersion: string;
  analyzerVersion: string;
  cacheSchemaVersion: number;
}

/**
 * sha256 over (contentHash | language | parserUsed | parserVersion | analyzerVersion |
 * cacheSchemaVersion) plus the relative path: the analysis embeds its own path (and, for
 * JS/TS, the extension selects JSX/TypeScript syntax), so identical content at two paths must
 * not share an entry. The components are JSON-encoded, so no component can masquerade as another.
 */
export function buildStructuralCacheKey(parts: StructuralCacheKeyParts): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        parts.contentHash,
        parts.language,
        parts.parserUsed,
        parts.parserVersion,
        parts.analyzerVersion,
        parts.cacheSchemaVersion,
        parts.relPath,
      ]),
      "utf8",
    )
    .digest("hex");
}

function expectedParser(relPath: string, options: AnalyzeFileOptions): { language: string; parserUsed: StructuralParserUsed } | undefined {
  const language = detectLang(relPath);
  if (language === "ts") {
    return { language, parserUsed: "babel" };
  }
  if (language === "py") {
    return { language, parserUsed: options.pythonParser === "regex" ? "python-regex-fallback" : "tree-sitter-python" };
  }
  return undefined;
}

function keyPartsFor(
  relPath: string,
  content: string,
  options: AnalyzeFileOptions,
): (StructuralCacheKeyParts & { parserUsed: StructuralParserUsed }) | undefined {
  const parser = expectedParser(relPath, options);
  if (parser === undefined) {
    return undefined;
  }
  const parserVersion = structuralParserVersion(parser.parserUsed);
  if (parserVersion === undefined) {
    return undefined;
  }
  return {
    relPath,
    contentHash: sha256Hex(content),
    language: parser.language,
    parserUsed: parser.parserUsed,
    parserVersion,
    analyzerVersion: BASELINE_ANALYZER_VERSION,
    cacheSchemaVersion: STRUCTURAL_CACHE_SCHEMA_VERSION,
  };
}

/** The cache key for a file, or `undefined` when it is not cacheable (unsupported or unknown parser version). */
export function structuralCacheKeyFor(
  relPath: string,
  content: string,
  options: AnalyzeFileOptions = {},
): string | undefined {
  const parts = keyPartsFor(relPath, content, options);
  return parts === undefined ? undefined : buildStructuralCacheKey(parts);
}

/**
 * `analyzeFileStructure` through an optional cache. Without a cache it is exactly
 * `analyzeFileStructure`. A result is stored only if the parser that actually produced it is
 * the one the key names (a degraded fallback is never cached under the full parser's key).
 */
export function analyzeFileStructureCached(
  relPath: string,
  content: string,
  options: AnalyzeFileOptions = {},
  cache?: StructuralCache,
): StructuralFileAnalysis {
  if (cache === undefined) {
    return analyzeFileStructure(relPath, content, options);
  }
  const parts = keyPartsFor(relPath, content, options);
  if (parts === undefined) {
    return analyzeFileStructure(relPath, content, options);
  }
  const key = buildStructuralCacheKey(parts);
  const hit = cache.get(key);
  if (hit !== undefined) {
    if (hit.contentHash === parts.contentHash && hit.path === relPath) {
      return hit;
    }
    cache.markRejected(key);
  }
  const fresh = analyzeFileStructure(relPath, content, options);
  if (fresh.parserUsed === parts.parserUsed && fresh.contentHash === parts.contentHash) {
    cache.set(key, fresh);
  }
  return fresh;
}

// ---------------------------------------------------------------------------------------------
// Schema (used to validate everything read back from disk)

const nonNegativeInt = z.number().int().nonnegative();

const RangeSchema = z
  .object({ startLine: nonNegativeInt, endLine: nonNegativeInt, startColumn: nonNegativeInt, endColumn: nonNegativeInt })
  .strict();

const SymbolSchema = z
  .object({
    file: z.string(),
    language: z.enum(["ts", "py"]),
    qualifiedName: z.string(),
    name: z.string(),
    kind: z.enum(["function", "method", "class", "arrow_function", "const"]),
    exported: z.boolean(),
    async: z.boolean(),
    decorators: z.array(z.string()),
    params: z.array(z.string()),
    signature: z.string(),
    range: RangeSchema,
    bodyFingerprint: z.string(),
    calls: z.array(z.object({ callee: z.string(), line: nonNegativeInt, column: nonNegativeInt }).strict()),
    doc: z.string().optional(),
  })
  .strict();

const ImportSchema = z
  .object({
    specifier: z.string(),
    names: z.array(z.string()),
    isRelative: z.boolean(),
    isNamespaceOrAlias: z.boolean(),
    isDynamic: z.boolean(),
    isTypeOnly: z.boolean(),
    line: nonNegativeInt,
  })
  .strict();

const AnalysisSchema = z
  .object({
    path: z.string().min(1),
    language: z.enum(["ts", "py", "other"]),
    contentHash: z.string().regex(/^[0-9a-f]{64}$/),
    parseStatus: z.enum(["parsed", "parse_error", "fallback", "unsupported"]),
    parserUsed: z.enum(["babel", "tree-sitter-python", "python-regex-fallback", "none"]),
    symbols: z.array(SymbolSchema),
    imports: z.array(ImportSchema),
    ambiguousSymbols: z.array(z.string()),
    parseErrors: z.array(z.object({ line: nonNegativeInt, column: nonNegativeInt, message: z.string() }).strict()),
    warnings: z.array(z.string()),
  })
  .strict();

// Compile-time guarantee that what the schema accepts is a StructuralFileAnalysis.
const assertAssignable: (value: z.infer<typeof AnalysisSchema>) => StructuralFileAnalysis = (value) => value;
void assertAssignable;

const FileHeaderSchema = z.looseObject({ cacheSchemaVersion: z.unknown(), analyzerVersion: z.unknown() });

function fileSchema(maxEntries: number) {
  return z
    .object({
      cacheSchemaVersion: z.literal(STRUCTURAL_CACHE_SCHEMA_VERSION),
      analyzerVersion: z.literal(BASELINE_ANALYZER_VERSION),
      entries: z.array(z.object({ key: z.string().regex(/^[0-9a-f]{64}$/), analysis: AnalysisSchema }).strict()).max(maxEntries),
    })
    .strict();
}

// ---------------------------------------------------------------------------------------------
// Memory implementation

export interface MemoryStructuralCacheOptions {
  maxEntries?: number | undefined;
  maxBytes?: number | undefined;
}

interface MemoryEntry {
  value: StructuralFileAnalysis;
  bytes: number;
}

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** Bounded LRU. Never touches the disk. The default for read-only callers such as MCP tools. */
export class MemoryStructuralCache implements StructuralCache {
  public readonly kind = "memory" as const;
  private readonly entries = new Map<string, MemoryEntry>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private sets = 0;
  private evictions = 0;
  private rejected = 0;

  public constructor(options: MemoryStructuralCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_STRUCTURAL_CACHE_MAX_ENTRIES;
    this.maxBytes = options.maxBytes ?? DEFAULT_STRUCTURAL_CACHE_MAX_BYTES;
  }

  public get(key: string): StructuralFileAnalysis | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      this.misses += 1;
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    return structuredClone(entry.value);
  }

  public set(key: string, value: StructuralFileAnalysis): void {
    this.sets += 1;
    this.insert(key, value);
  }

  /** Inserts without counting a `set` (used to load persisted entries). */
  public seed(key: string, value: StructuralFileAnalysis): void {
    this.insert(key, value);
  }

  private insert(key: string, value: StructuralFileAnalysis): void {
    this.remove(key);
    const bytes = serializedBytes(value);
    if (bytes > this.maxBytes) {
      return; // a single entry larger than the whole budget is never stored
    }
    this.entries.set(key, { value: structuredClone(value), bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) {
        break;
      }
      this.remove(oldest.value);
      this.evictions += 1;
    }
  }

  private remove(key: string): void {
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(key);
    }
  }

  public markRejected(key: string): void {
    this.remove(key);
    this.rejected += 1;
    this.hits = Math.max(0, this.hits - 1);
    this.misses += 1;
  }

  /** Entries from least to most recently used, with their serialized sizes. */
  public entriesOldestFirst(): Array<{ key: string; value: StructuralFileAnalysis; bytes: number }> {
    return Array.from(this.entries, ([key, entry]) => ({ key, value: entry.value, bytes: entry.bytes }));
  }

  public clear(): Promise<void> {
    this.entries.clear();
    this.totalBytes = 0;
    return Promise.resolve();
  }

  public flush(): Promise<void> {
    return Promise.resolve();
  }

  public stats(): StructuralCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      sets: this.sets,
      evictions: this.evictions,
      rejected: this.rejected,
      entries: this.entries.size,
      bytes: this.totalBytes,
    };
  }
}

// ---------------------------------------------------------------------------------------------
// Disk implementation

export interface DiskStructuralCacheOptions extends MemoryStructuralCacheOptions {
  maxFileBytes?: number | undefined;
  /**
   * Create `.memo-log/` when it does not exist. Default false: a project that has never been
   * initialized (no baseline, no scan) is left untouched, so read-only commands stay read-only there.
   */
  createDirectory?: boolean | undefined;
}

interface ResolvedDiskOptions extends MemoryStructuralCacheOptions {
  maxFileBytes: number;
  createDirectory: boolean;
}

export type DiskCacheLoadStatus =
  | "cold"
  | "warm"
  | "corrupt"
  | "version_mismatch"
  | "oversize"
  | "not_regular"
  | "disabled";
export type DiskCacheWriteStatus = "idle" | "written" | "unchanged" | "skipped_no_state_dir" | "disabled" | "error";

export interface DiskStructuralCacheStats extends StructuralCacheStats {
  loadStatus: DiskCacheLoadStatus;
  writeStatus: DiskCacheWriteStatus;
}

/**
 * Memory LRU persisted to `.memo-log/structural-cache.json`. Loading is validated and falls
 * back to a cold start on any problem; writing is atomic (temp file + rename), root-contained
 * and refuses symlinked paths. Failures never propagate: the cache is best-effort.
 */
export class DiskStructuralCache implements StructuralCache {
  public readonly kind = "disk" as const;
  private readonly memory: MemoryStructuralCache;
  private dirty = false;
  /** The cache path holds something other than a regular file: never read it, never replace it. */
  private nonRegular = false;
  private loadStatus: DiskCacheLoadStatus = "cold";
  private writeStatus: DiskCacheWriteStatus = "idle";

  private constructor(
    private readonly rootDir: string | undefined,
    private readonly cachePath: string | undefined,
    private readonly options: ResolvedDiskOptions,
  ) {
    this.memory = new MemoryStructuralCache(options);
    if (rootDir === undefined || cachePath === undefined) {
      this.loadStatus = "disabled";
      this.writeStatus = "disabled";
    }
  }

  public static async open(rootDir: string, options: DiskStructuralCacheOptions = {}): Promise<DiskStructuralCache> {
    const resolved: ResolvedDiskOptions = {
      ...options,
      maxFileBytes: options.maxFileBytes ?? DEFAULT_STRUCTURAL_CACHE_MAX_FILE_BYTES,
      createDirectory: options.createDirectory ?? false,
    };
    let root: string | undefined;
    let cachePath: string | undefined;
    try {
      root = await resolveSecureRoot(rootDir);
      cachePath = await resolveSafeWritePath(root, STRUCTURAL_CACHE_FILE);
    } catch {
      root = undefined;
      cachePath = undefined;
    }
    const cache = new DiskStructuralCache(root, cachePath, resolved);
    if (cachePath !== undefined) {
      await cache.load(cachePath);
    }
    return cache;
  }

  private async load(cachePath: string): Promise<void> {
    // lstat first so a non-regular file (FIFO, directory, device, symlink) is rejected without
    // ever being opened: opening a FIFO for reading blocks until a writer appears.
    let lstats;
    try {
      lstats = await fsp.lstat(cachePath);
    } catch {
      return; // missing (or unreadable): cold start
    }
    if (!lstats.isFile()) {
      this.markNotRegular();
      return;
    }
    // Close the lstat-to-open gap: O_NOFOLLOW refuses a symlink swapped in after the lstat,
    // O_NONBLOCK keeps the open from blocking on a FIFO swapped in after it, and the type and
    // size are re-checked on the opened descriptor, which is also the one that is read.
    let text: string;
    let handle;
    try {
      handle = await fsp.open(cachePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    } catch {
      this.markNotRegular();
      return;
    }
    try {
      const opened = await handle.stat();
      if (!opened.isFile()) {
        this.markNotRegular();
        return;
      }
      if (opened.size > this.options.maxFileBytes) {
        this.loadStatus = "oversize";
        return;
      }
      text = await handle.readFile({ encoding: "utf8" });
    } catch {
      this.loadStatus = "corrupt";
      return;
    } finally {
      await handle.close().catch(() => undefined);
    }
    if (Buffer.byteLength(text, "utf8") > this.options.maxFileBytes) {
      this.loadStatus = "oversize";
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      this.loadStatus = "corrupt";
      return;
    }
    const header = FileHeaderSchema.safeParse(parsedJson);
    if (!header.success) {
      this.loadStatus = "corrupt";
      return;
    }
    if (
      header.data.cacheSchemaVersion !== STRUCTURAL_CACHE_SCHEMA_VERSION ||
      header.data.analyzerVersion !== BASELINE_ANALYZER_VERSION
    ) {
      this.loadStatus = "version_mismatch";
      return;
    }
    const parsed = fileSchema(this.options.maxEntries ?? DEFAULT_STRUCTURAL_CACHE_MAX_ENTRIES).safeParse(parsedJson);
    if (!parsed.success) {
      this.loadStatus = "corrupt";
      return;
    }
    for (const entry of parsed.data.entries) {
      this.memory.seed(entry.key, entry.analysis);
    }
    this.loadStatus = "warm";
  }

  private markNotRegular(): void {
    this.loadStatus = "not_regular";
    this.nonRegular = true;
  }

  public get(key: string): StructuralFileAnalysis | undefined {
    return this.memory.get(key);
  }

  public set(key: string, value: StructuralFileAnalysis): void {
    this.memory.set(key, value);
    this.dirty = true;
  }

  public markRejected(key: string): void {
    this.memory.markRejected(key);
    this.dirty = true;
  }

  public async clear(): Promise<void> {
    await this.memory.clear();
    this.dirty = false;
    if (this.cachePath !== undefined && (await this.isRegularFileOrMissing(this.cachePath))) {
      await fsp.rm(this.cachePath, { force: true }).catch(() => undefined);
    }
  }

  private async isRegularFileOrMissing(target: string): Promise<boolean> {
    try {
      return (await fsp.lstat(target)).isFile();
    } catch {
      return true;
    }
  }

  public async flush(): Promise<void> {
    if (this.rootDir === undefined || this.cachePath === undefined || this.nonRegular) {
      this.writeStatus = "disabled";
      return;
    }
    if (!this.dirty) {
      this.writeStatus = "unchanged";
      return;
    }
    try {
      const stateDir = path.dirname(this.cachePath);
      const stateDirExists = await fsp
        .lstat(stateDir)
        .then(() => true)
        .catch(() => false);
      if (!stateDirExists) {
        if (!this.options.createDirectory) {
          this.writeStatus = "skipped_no_state_dir";
          return;
        }
        await fsp.mkdir(stateDir, { recursive: true });
      }
      const payload = this.serialize();
      if (payload === undefined) {
        this.writeStatus = "error";
        return;
      }
      // Re-validate immediately before writing: the state directory may have changed since open.
      const target = await resolveSafeWritePath(this.rootDir, STRUCTURAL_CACHE_FILE);
      if (!(await this.isRegularFileOrMissing(target))) {
        this.nonRegular = true;
        this.writeStatus = "disabled";
        return;
      }
      const tmp = await resolveSafeWritePath(this.rootDir, `.memo-log/.structural-cache.${randomUUID()}.tmp`);
      try {
        await fsp.writeFile(tmp, payload, { encoding: "utf8", flag: "wx" });
        await fsp.rename(tmp, target);
      } catch (error) {
        await fsp.rm(tmp, { force: true }).catch(() => undefined);
        throw error;
      }
      this.dirty = false;
      this.writeStatus = "written";
    } catch {
      this.writeStatus = this.writeStatus === "idle" || this.writeStatus === "unchanged" ? "disabled" : "error";
    }
  }

  /** Newest entries first until the file budget is used, written oldest to newest. */
  private serialize(): string | undefined {
    const header = `{"cacheSchemaVersion":${STRUCTURAL_CACHE_SCHEMA_VERSION},"analyzerVersion":${JSON.stringify(BASELINE_ANALYZER_VERSION)},"entries":[`;
    const footer = "]}";
    let budget = this.options.maxFileBytes - Buffer.byteLength(header + footer, "utf8");
    const chosen: string[] = [];
    const newestFirst = this.memory.entriesOldestFirst().reverse();
    for (const entry of newestFirst) {
      const text = JSON.stringify({ key: entry.key, analysis: entry.value });
      const cost = Buffer.byteLength(text, "utf8") + (chosen.length > 0 ? 1 : 0);
      if (cost > budget) {
        break;
      }
      budget -= cost;
      chosen.push(text);
    }
    const payload = header + chosen.reverse().join(",") + footer;
    return Buffer.byteLength(payload, "utf8") <= this.options.maxFileBytes ? payload : undefined;
  }

  public stats(): DiskStructuralCacheStats {
    return { ...this.memory.stats(), loadStatus: this.loadStatus, writeStatus: this.writeStatus };
  }
}
