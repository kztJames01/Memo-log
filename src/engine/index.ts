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
  collectStructuralScan,
  type OutputFormat,
  type RunScanCommandInput,
  type RunScanCommandResult,
  type ScanExecutionOptions,
  type StructuralScanDetails
} from "./scan.js";
import { CliError, ExitCode } from "./errors.js";
import type { AstExtract, StructuralScanOptions } from "../types/scan.js";
import {
  diffStates,
  detectBreakingChanges,
  buildCurrentState,
  loadState,
  saveState,
  renderRecentChanges,
  appendRecentChanges,
  validateNoStaleReferences,
  writeStateAtomic,
  clearState,
  getDiffSummary,
  type BreakingChange,
  type DiffResult,
  type FileDiff,
  type ChangeType,
  type FileState,
  STATE_DIR
} from "./diff.js";
import { writeDependencyGraph } from "./moduleResolution.js";
import { evaluateDocsCoverage } from "./docsCheck.js";
import { writeBreakingChangeScaffolds } from "./scaffolds.js";
import { runChangelogCommand } from "./changelogCommand.js";
import {
  materializeTicket,
  writeTicket,
  loadTicket,
  loadTickets
} from "./tickets.js";
import {
  startSession,
  completeSession,
  loadCurrentSession,
  loadSession
} from "./sessions.js";
import {
  findRustCoreBinary,
  getRustCoreInfo,
  runRustCore,
  rustWalk,
  rustStructuralDiff,
  rustRank,
  detectBreakingChangesWithEngine,
  detectBreakingChangesWithRust,
  resolveAnalysisEngine,
  type AnalysisEngine,
  type RustCoreInfo
} from "./rustCore.js";

export type { AstExtract, StructuralScanOptions };
export type { BreakingChange, DiffResult, FileDiff, ChangeType, FileState, StructuralScanDetails };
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
  collectStructuralScan,
  diffStates,
  detectBreakingChanges,
  writeDependencyGraph,
  evaluateDocsCoverage,
  writeBreakingChangeScaffolds,
  runChangelogCommand,
  materializeTicket,
  writeTicket,
  loadTicket,
  loadTickets,
  startSession,
  completeSession,
  loadCurrentSession,
  loadSession,
  findRustCoreBinary,
  getRustCoreInfo,
  runRustCore,
  rustWalk,
  rustStructuralDiff,
  rustRank,
  detectBreakingChangesWithEngine,
  detectBreakingChangesWithRust,
  resolveAnalysisEngine,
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
};

export type {
  AnalysisEngine,
  RustCoreInfo,
  InitResult,
  LoadedAiMemoryConfig,
  LoadAiMemoryConfigOptions,
  LoadEffectiveConfigOptions,
  OutputFormat,
  RunScanCommandInput,
  RunScanCommandResult,
  ScanExecutionOptions
};
