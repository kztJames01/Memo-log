import {
  GENERATED_ARTIFACT_EXCLUDES,
  computeConfigDigest,
  type LoadedBaseline,
} from "../baseline.js";
import { loadEffectiveConfig } from "../config.js";
import type { WorkspaceScope } from "../snapshots.js";
import { sortStrings } from "./util.js";

export interface ResolvedWorkspaceScope {
  scope: WorkspaceScope;
  configDigest: string;
  exclusionsApplied: string[];
}

/**
 * Chooses what the current workspace walk covers. In review mode the baseline's recorded
 * scope is reused so both sides are compared over the same files; in prepare mode the
 * effective config (plus memo-log's own generated artifacts) applies.
 */
export function resolveWorkspaceScope(args: {
  rootDir: string;
  config?: string | undefined;
  baseline?: LoadedBaseline | undefined;
}): ResolvedWorkspaceScope {
  const effective = loadEffectiveConfig({
    targetDir: args.rootDir,
    ...(args.config !== undefined ? { config: args.config } : {}),
  });
  const config = effective.config;
  const timeoutMs = config.timeoutMs ?? 30000;
  const configDigest = computeConfigDigest(config);

  if (args.baseline !== undefined) {
    const recorded = args.baseline.manifest.scope;
    const excludes = sortStrings(recorded.excludes);
    return {
      scope: {
        excludes,
        maxDepth: recorded.maxDepth,
        maxFileSizeBytes: recorded.maxFileSizeBytes,
        timeoutMs,
      },
      configDigest,
      exclusionsApplied: excludes,
    };
  }

  const excludes = sortStrings(new Set([...config.exclude, ...GENERATED_ARTIFACT_EXCLUDES]));
  return {
    scope: {
      excludes,
      maxDepth: config.maxDepth,
      maxFileSizeBytes: config.maxFileSizeBytes ?? 2097152,
      timeoutMs,
    },
    configDigest,
    exclusionsApplied: excludes,
  };
}
