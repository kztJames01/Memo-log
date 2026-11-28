import { vi } from "vitest";
import { runCli } from "../../src/cli/runCli.js";

export interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the CLI in-process, capturing stdout/stderr (console.* and process.stdout.write). */
export async function runCliCaptured(args: string[]): Promise<CliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  const logSpy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    stdout.push(`${parts.join(" ")}\n`);
  });
  const warnSpy = vi.spyOn(console, "warn").mockImplementation((...parts: unknown[]) => {
    stderr.push(`${parts.join(" ")}\n`);
  });
  const errorSpy = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
    stderr.push(`${parts.join(" ")}\n`);
  });
  try {
    const code = await runCli(args);
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  } finally {
    writeSpy.mockRestore();
    stderrSpy.mockRestore();
    logSpy.mockRestore();
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  }
}
