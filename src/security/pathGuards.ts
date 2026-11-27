import { access, constants, lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";

export class SecurityPathError extends Error {
  public readonly candidatePath: string;

  public constructor(message: string, candidatePath: string) {
    super(message);
    this.name = "SecurityPathError";
    this.candidatePath = candidatePath;
  }
}

export async function resolveSecureRoot(rootPath: string): Promise<string> {
  if (rootPath.includes("\u0000")) {
    throw new SecurityPathError("Root path contains invalid null byte", rootPath);
  }
  const absoluteRoot = path.resolve(rootPath);
  try {
    await access(absoluteRoot, constants.R_OK);
  } catch (error) {
    throw new SecurityPathError(
      `Root path is not readable: ${error instanceof Error ? error.message : "unknown error"}`,
      rootPath,
    );
  }

  const rootLStat = await lstat(absoluteRoot);
  if (rootLStat.isSymbolicLink()) {
    throw new SecurityPathError("Root path must not be a symbolic link", rootPath);
  }

  const realRoot = await realpath(absoluteRoot);
  const rootStats = await stat(realRoot);

  if (!rootStats.isDirectory()) {
    throw new SecurityPathError("Root path must be a directory", rootPath);
  }

  return realRoot;
}

export function normalizeRelativePath(inputPath: string): string {
  if (inputPath.includes("\u0000")) {
    throw new SecurityPathError("Path contains invalid null byte", inputPath);
  }
  const normalized = path.posix
    .normalize(inputPath.replace(/\\/g, "/"))
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");

  return normalized === "." ? "" : normalized;
}

export function isPathWithinRoot(rootRealPath: string, candidatePath: string): boolean {
  const relative = path.relative(rootRealPath, candidatePath);

  if (relative === "") {
    return true;
  }

  return !relative.startsWith("..") && !path.isAbsolute(relative);
}

export function assertPathWithinRoot(rootRealPath: string, candidatePath: string): void {
  if (containsParentTraversal(candidatePath)) {
    throw new SecurityPathError("Path contains parent traversal segment", candidatePath);
  }
  if (!isPathWithinRoot(rootRealPath, candidatePath)) {
    throw new SecurityPathError("Path escapes secure root", candidatePath);
  }
}

export async function resolveAndAssertPath(rootRealPath: string, candidatePath: string): Promise<string> {
  let resolvedPath = candidatePath;
  try {
    const statResult = await lstat(candidatePath);
    if (statResult.isSymbolicLink()) {
      resolvedPath = await realpath(candidatePath);
    }
  } catch (error) {
    throw new SecurityPathError(
      `PATH_RESOLVE_ERROR: ${error instanceof Error ? error.message : "unknown error"}`,
      candidatePath,
    );
  }
  if (containsParentTraversal(resolvedPath)) {
    throw new SecurityPathError("Path contains parent traversal segment", resolvedPath);
  }
  if (!isPathWithinRoot(rootRealPath, resolvedPath)) {
    throw new SecurityPathError("SYMLINK_ESCAPE", resolvedPath);
  }
  return resolvedPath;
}

/**
 * Resolves a path that memo-log is about to write.
 *
 * Writes must not escape the project root, and must not be redirected by a
 * symlink. Lexical containment alone is insufficient: a symlinked `.memo-log`
 * or a symlinked output file would silently redirect the write outside the
 * root. This fails closed instead.
 *
 * The returned path is absolute and lexically contained. Callers still need
 * normal filesystem permissions; this guard prevents static symlink redirection
 * and traversal, not a concurrent rename race.
 */
export async function resolveSafeWritePath(
  rootRealPath: string,
  candidatePath: string,
): Promise<string> {
  if (candidatePath.includes("\u0000")) {
    throw new SecurityPathError("Path contains invalid null byte", candidatePath);
  }
  if (containsParentTraversal(candidatePath)) {
    throw new SecurityPathError("Path contains parent traversal segment", candidatePath);
  }

  const absolutePath = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(rootRealPath, candidatePath);

  assertPathWithinRoot(rootRealPath, absolutePath);

  // Compare resolved ancestors against the real root, so a caller that passes a
  // symlinked ancestor (for example /var on macOS) is not falsely rejected.
  // A missing/unreadable root is never treated as a valid lexical boundary.
  let resolvedRoot: string;
  try {
    resolvedRoot = await realpath(rootRealPath);
  } catch {
    throw new SecurityPathError("Root path is not readable for writes", rootRealPath);
  }

  try {
    const targetStats = await lstat(absolutePath);
    if (targetStats.isSymbolicLink()) {
      throw new SecurityPathError(
        "WRITE_SYMLINK_TARGET: refusing to write through a symbolic link",
        absolutePath,
      );
    }
  } catch (error) {
    if (error instanceof SecurityPathError) {
      throw error;
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw new SecurityPathError(
        `WRITE_TARGET_ERROR: cannot inspect write target (${code ?? "unknown"})`,
        absolutePath,
      );
    }
  }

  let ancestor = path.dirname(absolutePath);
  for (;;) {
    let ancestorStats;
    try {
      ancestorStats = await lstat(ancestor);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new SecurityPathError(
          `WRITE_ANCESTOR_ERROR: cannot inspect write ancestor (${code ?? "unknown"})`,
          ancestor,
        );
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        break;
      }
      ancestor = parent;
      continue;
    }

    if (ancestorStats.isSymbolicLink()) {
      throw new SecurityPathError(
        "WRITE_SYMLINK_ESCAPE: write path traverses a symbolic link",
        ancestor,
      );
    }

    const realAncestor = await realpath(ancestor);
    if (!isPathWithinRoot(resolvedRoot, realAncestor)) {
      throw new SecurityPathError(
        "WRITE_SYMLINK_ESCAPE: write path resolves outside the project root",
        ancestor,
      );
    }
    break;
  }

  return absolutePath;
}

export function toContainedRelativePath(
  rootRealPath: string,
  candidatePath: string
): string {
  assertPathWithinRoot(rootRealPath, candidatePath);
  return normalizeRelativePath(path.relative(rootRealPath, candidatePath));
}

function containsParentTraversal(rawPath: string): boolean {
  const normalized = rawPath.replace(/\\/g, "/");
  return normalized.split("/").some((segment) => segment === "..");
}
