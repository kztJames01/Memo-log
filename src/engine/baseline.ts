import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { detectLang } from "../parsers/types.js";
import {
  assertPathWithinRoot,
  normalizeRelativePath,
  resolveSafeWritePath,
  resolveSecureRoot,
  walkDirectory,
} from "../security/index.js";
import { buildManifestSizeMap, safeReadFile } from "../security/safeRead.js";
import type { TraversalWarning } from "../security/types.js";
import {
  BASELINES_SUBDIR,
  BASELINE_ANALYZER_VERSION,
  BASELINE_BLOBS_SUBDIR,
  BASELINE_MANIFEST_FILE,
  BASELINE_NAME_REGEX,
  BASELINE_SCHEMA_VERSION,
  BaselineManifestV1Schema,
  DEFAULT_MAX_BASELINE_TOTAL_BYTES,
  SHA256_HEX_REGEX,
  type BaselineFileRecord,
  type BaselineManifestV1,
  type BaselineSkippedReason,
  type BaselineSkippedRecord,
  type BaselineSummary,
} from "../types/baseline.js";
import type { AiMemoryConfig } from "../types/config.js";
import { loadEffectiveConfig } from "./config.js";
import { STATE_DIR } from "./diff.js";
import { CliError, ExitCode } from "./errors.js";

export interface CreateBaselineOptions {
  targetDir: string;
  name: string;
  replace?: boolean | undefined;
  config?: string | undefined;
  maxTotalBytes?: number | undefined;
}

export interface CreateBaselineResult {
  rootDir: string;
  baselineDir: string;
  manifestPath: string;
  manifest: BaselineManifestV1;
  replaced: boolean;
}

export interface LoadBaselineOptions {
  verifyBlobs?: boolean | undefined;
}

export interface LoadedBaseline {
  rootDir: string;
  baselineDir: string;
  manifestPath: string;
  manifest: BaselineManifestV1;
}

export interface VerifiedBaseline {
  name: string;
  manifestDigest: string;
  expectedDigest?: string;
  verified: boolean;
}

export const GENERATED_ARTIFACT_EXCLUDES = [
  STATE_DIR,
  "MEMO_LOG.md",
  "MEMO_LOG.json",
  "MEMO_LOG_CONTEXT.json",
  "MEMO_LOG_CONFLICTS.md",
  "MEMO_LOG_INFERENCE.md",
  "AI_MEMORY.md",
  "AI_MEMORY.json",
] as const;

export function validateBaselineName(name: string): string {
  if (typeof name !== "string" || !BASELINE_NAME_REGEX.test(name) || name.includes("..")) {
    throw new CliError(
      `Invalid baseline name "${name}". Baseline names must be 1-64 characters, start with an ASCII letter or digit, and contain only letters, digits, '.', '_', or '-'.`,
      ExitCode.ConfigError,
    );
  }
  return name;
}

function computeSha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function computeConfigDigest(config: AiMemoryConfig): string {
  const canonical = JSON.stringify({
    languages: [...config.languages].sort(),
    exclude: [...config.exclude].sort(),
    maxDepth: config.maxDepth,
    maxFileSizeBytes: config.maxFileSizeBytes ?? 2097152,
    filter: config.filter ?? "logic",
    trackTypes: config.trackTypes ?? false,
  });
  return computeSha256(canonical);
}

function computeManifestDigest(
  payload: Omit<BaselineManifestV1, "manifestDigest">,
): string {
  return computeSha256(JSON.stringify(payload));
}

function getBaselinesRootDir(rootDir: string): string {
  const dir = path.join(rootDir, STATE_DIR, BASELINES_SUBDIR);
  assertPathWithinRoot(rootDir, dir);
  return dir;
}

function getBaselineDir(rootDir: string, validatedName: string): string {
  const baselinesRoot = getBaselinesRootDir(rootDir);
  const dir = path.join(baselinesRoot, validatedName);
  assertPathWithinRoot(rootDir, dir);
  return dir;
}

