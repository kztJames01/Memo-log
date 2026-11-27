import { z } from "zod";

export const BASELINE_SCHEMA_VERSION = 1 as const;
export const BASELINE_ANALYZER_VERSION = "1.1.0-dev.1" as const;
export const BASELINES_SUBDIR = "baselines" as const;
export const BASELINE_BLOBS_SUBDIR = "blobs" as const;
export const BASELINE_MANIFEST_FILE = "manifest.json" as const;
export const DEFAULT_MAX_BASELINE_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MiB

/**
 * Validated baseline identifier:
 * - Starts with ASCII letter or digit
 * - Contains only letters, digits, '.', '_', '-'
 * - 1 to 64 characters total
 * - Rejects traversal ('..'), leading dots, slashes, whitespace, and control chars
 */
export const BASELINE_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;
export const ISO_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export const BaselineSkippedReasonSchema = z.enum([
  "EXCLUDED",
  "BINARY",
  "OVERSIZE",
  "SYMLINK_ESCAPE",
  "PATH_TRAVERSAL",
  "PERMISSION_DENIED",
  "FS_ERROR",
]);

export type BaselineSkippedReason = z.infer<typeof BaselineSkippedReasonSchema>;

export const BaselineFileRecordSchema = z
  .object({
    path: z.string().min(1),
    sha256: z.string().regex(SHA256_HEX_REGEX),
    blobKey: z.string().regex(/^[a-f0-9]{64}\.blob$/),
    sizeBytes: z.number().int().nonnegative(),
    language: z.string().min(1).optional(),
  })
  .strict();

export type BaselineFileRecord = z.infer<typeof BaselineFileRecordSchema>;

export const BaselineSkippedRecordSchema = z
  .object({
    path: z.string().min(1),
    reason: BaselineSkippedReasonSchema,
    detail: z.string().optional(),
  })
  .strict();

export type BaselineSkippedRecord = z.infer<typeof BaselineSkippedRecordSchema>;

export const BaselineScopeSchema = z
  .object({
    excludes: z.array(z.string()),
    maxDepth: z.number().int().nonnegative(),
    maxFileSizeBytes: z.number().int().positive(),
    maxTotalBytes: z.number().int().positive(),
    hiddenPathsExcluded: z.literal(true),
    sensitivePathsExcluded: z.literal(true),
    gitOptional: z.literal(true),
  })
  .strict();

export type BaselineScope = z.infer<typeof BaselineScopeSchema>;

export const BaselineManifestV1Schema = z
  .object({
    schemaVersion: z.literal(BASELINE_SCHEMA_VERSION),
    name: z.string().regex(BASELINE_NAME_REGEX),
    createdAt: z.string().regex(ISO_TIMESTAMP_REGEX),
    analyzerVersion: z.string().min(1),
    configDigest: z.string().regex(SHA256_HEX_REGEX),
    scope: BaselineScopeSchema,
    fileCount: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    files: z.array(BaselineFileRecordSchema),
    skipped: z.array(BaselineSkippedRecordSchema),
    warnings: z.array(z.string()),
    manifestDigest: z.string().regex(SHA256_HEX_REGEX),
  })
  .strict();

export type BaselineManifestV1 = z.infer<typeof BaselineManifestV1Schema>;

export interface BaselineSummary {
  name: string;
  createdAt: string;
  analyzerVersion: string;
  fileCount: number;
  totalBytes: number;
  manifestDigest: string;
}
