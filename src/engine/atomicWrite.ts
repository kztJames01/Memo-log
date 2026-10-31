// Shared atomic write helpers.
//
// Every state, cache, scaffold, session, and ticket write goes through a
// UUID-named temporary file followed by a rename. Rename is atomic on the same
// filesystem, so readers never observe a partially written document.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export function writeFileAtomicSync(filePath: string, content: string): void {
  const directory = path.dirname(filePath);
  mkdirSync(directory, { recursive: true });
  const tempPath = path.join(directory, `.memo-log-${randomUUID()}.tmp`);
  writeFileSync(tempPath, content, "utf8");
  try {
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true });
  const tempPath = path.join(directory, `.memo-log-${randomUUID()}.tmp`);
  await fs.writeFile(tempPath, content, "utf8");
  try {
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {
      // ignore cleanup failure
    });
    throw error;
  }
}
