import { z } from "zod";
import { BASELINE_NAME_REGEX, ISO_TIMESTAMP_REGEX, SHA256_HEX_REGEX } from "./baseline.js";

export const CONTEXT_SCHEMA_VERSION = 1 as const;
export const DEFAULT_CONTEXT_TOKEN_BUDGET = 10_000 as const;
export const DEFAULT_CONTEXT_HARD_BYTE_LIMIT = 256 * 1024; // 256 KiB

export const TaskContextModeSchema = z.enum(["review", "prepare"]);
export type TaskContextMode = z.infer<typeof TaskContextModeSchema>;

export const SelectionReasonCodeSchema = z.enum([
  "EXACT_CHANGED_SYMBOL_MATCH",
  "EXACT_SYMBOL_MATCH",
  "PATH_MATCH",
  "SIGNATURE_MATCH",
  "DOC_MATCH",
  "CHANGED_SYMBOL",
  "DIRECT_IMPORTER",
  "RELATED_TEST",
  "FALLBACK",
  // Additive (Day 4): explicit user focus. Results without these codes stay valid.
  "FOCUS_PATH_MATCH",
  "FOCUS_SYMBOL_MATCH",
]);
export type SelectionReasonCode = z.infer<typeof SelectionReasonCodeSchema>;

export const ChangeFindingKindSchema = z.enum([
  "file_added",
  "file_removed",
  "symbol_added",
  "symbol_removed",
  "signature_changed",
  "calls_changed",
  "body_changed",
  "no_behavioral_claim",
]);
export type ChangeFindingKind = z.infer<typeof ChangeFindingKindSchema>;

export const SourceRangeSchema = z
  .object({
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    startColumn: z.number().int().nonnegative().optional(),
    endColumn: z.number().int().nonnegative().optional(),
  })
  .strict();
export type SourceRange = z.infer<typeof SourceRangeSchema>;

export const EvidenceRefSchema = z
  .object({
    snapshot: z.enum(["baseline", "current"]),
    path: z.string().min(1),
    range: SourceRangeSchema,
    contentSha256: z.string().regex(SHA256_HEX_REGEX),
    excerpt: z.string().optional(),
    untrustedSource: z.literal(true),
  })
  .strict();
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;

export const SelectionReasonSchema = z
  .object({
    code: SelectionReasonCodeSchema,
    detail: z.string().min(1),
  })
  .strict();
export type SelectionReason = z.infer<typeof SelectionReasonSchema>;

export const ChangeFindingRecordSchema = z
  .object({
    kind: ChangeFindingKindSchema,
    path: z.string().min(1),
    symbol: z.string().min(1).optional(),
    summary: z.string().min(1),
    addedParameters: z.array(z.string()).optional(),
    removedParameters: z.array(z.string()).optional(),
    addedSyntacticCalls: z.array(z.string()).optional(),
    removedSyntacticCalls: z.array(z.string()).optional(),
    directImporters: z.array(z.string()).optional(),
    baselineEvidence: EvidenceRefSchema.optional(),
    currentEvidence: EvidenceRefSchema.optional(),
    unknowns: z.array(z.string()),
  })
  .strict();
export type ChangeFindingRecord = z.infer<typeof ChangeFindingRecordSchema>;

export const SelectedContextCandidateSchema = z
  .object({
    id: z.string().min(1),
    path: z.string().min(1),
    symbol: z.string().min(1).optional(),
    kind: z.string().min(1),
    score: z.number().nonnegative(),
    reasons: z.array(SelectionReasonSchema).min(1),
    evidence: z.array(EvidenceRefSchema).min(1),
    unknowns: z.array(z.string()),
  })
  .strict();
export type SelectedContextCandidate = z.infer<typeof SelectedContextCandidateSchema>;

export const TokenEstimateMetadataSchema = z
  .object({
    requestedTokens: z.number().int().positive(),
    estimatedTokens: z.number().int().nonnegative(),
    isEstimate: z.literal(true),
    method: z.literal("chars_div_4_with_margin"),
    marginRatio: z.number().min(0).max(1),
    hardByteLimit: z.number().int().positive(),
    serializedBytes: z.number().int().nonnegative(),
  })
  .strict();
export type TokenEstimateMetadata = z.infer<typeof TokenEstimateMetadataSchema>;

export const CoverageSummarySchema = z
  .object({
    filesAnalyzed: z.number().int().nonnegative(),
    filesSkipped: z.number().int().nonnegative(),
    unparsedFiles: z.array(
      z
        .object({
          path: z.string().min(1),
          reason: z.string().min(1),
        })
        .strict(),
    ),
    unresolvedImports: z.array(
      z
        .object({
          path: z.string().min(1),
          specifier: z.string().min(1),
          reason: z.string().min(1),
        })
        .strict(),
    ),
    exclusionsApplied: z.array(z.string()),
  })
  .strict();
export type CoverageSummary = z.infer<typeof CoverageSummarySchema>;

export const OmissionSummarySchema = z
  .object({
    totalOmitted: z.number().int().nonnegative(),
    byReason: z.record(z.string(), z.number().int().nonnegative()),
  })
  .strict();
export type OmissionSummary = z.infer<typeof OmissionSummarySchema>;

export const SnapshotIdentitySchema = z
  .object({
    baselineName: z.string().regex(BASELINE_NAME_REGEX).nullable(),
    baselineManifestDigest: z.string().regex(SHA256_HEX_REGEX).nullable(),
    currentWorkspaceDigest: z.string().regex(SHA256_HEX_REGEX),
    analyzerVersion: z.string().min(1),
    configDigest: z.string().regex(SHA256_HEX_REGEX),
  })
  .strict();
export type SnapshotIdentity = z.infer<typeof SnapshotIdentitySchema>;

export const TaskContextResultV1Schema = z
  .object({
    schemaVersion: z.literal(CONTEXT_SCHEMA_VERSION),
    mode: TaskContextModeSchema,
    task: z.string().min(1),
    snapshotIdentity: SnapshotIdentitySchema,
    noMatch: z.boolean(),
    budget: TokenEstimateMetadataSchema,
    coverage: CoverageSummarySchema,
    findings: z.array(ChangeFindingRecordSchema),
    selected: z.array(SelectedContextCandidateSchema),
    omissions: OmissionSummarySchema,
    warnings: z.array(z.string()),
    meta: z
      .object({
        generatedAt: z.string().regex(ISO_TIMESTAMP_REGEX),
        elapsedMs: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();

export type TaskContextResultV1 = z.infer<typeof TaskContextResultV1Schema>;
