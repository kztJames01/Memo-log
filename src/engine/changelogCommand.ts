// Explicit changelog command.
//
// `memo-log changelog` compares the persisted state with a fresh structural
// scan and writes idempotent CHANGELOG / MIGRATION scaffolds when breaking
// changes exist. It never writes MEMO_LOG outputs.
import { diffStates, loadState } from "./diff.js";
import { detectBreakingChangesWithRust } from "./rustCore.js";
import { collectStructuralScan } from "./scan.js";
import { writeBreakingChangeScaffolds, type ScaffoldWriteResult } from "./scaffolds.js";
import type { BreakingChange } from "./diff.js";
import type { LoadedAiMemoryConfig } from "./config.js";

export interface ChangelogCommandResult {
  breakingChanges: BreakingChange[];
  scaffolds: ScaffoldWriteResult;
  diffSummary: string;
}

export async function runChangelogCommand(
  loadedConfig: LoadedAiMemoryConfig,
): Promise<ChangelogCommandResult> {
  const config = loadedConfig.config;
  const previousState = loadState(loadedConfig.rootDir);
  const scan = await collectStructuralScan(
    loadedConfig.rootDir,
    {
      timeoutMs: config.timeoutMs,
      maxDepth: config.maxDepth,
      maxFileSizeBytes: config.maxFileSizeBytes,
      excludes: [...config.exclude],
    },
    {
      filter: config.filter,
      trackTypes: config.trackTypes,
    },
  );

  const diffResult = diffStates(scan.extracts, previousState);
  const breakingChanges = detectBreakingChangesWithRust(previousState, scan.extracts, {
    mode: config.rustCore,
    cwd: loadedConfig.rootDir,
  });
  const scaffolds = writeBreakingChangeScaffolds(loadedConfig.rootDir, breakingChanges);

  return {
    breakingChanges,
    scaffolds,
    diffSummary: `${diffResult.added.length} added, ${diffResult.modified.length} modified, ${diffResult.removed.length} removed`,
  };
}
