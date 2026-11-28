// Security primitives of the read-only MCP layer: approved project roots, typed tool errors, the
// bounded concurrency limiter, and the bearer-token helpers of the HTTP transport.
// Nothing here writes to disk, opens a network connection, or logs a secret.
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { isPathWithinRoot, resolveSecureRoot, SecurityPathError } from "../security/index.js";

/** Stable error codes returned in `structuredContent.error.code` with `isError: true`. */
export type McpErrorCode =
  | "INVALID_ROOT"
  | "BASELINE_NOT_FOUND"
  | "BASELINE_DIGEST_MISMATCH"
  | "BASELINE_INTEGRITY_FAILED"
  | "INVALID_BUDGET"
  | "BUDGET_TOO_SMALL"
  | "INVALID_INPUT"
  | "BUSY"
  | "CANCELLED"
  | "INTERNAL";

/** An error whose code and message are safe to show to the MCP client (no paths, no stacks). */
export class McpToolError extends Error {
  public readonly code: McpErrorCode;

  public constructor(code: McpErrorCode, message: string) {
    super(message);
    this.name = "McpToolError";
    this.code = code;
  }
}

/** Raised while configuring a server (bad root, bad token, unsafe bind). The message is for the operator. */
export class McpStartupError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "McpStartupError";
  }
}

export const MAX_PROJECT_ROOT_LENGTH = 4096;
export const ROOT_PLACEHOLDER = "<project_root>";

function invalidRoot(message: string): McpToolError {
  return new McpToolError("INVALID_ROOT", message);
}

/**
 * Every tool call names a project directory; it must resolve (after following symlinks) inside
 * one of the roots the operator approved at startup. Errors never contain host paths.
 */
export class ApprovedRootGuard {
  public readonly roots: readonly string[];

  private constructor(roots: readonly string[]) {
    this.roots = roots;
  }

  /** Canonicalizes each root with the same checks as the CLI (`resolveSecureRoot`). Defaults to the working directory. */
  public static async create(roots: readonly string[] = [process.cwd()]): Promise<ApprovedRootGuard> {
    if (roots.length === 0) {
      throw new McpStartupError("At least one approved root is required.");
    }
    const canonical: string[] = [];
    for (const root of roots) {
      let resolved: string;
      try {
        resolved = await resolveSecureRoot(root);
      } catch (error) {
        const reason = error instanceof SecurityPathError ? error.message : "unknown error";
        throw new McpStartupError(`Approved root is not usable: ${reason}`);
      }
      if (!canonical.includes(resolved)) {
        canonical.push(resolved);
      }
    }
    return new ApprovedRootGuard(canonical);
  }

  /**
   * Returns the canonical (realpath) directory for `projectRoot`, or the first approved root when it
   * is omitted. Relative values resolve against the first approved root. Rejects `..` segments,
   * null bytes, non-directories, missing paths and anything whose real location is outside every
   * approved root (including escaping symlinks).
   */
  public async resolveProjectRoot(projectRoot?: string): Promise<string> {
    const first = this.roots[0] as string;
    if (projectRoot === undefined) {
      return first;
    }
    if (typeof projectRoot !== "string" || projectRoot.length === 0) {
      throw invalidRoot("project_root must be a non-empty path.");
    }
    if (projectRoot.length > MAX_PROJECT_ROOT_LENGTH) {
      throw invalidRoot(`project_root is too long (max ${MAX_PROJECT_ROOT_LENGTH} characters).`);
    }
    if (projectRoot.includes("\u0000")) {
      throw invalidRoot("project_root must not contain a null byte.");
    }
    if (projectRoot.split(/[\\/]+/).some((segment) => segment === "..")) {
      throw invalidRoot('project_root must not contain ".." segments.');
    }
    const candidate = path.isAbsolute(projectRoot) ? path.resolve(projectRoot) : path.resolve(first, projectRoot);
    let real: string;
    try {
      real = await realpath(candidate);
    } catch {
      throw invalidRoot("project_root does not exist or is not accessible.");
    }
    if (!this.roots.some((root) => isPathWithinRoot(root, real))) {
      throw invalidRoot("project_root is outside the approved roots.");
    }
    let isDirectory = false;
    try {
      isDirectory = (await stat(real)).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      throw invalidRoot("project_root must be a directory.");
    }
    return real;
  }

  /** Replaces approved-root paths in `text` with a placeholder so host paths do not reach the client. */
  public scrub(text: string): string {
    let out = text;
    for (const root of [...this.roots].sort((a, b) => b.length - a.length)) {
      out = out.split(root).join(ROOT_PLACEHOLDER);
    }
    return out;
  }
}

export const MAX_CONCURRENT_ANALYSES = 2;
export const MAX_QUEUED_ANALYSES = 8;

export interface ConcurrencyLimiterOptions {
  maxConcurrent?: number | undefined;
  maxQueue?: number | undefined;
}

interface Waiter {
  start: () => void;
  cancel: (error: McpToolError) => void;
}

/**
 * At most `maxConcurrent` analyses run at once; up to `maxQueue` more wait in FIFO order; beyond
 * that a call fails immediately with BUSY. The core analysis cannot be interrupted, so an aborted
 * call that is already running answers CANCELLED at once but keeps its slot until it finishes.
 */
export class ConcurrencyLimiter {
  private readonly maxConcurrent: number;
  private readonly maxQueue: number;
  private activeCount = 0;
  private readonly waiters: Waiter[] = [];

