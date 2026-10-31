import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { CACHE_DIR } from "./cache.js";
import { CliError, ExitCode } from "./errors.js";

const WATCH_CONFIRM_FILENAME = "watch.confirmed";

export interface WatchConfirmOptions {
  /** Quiet/CI mode must never block on a prompt. */
  quiet?: boolean | undefined;
  /** Override TTY detection (tests). */
  interactive?: boolean | undefined;
  /** Override the y/N prompt (tests). */
  prompt?: ((question: string) => Promise<string>) | undefined;
}

export function watchConfirmPath(rootDir: string): string {
  return join(rootDir, CACHE_DIR, WATCH_CONFIRM_FILENAME);
}

export function isWatchConfirmed(rootDir: string): boolean {
  return existsSync(watchConfirmPath(rootDir));
}

// Atomic write: UUID temp file + rename, matching every other state write.
export function writeWatchConfirmed(rootDir: string): void {
  const dir = join(rootDir, CACHE_DIR);
  mkdirSync(dir, { recursive: true });
  const target = watchConfirmPath(rootDir);
  const tempPath = join(dir, `.watch-confirm-${randomUUID()}.tmp`);
  writeFileSync(tempPath, "1\n", "utf8");
  try {
    renameSync(tempPath, target);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

export function assertWatchAllowed(rootDir: string, confirmFlag: boolean): void {
  if (isWatchConfirmed(rootDir)) {
    return;
  }
  if (confirmFlag) {
    writeWatchConfirmed(rootDir);
    return;
  }
  throw new CliError(
    "Watch mode requires one-time confirmation. Run in a terminal, pass --confirm, or create .memo-log/watch.confirmed",
    ExitCode.ConfigError,
  );
}

async function defaultPrompt(question: string): Promise<string> {
  const readline = await import("node:readline/promises");
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

export async function ensureWatchAllowed(
  rootDir: string,
  confirmFlag: boolean,
  options: WatchConfirmOptions = {},
): Promise<void> {
  if (isWatchConfirmed(rootDir)) {
    return;
  }
  if (confirmFlag) {
    writeWatchConfirmed(rootDir);
    return;
  }

  const interactive = options.interactive ?? Boolean(process.stdin.isTTY);
  if (options.quiet === true || !interactive) {
    throw new CliError(
      "Watch mode requires one-time confirmation to monitor files. Non-interactive/quiet mode cannot prompt. Re-run in a terminal, pass --confirm, or create .memo-log/watch.confirmed",
      ExitCode.ConfigError,
    );
  }

  const prompt = options.prompt ?? defaultPrompt;
  const answer = await prompt(
    "Watch mode requires one-time confirmation to monitor files. Allow? (y/N) ",
  );

  if (!/^y(es)?$/i.test(answer.trim())) {
    throw new CliError("Watch mode not confirmed.", ExitCode.ConfigError);
  }

  writeWatchConfirmed(rootDir);
}
