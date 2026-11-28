import {
  loadAiMemoryConfig,
  loadEffectiveConfig as loadEffectiveConfigFromConfig,
  type LoadedAiMemoryConfig,
  type LoadAiMemoryConfigOptions,
  type LoadEffectiveConfigOptions
} from "./config.js";
import { createDefaultConfig, type InitResult } from "./init.js";
import {
  runScanCommand,
  runStructuralScan,
  type OutputFormat,
  type RunScanCommandInput,
  type RunScanCommandResult,
  type ScanExecutionOptions
} from "./scan.js";
import { CliError, ExitCode } from "./errors.js";
import {
  validateBaselineName,
  createBaseline,
  loadBaseline,
  readBaselineBlob,
  listBaselines,
  deleteBaseline,
  verifyBaseline,
  type CreateBaselineOptions,
  type CreateBaselineResult,
  type LoadBaselineOptions,
  type LoadedBaseline,
  type VerifiedBaseline,
} from "./baseline.js";
import type { AstExtract, StructuralScanOptions } from "../types/scan.js";
import {
  diffStates,
  buildCurrentState,
  loadState,
  saveState,
  renderRecentChanges,
  appendRecentChanges,
  validateNoStaleReferences,
  writeStateAtomic,
  clearState,
  getDiffSummary,
  type DiffResult,
  type FileDiff,
  type ChangeType,
  type FileState,
  STATE_DIR
} from "./diff.js";

import {
  buildTaskContext,
  reviewChanges,
  resolveReviewBaselineName,
  describeBaselineSelection,
  estimateTokens,
  DEFAULT_REVIEW_TASK,
  BASELINE_AUTO_SELECTED_PREFIX,
  MAX_CONTEXT_TOKEN_BUDGET,
  type TokenBudget,
  type BuildTaskContextOptions,
  type ReviewChangesOptions,
  type BaselineSelection,
} from "./context/index.js";
import {
  MemoryStructuralCache,
  DiskStructuralCache,
  analyzeFileStructureCached,
  structuralCacheKeyFor,
  STRUCTURAL_CACHE_FILE,
  STRUCTURAL_CACHE_SCHEMA_VERSION,
  type StructuralCache,
  type StructuralCacheStats,
  type DiskStructuralCacheOptions,
  type MemoryStructuralCacheOptions,
} from "./structuralCache.js";
import {
  reviewWorkspaceChanges,
  compareSnapshots,
  type ChangeReviewResult,
  type ReviewWorkspaceChangesOptions,
} from "./changeReview.js";

export type { AstExtract, StructuralScanOptions };
export type { DiffResult, FileDiff, ChangeType, FileState };
// narrows cli options to the config loader contract.
export function loadEffectiveConfig(
  options: ScanExecutionOptions
): LoadedAiMemoryConfig {
  const effectiveOptions: LoadEffectiveConfigOptions = {
    targetDir: options.targetDir
  };
  if (options.config !== undefined) {
    effectiveOptions.config = options.config;
  }
  if (
    options.mode === "tech" ||
    options.mode === "simple" ||
    options.mode === "dual" ||
    options.mode === "brief"
  ) {
    effectiveOptions.mode = options.mode;
  }
  if (options.maxDepth !== undefined) {
    effectiveOptions.maxDepth = options.maxDepth;
  }
  if (options.filter !== undefined) {
    effectiveOptions.filter = options.filter;
  }
  if (options.trackTypes !== undefined) {
    effectiveOptions.trackTypes = options.trackTypes;
  }

  return loadEffectiveConfigFromConfig(effectiveOptions);
}

export {
  CliError,
  ExitCode,
  createDefaultConfig,
  loadAiMemoryConfig,
  runScanCommand,
  runStructuralScan,
  diffStates,
  buildCurrentState,
  loadState,
  saveState,
  renderRecentChanges,
  appendRecentChanges,
  validateNoStaleReferences,
  writeStateAtomic,
  clearState,
  getDiffSummary,
  STATE_DIR,
  validateBaselineName,
  createBaseline,
  loadBaseline,
  readBaselineBlob,
  listBaselines,
  deleteBaseline,
  verifyBaseline,
  buildTaskContext,
  reviewChanges,
  resolveReviewBaselineName,
  describeBaselineSelection,
  estimateTokens,
  DEFAULT_REVIEW_TASK,
  BASELINE_AUTO_SELECTED_PREFIX,
  MAX_CONTEXT_TOKEN_BUDGET,
  reviewWorkspaceChanges,
  compareSnapshots,
  MemoryStructuralCache,
  DiskStructuralCache,
  analyzeFileStructureCached,
  structuralCacheKeyFor,
  STRUCTURAL_CACHE_FILE,
  STRUCTURAL_CACHE_SCHEMA_VERSION,
};

export type {
  StructuralCache,
  StructuralCacheStats,
  DiskStructuralCacheOptions,
  MemoryStructuralCacheOptions,
  TokenBudget,
  BuildTaskContextOptions,
  ReviewChangesOptions,
  BaselineSelection,
  ChangeReviewResult,
  ReviewWorkspaceChangesOptions,
  InitResult,
  LoadedAiMemoryConfig,
  LoadAiMemoryConfigOptions,
  LoadEffectiveConfigOptions,
  OutputFormat,
  RunScanCommandInput,
  RunScanCommandResult,
  ScanExecutionOptions,
  CreateBaselineOptions,
  CreateBaselineResult,
  LoadBaselineOptions,
  LoadedBaseline,
  VerifiedBaseline,
};