  public constructor(options: ConcurrencyLimiterOptions = {}) {
    this.maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT_ANALYSES;
    this.maxQueue = options.maxQueue ?? MAX_QUEUED_ANALYSES;
    if (!Number.isInteger(this.maxConcurrent) || this.maxConcurrent < 1) {
      throw new RangeError("maxConcurrent must be a positive integer.");
    }
    if (!Number.isInteger(this.maxQueue) || this.maxQueue < 0) {
      throw new RangeError("maxQueue must be a non-negative integer.");
    }
  }

  public get active(): number {
    return this.activeCount;
  }

  public get queued(): number {
    return this.waiters.length;
  }

  public run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const cancelled = (): McpToolError => new McpToolError("CANCELLED", "The request was cancelled.");
    if (signal?.aborted === true) {
      return Promise.reject(cancelled());
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const settle = (action: () => void): void => {
        if (!settled) {
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          action();
        }
      };
      const waiter: Waiter = {
        start: () => {
          this.activeCount += 1;
          let running: Promise<T>;
          try {
            running = Promise.resolve(task());
          } catch (error) {
            running = Promise.reject(error);
          }
          const release = (): void => {
            this.activeCount -= 1;
            this.drain();
          };
          running.then(
            (value) => {
              release();
              settle(() => resolve(value));
            },
            (error: unknown) => {
              release();
              settle(() => reject(error));
            },
          );
        },
        cancel: (error) => settle(() => reject(error)),
      };
      const onAbort = (): void => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
        }
        settle(() => reject(cancelled()));
      };
      if (this.activeCount < this.maxConcurrent) {
        signal?.addEventListener("abort", onAbort, { once: true });
        waiter.start();
      } else if (this.waiters.length >= this.maxQueue) {
        reject(new McpToolError("BUSY", "The server is busy with other analyses; retry shortly."));
      } else {
        signal?.addEventListener("abort", onAbort, { once: true });
        this.waiters.push(waiter);
      }
    });
  }

  private drain(): void {
    while (this.activeCount < this.maxConcurrent) {
      const next = this.waiters.shift();
      if (next === undefined) {
        return;
      }
      next.start();
    }
  }
}

// ---------------------------------------------------------------------------------------------
// HTTP transport helpers

export const AUTH_TOKEN_ENV = "MEMO_LOG_MCP_TOKEN";
export const MIN_AUTH_TOKEN_LENGTH = 32;
export const MAX_AUTH_TOKEN_LENGTH = 1024;
const MAX_TOKEN_FILE_BYTES = 4096;

/** True for localhost, 127.0.0.0/8 and ::1 (the only hosts that may be served without a token). */
export function isLoopbackHost(host: string): boolean {
  const bare = host.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (bare === "localhost") {
    return true;
  }
  const version = isIP(bare);
  if (version === 4) {
    return bare.split(".")[0] === "127";
  }
  if (version === 6) {
    return bare === "::1" || /^(0{1,4}:){7}0{0,3}1$/.test(bare) || /^::ffff:127\./.test(bare);
  }
  return false;
}

/** Returns the token when it is long enough and header-safe. The message never contains the token. */
export function validateAuthToken(token: string, source: string): string {
  if (token.length < MIN_AUTH_TOKEN_LENGTH) {
    throw new McpStartupError(
      `The auth token from ${source} is too short: it must be at least ${MIN_AUTH_TOKEN_LENGTH} characters (for example 32 random bytes in hex).`,
    );
  }
  if (token.length > MAX_AUTH_TOKEN_LENGTH) {
    throw new McpStartupError(`The auth token from ${source} is too long (max ${MAX_AUTH_TOKEN_LENGTH} characters).`);
  }
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new McpStartupError(`The auth token from ${source} must contain only visible ASCII characters (no spaces or control characters).`);
  }
  return token;
}

export interface LoadAuthTokenOptions {
  env?: NodeJS.ProcessEnv | undefined;
  tokenFile?: string | undefined;
  warn?: ((message: string) => void) | undefined;
}

/**
 * The token comes only from the environment (MEMO_LOG_MCP_TOKEN) or a file; never from a command-line
 * argument, where it would show up in process listings and shell history. A file takes precedence.
 */
export async function loadAuthToken(options: LoadAuthTokenOptions = {}): Promise<string | undefined> {
  const env = options.env ?? process.env;
  if (options.tokenFile !== undefined) {
    let info;
    try {
      info = await stat(options.tokenFile);
    } catch {
      throw new McpStartupError("The auth token file could not be read.");
    }
    if (!info.isFile()) {
      throw new McpStartupError("The auth token file must be a regular file.");
    }
    if (info.size > MAX_TOKEN_FILE_BYTES) {
      throw new McpStartupError("The auth token file is too large.");
    }
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      options.warn?.("Warning: the auth token file is readable by other users; restrict it with chmod 600.");
    }
    let content: string;
    try {
      content = await readFile(options.tokenFile, "utf8");
    } catch {
      throw new McpStartupError("The auth token file could not be read.");
    }
    return validateAuthToken(content.trim(), "--auth-token-file");
  }
  const fromEnv = env[AUTH_TOKEN_ENV];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return validateAuthToken(fromEnv, AUTH_TOKEN_ENV);
  }
  return undefined;
}

/** Extracts the credential of an `Authorization: Bearer <token>` header (scheme is case-insensitive). */
export function parseBearerToken(header: string | undefined): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  const match = /^bearer +(\S+)$/i.exec(header);
  return match?.[1];
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Constant-time comparison. Both values are hashed first so the compared buffers always have the
 * same length and the length of the presented value is not observable through timing.
 */
export function tokenMatches(presented: string | undefined, expected: string): boolean {
  const a = sha256(presented ?? "");
  const b = sha256(expected);
  return timingSafeEqual(a, b) && presented !== undefined;
}