function mapWarningToSkipped(warning: TraversalWarning): BaselineSkippedRecord | null {
  if (!warning.relativePath) {
    return null;
  }
  const normalizedPath = normalizeRelativePath(warning.relativePath);
  if (!normalizedPath) {
    return null;
  }

  let reason: BaselineSkippedReason | null = null;
  switch (warning.code) {
    case "SKIPPED_LARGE_FILE":
      reason = "OVERSIZE";
      break;
    case "SYMLINK_ESCAPE":
      reason = "SYMLINK_ESCAPE";
      break;
    case "PATH_TRAVERSAL":
      reason = "PATH_TRAVERSAL";
      break;
    case "PERMISSION_DENIED":
      reason = "PERMISSION_DENIED";
      break;
    case "FS_ERROR":
      reason = "FS_ERROR";
      break;
    default:
      reason = null;
  }

  if (!reason) {
    return null;
  }

  return {
    path: normalizedPath,
    reason,
    detail: warning.message,
  };
}

export async function createBaseline(
  options: CreateBaselineOptions,
): Promise<CreateBaselineResult> {
  const validatedName = validateBaselineName(options.name);
  const rootDir = await resolveSecureRoot(options.targetDir);
  const effective = loadEffectiveConfig({
    targetDir: rootDir,
    ...(options.config !== undefined ? { config: options.config } : {}),
  });
  const config = effective.config;

  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_BASELINE_TOTAL_BYTES;
  if (!Number.isInteger(maxTotalBytes) || maxTotalBytes <= 0) {
    throw new CliError("maxTotalBytes must be a positive integer", ExitCode.ConfigError);
  }

  const baselinesRoot = await resolveSafeWritePath(
    rootDir,
    path.join(STATE_DIR, BASELINES_SUBDIR),
  );
  const targetBaselineDir = await resolveSafeWritePath(
    rootDir,
    path.join(STATE_DIR, BASELINES_SUBDIR, validatedName),
  );
  const replace = Boolean(options.replace);
  const alreadyExists = existsSync(targetBaselineDir);

  if (alreadyExists && !replace) {
    throw new CliError(
      `Baseline "${validatedName}" already exists. Pass --replace to overwrite it explicitly, or choose a different --name.`,
      ExitCode.ConfigError,
    );
  }

  const runtimeExcludes = Array.from(
    new Set([...config.exclude, ...GENERATED_ARTIFACT_EXCLUDES]),
  ).sort((a, b) => a.localeCompare(b));

  const maxFileSizeBytes = config.maxFileSizeBytes ?? 2097152;
  const maxDepth = config.maxDepth;
  const timeoutMs = config.timeoutMs ?? 30000;

  const walkManifest = await walkDirectory({
    rootPath: rootDir,
    excludes: runtimeExcludes,
    maxDepth,
    timeoutMs,
    maxFileSizeBytes,
  });

  const sizeMap = buildManifestSizeMap(walkManifest.entries);
  const skippedMap = new Map<string, BaselineSkippedRecord>();
  for (const w of walkManifest.structuredWarnings) {
    const skipped = mapWarningToSkipped(w);
    if (skipped) {
      skippedMap.set(`${skipped.path}:${skipped.reason}`, skipped);
    }
  }

  await fsp.mkdir(baselinesRoot, { recursive: true });
  const stagingId = randomUUID();
  const stagingDir = await resolveSafeWritePath(
    rootDir,
    path.join(baselinesRoot, `.tmp-${validatedName}-${stagingId}`),
  );
  const stagingBlobsDir = path.join(stagingDir, BASELINE_BLOBS_SUBDIR);

  const files: BaselineFileRecord[] = [];
  const warnings: string[] = [...walkManifest.warnings];
  let totalBytes = 0;

  try {
    await fsp.mkdir(stagingBlobsDir, { recursive: true });

    const sortedEntries = [...walkManifest.entries].sort((a, b) =>
      a.relativePath.localeCompare(b.relativePath),
    );

    for (const entry of sortedEntries) {
      const relPath = normalizeRelativePath(entry.relativePath);
      const readResult = await safeReadFile(entry.absolutePath, {
        rootPath: rootDir,
        expectedSize: sizeMap.get(entry.absolutePath),
      });

      // Binary heuristic: reject files containing null bytes
      if (readResult.content.includes("\u0000")) {
        const rec: BaselineSkippedRecord = {
          path: relPath,
          reason: "BINARY",
          detail: "Binary content detected (null byte) and skipped",
        };
        skippedMap.set(`${rec.path}:${rec.reason}`, rec);
        warnings.push(`BINARY_SKIPPED: Skipped binary file (${relPath})`);
        continue;
      }

      if (totalBytes + readResult.size > maxTotalBytes) {
        throw new CliError(
          `Baseline capture exceeds maximum total baseline size (${maxTotalBytes} bytes) while adding "${relPath}".`,
          ExitCode.ConfigError,
        );
      }

      const sha256 = computeSha256(readResult.content);
      const blobKey = `${sha256}.blob`;
      const blobPath = await resolveSafeWritePath(
        rootDir,
        path.join(stagingBlobsDir, blobKey),
      );

      if (!existsSync(blobPath)) {
        await fsp.writeFile(blobPath, readResult.content, { encoding: "utf8", flag: "wx" });
      }

      const detectedLang = detectLang(relPath);
      const fileRecord: BaselineFileRecord = {
        path: relPath,
        sha256,
        blobKey,
        sizeBytes: readResult.size,
        ...(detectedLang !== undefined ? { language: detectedLang } : {}),
      };
      files.push(fileRecord);
      totalBytes += readResult.size;
    }

    const sortedSkipped = Array.from(skippedMap.values()).sort(
      (a, b) => a.path.localeCompare(b.path) || a.reason.localeCompare(b.reason),
    );
    const sortedWarnings = [...warnings].sort((a, b) => a.localeCompare(b));

    const manifestWithoutDigest: Omit<BaselineManifestV1, "manifestDigest"> = {
      schemaVersion: BASELINE_SCHEMA_VERSION,
      name: validatedName,
      createdAt: new Date().toISOString(),
      analyzerVersion: BASELINE_ANALYZER_VERSION,
      configDigest: computeConfigDigest(config),
      scope: {
        excludes: runtimeExcludes,
        maxDepth,
        maxFileSizeBytes,
        maxTotalBytes,
        hiddenPathsExcluded: true,
        sensitivePathsExcluded: true,
        gitOptional: true,
      },
      fileCount: files.length,
      totalBytes,
      files,
      skipped: sortedSkipped,
      warnings: sortedWarnings,
    };

    const manifest: BaselineManifestV1 = BaselineManifestV1Schema.parse({
      ...manifestWithoutDigest,
      manifestDigest: computeManifestDigest(manifestWithoutDigest),
    });

    const stagingManifestPath = await resolveSafeWritePath(
      rootDir,
      path.join(stagingDir, BASELINE_MANIFEST_FILE),
    );
    await fsp.writeFile(stagingManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    if (existsSync(targetBaselineDir)) {
      if (!replace) {
        throw new CliError(
          `Baseline "${validatedName}" already exists. Pass --replace to overwrite it explicitly.`,
          ExitCode.ConfigError,
        );
      }
      const backupDir = await resolveSafeWritePath(
        rootDir,
        path.join(baselinesRoot, `.old-${validatedName}-${stagingId}`),
      );
      await fsp.rename(targetBaselineDir, backupDir);
      try {
        await fsp.rename(stagingDir, targetBaselineDir);
      } catch (swapError) {
        // Attempt rollback of original baseline
        try {
          await fsp.rename(backupDir, targetBaselineDir);
        } catch {
          // ignore secondary rollback failure
        }
        throw swapError;
      }
      await fsp.rm(backupDir, { recursive: true, force: true });
    } else {
      await fsp.rename(stagingDir, targetBaselineDir);
    }

    return {
      rootDir,
      baselineDir: targetBaselineDir,
      manifestPath: path.join(targetBaselineDir, BASELINE_MANIFEST_FILE),
      manifest,
      replaced: alreadyExists && replace,
    };
  } catch (error) {
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function loadBaseline(
  targetDir: string,
  name: string,
  options?: LoadBaselineOptions,
): Promise<LoadedBaseline> {
  const validatedName = validateBaselineName(name);
  const rootDir = await resolveSecureRoot(targetDir);
  const baselineDir = getBaselineDir(rootDir, validatedName);
  const manifestPath = path.join(baselineDir, BASELINE_MANIFEST_FILE);

  if (!existsSync(manifestPath)) {
    throw new CliError(
      `Baseline "${validatedName}" not found in ${rootDir}. Create one first with: memo-log baseline "${targetDir}" --name ${validatedName}`,
      ExitCode.ConfigError,
    );
  }

  let parsedJson: unknown;
  try {
    const raw = await fsp.readFile(manifestPath, "utf8");
    parsedJson = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new CliError(
      `Failed to read baseline manifest for "${validatedName}": ${
        error instanceof Error ? error.message : "unknown error"
      }`,
      ExitCode.RuntimeError,
    );
  }

  const parsedManifest = BaselineManifestV1Schema.safeParse(parsedJson);
  if (!parsedManifest.success) {
    throw new CliError(
      `Baseline "${validatedName}" has an invalid or corrupt manifest schema.`,
      ExitCode.RuntimeError,
    );
  }

  const manifest = parsedManifest.data;
  const { manifestDigest, ...rest } = manifest;
  const expectedDigest = computeManifestDigest(rest);
  if (expectedDigest !== manifestDigest) {
    throw new CliError(
      `Baseline "${validatedName}" integrity check failed: manifestDigest mismatch. This detects corruption or a rewrite that was not pinned; it does not prove authenticity. Pin the expected digest outside the repository and verify it with: memo-log baseline "${targetDir}" --verify ${validatedName} --expect <digest>`,
      ExitCode.SecurityError,
    );
  }

  const verifyBlobs = options?.verifyBlobs ?? true;
  if (verifyBlobs) {
    const blobsDir = path.join(baselineDir, BASELINE_BLOBS_SUBDIR);
    for (const file of manifest.files) {
      const blobPath = path.join(blobsDir, file.blobKey);
      assertPathWithinRoot(rootDir, blobPath);
      if (!existsSync(blobPath)) {
        throw new CliError(
          `Baseline "${validatedName}" integrity check failed: missing blob for "${file.path}".`,
          ExitCode.SecurityError,
        );
      }
      const content = await fsp.readFile(blobPath, "utf8");
      const actualHash = computeSha256(content);
      if (actualHash !== file.sha256) {
        throw new CliError(
          `Baseline "${validatedName}" integrity check failed: blob hash mismatch for "${file.path}".`,
          ExitCode.SecurityError,
        );
      }
    }
  }

  return {
    rootDir,
    baselineDir,
    manifestPath,
    manifest,
  };
}

export async function readBaselineBlob(
  loaded: LoadedBaseline,
  relativePath: string,
): Promise<string> {
  const normalized = normalizeRelativePath(relativePath);
  const record = loaded.manifest.files.find((f) => f.path === normalized);
  if (!record) {
    throw new CliError(
      `File "${normalized}" is not present in baseline "${loaded.manifest.name}".`,
      ExitCode.ConfigError,
    );
  }

  const blobPath = path.join(loaded.baselineDir, BASELINE_BLOBS_SUBDIR, record.blobKey);
  assertPathWithinRoot(loaded.rootDir, blobPath);
  if (!existsSync(blobPath)) {
    throw new CliError(
      `Missing baseline blob "${record.blobKey}" for "${normalized}".`,
      ExitCode.SecurityError,
    );
  }

  const content = await fsp.readFile(blobPath, "utf8");
  const actualHash = computeSha256(content);
  if (actualHash !== record.sha256) {
    throw new CliError(
      `Baseline blob integrity error: hash mismatch for "${normalized}". This detects corruption; a fully rewritten baseline is only detected when its digest is pinned with --expect.`,
      ExitCode.SecurityError,
    );
  }

  return content;
}

/**
 * Re-verifies a baseline and optionally compares its manifest digest to a
 * value pinned outside the agent-writable project (for example a CI variable,
 * a signed release note, or a password manager entry).
 *
 * Without `expectedDigest`, this only detects corruption. It cannot prove the
 * baseline was not rewritten, because the digest is stored beside the blobs it
 * protects.
 */
export async function verifyBaseline(
  targetDir: string,
  name: string,
  expectedDigest?: string,
): Promise<VerifiedBaseline> {
  if (expectedDigest !== undefined && !SHA256_HEX_REGEX.test(expectedDigest)) {
    throw new CliError(
      `Invalid expected digest "${expectedDigest}". Expected 64 lowercase hexadecimal characters.`,
      ExitCode.ConfigError,
    );
  }

  const loaded = await loadBaseline(targetDir, name);
  const manifestDigest = loaded.manifest.manifestDigest;

  if (expectedDigest !== undefined && expectedDigest !== manifestDigest) {
    throw new CliError(
      `Baseline "${loaded.manifest.name}" digest mismatch: expected ${expectedDigest} but found ${manifestDigest}. The baseline was modified or replaced after it was pinned.`,
      ExitCode.SecurityError,
    );
  }

  return {
    name: loaded.manifest.name,
    manifestDigest,
    ...(expectedDigest !== undefined ? { expectedDigest } : {}),
    verified: true,
  };
}

export async function listBaselines(targetDir: string): Promise<BaselineSummary[]> {
  const rootDir = await resolveSecureRoot(targetDir);
  const baselinesRoot = getBaselinesRootDir(rootDir);
  if (!existsSync(baselinesRoot)) {
    return [];
  }

  const entries = await fsp.readdir(baselinesRoot, { withFileTypes: true });
  const summaries: BaselineSummary[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (entry.name.startsWith(".") || !BASELINE_NAME_REGEX.test(entry.name)) {
      continue;
    }

    const manifestPath = path.join(baselinesRoot, entry.name, BASELINE_MANIFEST_FILE);
    if (!existsSync(manifestPath)) {
      continue;
    }

    try {
      const raw = await fsp.readFile(manifestPath, "utf8");
      const parsed = BaselineManifestV1Schema.safeParse(JSON.parse(raw) as unknown);
      if (!parsed.success) {
        continue;
      }
      const m = parsed.data;
      summaries.push({
        name: m.name,
        createdAt: m.createdAt,
        analyzerVersion: m.analyzerVersion,
        fileCount: m.fileCount,
        totalBytes: m.totalBytes,
        manifestDigest: m.manifestDigest,
      });
    } catch {
      // Ignore corrupt or partially deleted directories during listing
    }
  }

  return summaries.sort((a, b) => a.name.localeCompare(b.name));
}

export async function deleteBaseline(targetDir: string, name: string): Promise<void> {
  const validatedName = validateBaselineName(name);
  const rootDir = await resolveSecureRoot(targetDir);
  const baselineDir = await resolveSafeWritePath(
    rootDir,
    path.join(STATE_DIR, BASELINES_SUBDIR, validatedName),
  );

  if (!existsSync(baselineDir)) {
    throw new CliError(
      `Baseline "${validatedName}" does not exist in ${rootDir}.`,
      ExitCode.ConfigError,
    );
  }

  await fsp.rm(baselineDir, { recursive: true, force: true });
}
