import {
  Command,
  CommanderError,
  InvalidArgumentError,
  Option,
} from "commander";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  createDefaultConfig,
  loadEffectiveConfig,
  runScanCommand,
  createBaseline,
  listBaselines,
  deleteBaseline,
  verifyBaseline,
  buildTaskContext,
  reviewChanges,
  DiskStructuralCache,
  CliError,
  ExitCode,
  STATE_DIR,
} from "../engine/index.js";
import { resolveSafeWritePath, resolveSecureRoot, SecurityPathError, normalizeRelativePath } from "../security/index.js";
import { renderContextJson, renderContextMarkdown } from "../output/contextRenderer.js";
import { DEFAULT_CONTEXT_HARD_BYTE_LIMIT, DEFAULT_CONTEXT_TOKEN_BUDGET } from "../types/context.js";
import type { AuditOptions } from "./audit.js";
import type { ParsedFile } from "../parsers/types.js";
import { formatScanHelp } from "./scanHelp.js";

// CLI entry point for deterministic project memory generation
// Supports three main operations: init, commits, and scan
type ScanMode = "tech" | "simple" | "dual" | "brief";  // Different scanning strategies
type ScanFormat = "md" | "json" | "both";  // Output formats for scan results

interface InitCommandOptions {
  force?: boolean;
}

interface RawScanCommandOptions {
  mode?: ScanMode;
  out?: string;
  format?: ScanFormat;
  config?: string | true;
}

interface ScanExecutionOptions {
  targetDir: string;
  mode?: ScanMode | undefined;
  out?: string | undefined;
  format?: ScanFormat | undefined;
  config?: string | undefined;
  includeAgentNotes?: boolean | undefined;
  quiet?: boolean | undefined;
  filter?: string | undefined;
}

interface CommitCommandOptions {
  apply?: boolean;
  dryRun?: boolean;
}

interface BaselineCommandOptions {
  name?: string;
  replace?: boolean;
  list?: boolean;
  delete?: string;
  verify?: string;
  expect?: string;
  config?: string | true;
  format?: "text" | "json";
}

interface ContextCommandOptions {
  dir: string;
  task?: string;
  baseline?: string;
  budget: string;
  format: "md" | "json";
  out?: string;
  config?: string | true;
  /** --cache: opt in to the on-disk structural parse cache (default off). */
  cache?: boolean;
  expectDigest?: string;
  focusPath?: string[];
  focusSymbol?: string[];
}

interface McpCommandOptions {
  transport: "stdio" | "http";
  host?: string;
  port?: string;
  root: string[];
  allowedHost: string[];
  authTokenFile?: string;
  stateless?: boolean;
  authToken?: string;
  token?: string;
}

const NEXT_STEP_HINT = 'Next: let your agent work, then run: memo-log review "<your task>"';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;  // Type guard for Record type

const normalizeOptional = <T>(value: T | true | undefined): T | undefined =>
  value === true ? undefined : value;

// Convert errors to standardized exit codes for consistent CLI behavior
const toExitCode = (error: unknown): number => {
  if (error instanceof CommanderError) {
    if (
      error.code === "commander.helpDisplayed" || 
      error.code === "commander.version"  
    ) {
      return 0;  // Success exit code for non-error commands
    }
    return typeof error.exitCode === "number" ? error.exitCode : 1;
  }

  if (isRecord(error) && typeof error.exitCode === "number") {
    return error.exitCode; // Use exitCode if available on custom errors
  }

  return 1;  // Default error exit code
};

const printErrorIfNeeded = (error: unknown): void => {
  if (error instanceof CommanderError) {
    return;
  }

  if (error instanceof Error && error.message.trim().length > 0) {
    console.error(error.message);
    return;
  }

  console.error("Command failed.");
};

const runCommitsCommand = async (
  targetDir: string,
  options: CommitCommandOptions,
): Promise<void> => {
  const GitService = await import("../engine/git.js").then(m => m.GitService);
  const CommitGrouper = await import("../engine/commit-grouper.js").then(m => m.CommitGrouper);

  const git = new GitService(targetDir);
  if (!(await git.isRepository())) {
    throw new CliError(
      `Not a git repository: ${targetDir}. The commits command needs a git work tree.`,
      ExitCode.ConfigError,
    );
  }
  const changes = await git.getChangedFiles();

  if (changes.length === 0) {
    console.log("No changes detected since HEAD.");
    return;
  }

  const groups = CommitGrouper.groupChanges(changes);
  if (options.apply && options.dryRun) {
    throw new InvalidArgumentError("Use either --apply or --dry-run, not both.");
  }

  const apply = Boolean(options.apply);
  const dryRun = !apply;

  console.log("\nSuggested commit groups:\n");
  for (const group of groups) {
    const msg = CommitGrouper.generateMessage(group);
    const command = git.renderCommitCommand(group.files, msg);

    console.log(`- ${msg}`);
    console.log(`  files: ${group.files.join(", ")}`);
    console.log(`  cmd: ${command}`);

    if (!dryRun) {
      await git.commitFiles(group.files, msg);
      console.log(`  committed: ${msg}`);
    }
  }

  if (dryRun) {
    console.log("\nDry-run mode. Re-run with --apply to execute commits.");
  }
};

// Explicit, never-overwriting default name for the zero-flag `memo-log baseline` flow.
const timestampedBaselineName = async (targetDir: string): Promise<string> => {
  const stamp = new Date()
    .toISOString()
    .replace(/\.\d+Z$/, "")
    .replace(/[-:]/g, "")
    .replace("T", "-");
  const base = `base-${stamp}`;
  const existing = new Set((await listBaselines(targetDir)).map((item) => item.name));
  if (!existing.has(base)) {
    return base;
  }
  for (let suffix = 2; suffix < 100; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!existing.has(candidate)) {
      return candidate;
    }
  }
  throw new CliError(
    "Could not choose a unique baseline name; pass --name <name> explicitly.",
    ExitCode.ConfigError,
  );
};

const parseBudgetOption = (raw: string): number | "max" => {
  if (raw === "max") {
    return "max";
  }
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
    throw new CliError(
      '--budget must be a positive integer number of tokens or "max".',
      ExitCode.ConfigError,
    );
  }
  return Number(raw);
};

// Atomic, root-contained write for --out. Refuses the baseline store so a report can
// never overwrite baseline evidence.
const writeContainedOutput = async (dir: string, out: string, content: string): Promise<string> => {
  const rootDir = await resolveSecureRoot(dir);
  const target = await resolveSafeWritePath(rootDir, out);
  const relative = normalizeRelativePath(path.relative(rootDir, target));
  if (relative === STATE_DIR || relative.startsWith(`${STATE_DIR}/`)) {
    throw new CliError(`--out must not point inside ${STATE_DIR}/.`, ExitCode.ConfigError);
  }
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const tmp = await resolveSafeWritePath(rootDir, `${target}.${randomUUID()}.tmp`);
  try {
    await fsp.writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
    await fsp.rename(tmp, target);
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
  return relative;
};

// Repeatable, non-variadic option collector: a value never swallows the positional task.
const collectOption = (value: string, previous: string[]): string[] => [...previous, value];

const SHA256_FLAG_REGEX = /^[0-9a-fA-F]{64}$/;

const runContextCommand = async (
  kind: "context" | "review",
  taskArgument: string | undefined,
  options: ContextCommandOptions,
): Promise<void> => {
  if (taskArgument !== undefined && options.task !== undefined) {
    throw new CliError(
      "Provide the task either as an argument or with --task, not both.",
      ExitCode.ConfigError,
    );
  }
  const task = taskArgument ?? options.task;
  const budgetTokens = parseBudgetOption(options.budget);
  const config = normalizeOptional(options.config);
  if (options.expectDigest !== undefined && !SHA256_FLAG_REGEX.test(options.expectDigest)) {
    throw new CliError(
      "--expect-digest must be a SHA-256 digest: 64 hexadecimal characters.",
      ExitCode.ConfigError,
    );
  }
  if (options.expectDigest !== undefined && kind === "context" && options.baseline === undefined) {
    throw new CliError(
      "--expect-digest pins a baseline; pass --baseline <name> with `context`, or use `review`.",
      ExitCode.ConfigError,
    );
  }

  try {
    // Opt-in only: cached analyses are not integrity-verified (the core adds a warning, and
    // ignores the disk cache entirely under --expect-digest). Even when enabled it writes only if
    // .memo-log/ already exists.
    const cache = options.cache === true ? await DiskStructuralCache.open(options.dir) : undefined;
    const shared = {
      cache,
      expectDigest: options.expectDigest,
      focusPaths: options.focusPath,
      focusSymbols: options.focusSymbol,
    };
    let result;
    if (kind === "context") {
      if (task === undefined) {
        throw new CliError(
          'A task is required: memo-log context "<your task>" (or pass --task).',
          ExitCode.ConfigError,
        );
      }
      result = await buildTaskContext({
        targetDir: options.dir,
        task,
        baselineName: options.baseline,
        budgetTokens,
        config,
        ...shared,
      });
    } else {
      result = await reviewChanges({
        targetDir: options.dir,
        task,
        baselineName: options.baseline,
        budgetTokens,
        config,
        ...shared,
      });
    }

    const rendered = options.format === "json" ? renderContextJson(result) : renderContextMarkdown(result);
    if (options.out !== undefined) {
      const written = await writeContainedOutput(options.dir, options.out, rendered);
      console.error(`Wrote ${written}`);
    } else {
      process.stdout.write(rendered);
    }
  } catch (error) {
    if (error instanceof SecurityPathError) {
      throw new CliError(error.message, ExitCode.SecurityError);
    }
    throw error;
  }
};

const runMcpCommand = async (options: McpCommandOptions): Promise<void> => {
  if (options.authToken !== undefined || options.token !== undefined) {
    // Deliberately does not echo the value: a token on the command line leaks through process lists and history.
    throw new CliError(
      "The token must not be passed as an argument. Set MEMO_LOG_MCP_TOKEN or use --auth-token-file <path>.",
      ExitCode.ConfigError,
    );
  }
  const httpOnly: string[] = [];
  if (options.host !== undefined) httpOnly.push("--host");
  if (options.port !== undefined) httpOnly.push("--port");
  if (options.allowedHost.length > 0) httpOnly.push("--allowed-host");
  if (options.authTokenFile !== undefined) httpOnly.push("--auth-token-file");
  if (options.stateless === true) httpOnly.push("--stateless");
  if (options.transport === "stdio" && httpOnly.length > 0) {
    throw new CliError(`${httpOnly.join(", ")} only apply with --transport http.`, ExitCode.ConfigError);
  }
  let port: number | undefined;
  if (options.port !== undefined) {
    if (!/^\d{1,5}$/.test(options.port) || Number(options.port) > 65535) {
      throw new CliError("--port must be an integer between 0 and 65535.", ExitCode.ConfigError);
    }
    port = Number(options.port);
  }
  const roots = options.root.length > 0 ? options.root : [process.cwd()];
  // Loaded lazily: the SDK is only needed by this command.
  const { McpStartupError, loadAuthToken } = await import("../mcp/security.js");
  try {
    if (options.transport === "http") {
      const { runMcpHttpServer } = await import("../mcp/httpServer.js");
      const authToken = await loadAuthToken({
        tokenFile: options.authTokenFile,
        warn: (message) => void process.stderr.write(`${message}\n`),
      });
      await runMcpHttpServer({
        roots,
        host: options.host,
        port,
        stateless: options.stateless,
        allowedHosts: options.allowedHost,
        authToken,
      });
    } else {
      const { startStdioMcpServer } = await import("../mcp/server.js");
      const handle = await startStdioMcpServer({ roots });
      await handle.closed;
    }
  } catch (error) {
    if (error instanceof McpStartupError) {
      throw new CliError(error.message, ExitCode.ConfigError);
    }
    throw error;
  }
  // Stopped cleanly: do not let a stray handle keep the process alive.
  setTimeout(() => process.exit(process.exitCode ?? 0), 3000).unref();
};

const buildProgram = (): Command => {
  const program = new Command();

  program
    .name("memo-log")
    .description("Deterministic project memory generator")
    .showHelpAfterError()
    .exitOverride();

  program
    .command("init")
    .argument("[targetDir]", "Directory to initialize", ".")
    .option("--force", "Overwrite existing config")
    .action(async (targetDir: string, options: InitCommandOptions) => {
      await createDefaultConfig(targetDir, Boolean(options.force));
    });

  program
    .command("commits")
    .argument("[targetDir]", "Directory to analyze", ".")
    .option("--dry-run", "Print commit commands without executing them")
    .option("--apply", "Automatically execute git commit commands")
    .action(runCommitsCommand);

  program
    .command("commit")
    .argument("[targetDir]", "Directory to analyze", ".")
    .option("--dry-run", "Print commit commands without executing them")
    .option("--apply", "Automatically execute git commit commands")
    .action(runCommitsCommand);

  program
    .command("scan")
    .argument("[targetDir]", "Directory to scan", ".")
    .description("Generate MEMO_LOG.md and MEMO_LOG.json")
    .configureHelp({
      formatHelp: () => formatScanHelp("happy"),
    })
    .addOption(new Option("-m, --mode <mode>").choices(["tech", "simple", "dual", "brief"]))
    .addOption(new Option("-f, --format <format>").choices(["md", "json", "both"]).default("both"))
    .option("-w, --watch", "Watch files and rescan (prompts once on first run)")
    .option("-q, --quiet", "Suppress warnings")
    .option("--help-advanced", "Show power-user flags")
    .option("--help-experimental", "Show experimental flags")
    .addOption(new Option("-o, --out <path>", "Override output path (needs --format md or json)").hideHelp())
    .addOption(new Option("-c, --config [path]", "Config file path override").hideHelp())
    .addOption(new Option("--include-agent-notes", "Append unverified agent notes").hideHelp())
    .addOption(new Option("--filter <level>", "Significance filter").choices(["trivial", "logic", "all"]).hideHelp())
    .addOption(new Option("--infer-runtime", "Static runtime inference").hideHelp())
    .addOption(new Option("--agent-ui", "Multi-agent conflict report").hideHelp())
    .addOption(new Option("--export-context", "Write MEMO_LOG_CONTEXT.json for LLM paste").hideHelp())
    .addOption(new Option("--confirm", "Script-only watch confirm (no TTY)").hideHelp())
    .addOption(new Option("--max-depth [n]").hideHelp())
    .addOption(new Option("--timeout-ms [n]").hideHelp())
    .addOption(new Option("--max-file-size-bytes [n]").hideHelp())
    .addOption(new Option("--track-types").hideHelp())
    .action(async (targetDir: string, options: RawScanCommandOptions & {
      quiet?: boolean;
      includeAgentNotes?: boolean;
      filter?: string;
      watch?: boolean;
      confirm?: boolean;
      inferRuntime?: boolean;
      agentUi?: boolean;
      exportContext?: boolean;
      helpAdvanced?: boolean;
      helpExperimental?: boolean;
      maxDepth?: unknown;
      timeoutMs?: unknown;
      maxFileSizeBytes?: unknown;
      trackTypes?: unknown;
    }) => {
      if (options.helpExperimental) {
        process.stdout.write(formatScanHelp("experimental"));
        return;
      }
      if (options.helpAdvanced) {
        process.stdout.write(formatScanHelp("advanced"));
        return;
      }
      if (options.maxDepth !== undefined || options.timeoutMs !== undefined || options.maxFileSizeBytes !== undefined || options.trackTypes) {
        throw new CliError(
          "maxDepth, timeoutMs, maxFileSizeBytes, and trackTypes belong in .memolog.json, not CLI flags.",
          ExitCode.ConfigError,
        );
      }

      const scanOptions: ScanExecutionOptions = { targetDir };
      if (options.mode !== undefined) {
        scanOptions.mode = options.mode;
      }
      if (options.out !== undefined) {
        scanOptions.out = options.out;
      }
      if (options.format !== undefined) {
        scanOptions.format = options.format;
      }

      const config = normalizeOptional(options.config);
      if (config !== undefined) {
        scanOptions.config = config;
      }
      if (options.includeAgentNotes !== undefined) {
        scanOptions.includeAgentNotes = options.includeAgentNotes;
      }
      if (options.quiet !== undefined) {
        scanOptions.quiet = options.quiet;
      }
      if (options.filter !== undefined) {
        scanOptions.filter = options.filter;
      }

      const effectiveConfig = await loadEffectiveConfig(scanOptions);
      const result = await runScanCommand({ ...scanOptions, effectiveConfig });

      if (options.inferRuntime) {
        await runRuntimeInference(targetDir, result.snapshot.entries);
      }

      if (options.agentUi) {
        await runAgentConflictDetection(targetDir, options.quiet ?? false);
      }

      if (options.exportContext) {
        const { writeExportContext } = await import("./exportContext.js");
        const ctxPath = writeExportContext(effectiveConfig.rootDir, result.jsonPath, result.snapshot);
        if (!options.quiet) {
          console.log(`Export context: ${ctxPath}`);
        }
      }

      if (!options.quiet) {
        console.log(`Scanned ${result.totalFiles} files.`);
        if (result.markdownPath) {
          console.log(`Markdown: ${result.markdownPath}`);
        }
        if (result.jsonPath) {
          console.log(`JSON: ${result.jsonPath}`);
        }
      }

      if (options.watch) {
        const { ensureWatchAllowed } = await import("../engine/watchConfirm.js");
        await ensureWatchAllowed(effectiveConfig.rootDir, options.confirm === true);

        const { startWatcher } = await import("../engine/watcher.js");
        const sigOptions = {
          filter: (scanOptions.filter as "trivial" | "logic" | "all") ?? effectiveConfig.config.filter ?? "logic",
          trackTypes: effectiveConfig.config.trackTypes ?? false,
        };
        const controller = startWatcher({
          rootDir: effectiveConfig.rootDir,
          config: effectiveConfig,
          sigOptions,
          quiet: options.quiet ?? false,
          includeAgentNotes: options.includeAgentNotes === true,
        });

        const shutdown = async () => {
          await controller.stop();
          process.exit(0);
        };
        process.on("SIGINT", shutdown);
        process.on("SIGTERM", shutdown);

        await new Promise<void>(() => {});
      }
    });

  // Phase 4: audit command — deterministic, Zod-validated, hash-signed export
  program
    .command("audit")
    .argument("[targetDir]", "Directory to audit", ".")
    .addOption(new Option("--format <format>", "Output format").choices(["json", "text"]).default("json"))
    .option("--out <path>", "Write output to file instead of stdout")
    .action(async (targetDir: string, options: { format: "json" | "text"; out?: string }) => {
      const { runAuditCommand } = await import("./audit.js");
      const auditOpts: AuditOptions = { targetDir, format: options.format };
      if (options.out !== undefined) auditOpts.out = options.out;
      await runAuditCommand(auditOpts);
    });

  program
    .command("validate")
    .argument("[file]", "MEMO_LOG.json path to schema-check", "MEMO_LOG.json")
    .action(async (file: string) => {
      const { validateMemoryJsonFile } = await import("../engine/validate.js");
      const snapshot = validateMemoryJsonFile(file);
      process.stdout.write(`OK schema v${snapshot.version} entries=${snapshot.entries.length}\n`);
    });

  program
    .command("baseline")
    .argument("[targetDir]", "Directory to capture or inspect baselines", ".")
    .description(
      "Capture a review baseline before an agent works (no flags needed), or list, delete or verify baselines",
    )
    .option("-n, --name <name>", "Create a named baseline snapshot")
    .option("--replace", "Explicitly replace an existing baseline with the same name")
    .option("--list", "List available baselines in the project")
    .option("--delete <name>", "Delete a named baseline")
    .option("--verify <name>", "Verify a baseline and print its manifest digest")
    .option(
      "--expect <digest>",
      "With --verify, fail unless the manifest digest matches this pinned value",
    )
    .option("-c, --config [path]", "Config file path override")
    .addOption(
      new Option("-f, --format <format>", "Output format")
        .choices(["text", "json"])
        .default("text"),
    )
    .action(async (targetDir: string, options: BaselineCommandOptions) => {
      const format = options.format ?? "text";
      const configPath = normalizeOptional(options.config);

      const actionCount =
        (options.name !== undefined ? 1 : 0) +
        (options.list === true ? 1 : 0) +
        (options.delete !== undefined ? 1 : 0) +
        (options.verify !== undefined ? 1 : 0);

      if (actionCount > 1) {
        throw new CliError(
          "Use only one of --name, --list, --delete, or --verify per invocation.",
          ExitCode.ConfigError,
        );
      }
      if (options.expect !== undefined && options.verify === undefined) {
        throw new CliError(
          "--expect <digest> is only valid together with --verify <name>.",
          ExitCode.ConfigError,
        );
      }

      if (options.list) {
        const summaries = await listBaselines(targetDir);
        if (format === "json") {
          console.log(JSON.stringify({ baselines: summaries }, null, 2));
          return;
        }
        if (summaries.length === 0) {
          console.log("No baselines found.");
          return;
        }
        for (const item of summaries) {
          console.log(
            `${item.name}  files=${item.fileCount}  bytes=${item.totalBytes}  created=${item.createdAt}`,
          );
        }
        return;
      }

      if (options.delete !== undefined) {
        await deleteBaseline(targetDir, options.delete);
        if (format === "json") {
          console.log(JSON.stringify({ deleted: options.delete }, null, 2));
        } else {
          console.log(`Deleted baseline "${options.delete}".`);
        }
        return;
      }

      if (options.verify !== undefined) {
        const verified = await verifyBaseline(
          targetDir,
          options.verify,
          options.expect,
        );
        if (format === "json") {
          console.log(JSON.stringify(verified, null, 2));
        } else {
          console.log(`Baseline "${verified.name}" manifestDigest: ${verified.manifestDigest}`);
          console.log(
            options.expect !== undefined
              ? "Digest matches the pinned value."
              : "Digest is self-consistent. Pin it outside the repository to detect a full rewrite.",
          );
        }
        return;
      }

      if (actionCount === 0 && options.replace === true) {
        throw new CliError(
          "--replace needs an explicit --name <name>; the default timestamped baseline never overwrites.",
          ExitCode.ConfigError,
        );
      }
      const isDefaultCapture = actionCount === 0;
      const name = options.name ?? (await timestampedBaselineName(targetDir));
      const result = await createBaseline({
        targetDir,
        name,
        replace: Boolean(options.replace),
        ...(configPath !== undefined ? { config: configPath } : {}),
      });

      for (const warning of result.manifest.warnings) {
        console.warn(warning);
      }

      if (format === "json") {
        console.log(
          JSON.stringify(
            {
              name: result.manifest.name,
              replaced: result.replaced,
              fileCount: result.manifest.fileCount,
              totalBytes: result.manifest.totalBytes,
              skippedCount: result.manifest.skipped.length,
              manifestDigest: result.manifest.manifestDigest,
              manifestPath: result.manifestPath,
              ...(isDefaultCapture ? { next: NEXT_STEP_HINT.replace(/^Next: /, "") } : {}),
            },
            null,
            2,
          ),
        );
      } else {
        const verb = result.replaced ? "Replaced" : "Created";
        console.log(
          `${verb} baseline "${result.manifest.name}" (${result.manifest.fileCount} files, ${result.manifest.totalBytes} bytes).`,
        );
        if (isDefaultCapture) {
          console.log(NEXT_STEP_HINT);
        }
      }
    });

  const addContextOptions = (command: Command): Command =>
    command
      .option("--dir <path>", "Project directory", ".")
      .option("-t, --task <text>", "Task description (alternative to the positional argument)")
      .option("-b, --baseline <name>", "Baseline to compare against")
      .option(
        "--budget <tokens>",
        `Approximate token budget for the output, or "max" for the ${DEFAULT_CONTEXT_HARD_BYTE_LIMIT / 1024} KiB hard limit`,
        String(DEFAULT_CONTEXT_TOKEN_BUDGET),
      )
      .addOption(
        new Option("-f, --format <format>", "Output format").choices(["md", "json"]).default("md"),
      )
      .option("-o, --out <path>", "Write the report to a file inside the project instead of stdout")
      .option("-c, --config [path]", "Config file path override")
      .option(
        "--cache",
        "Use the on-disk structural parse cache (.memo-log/structural-cache.json). Off by default: cached analyses are not integrity-verified; ignored when --expect-digest is set",
      )
      .option(
        "--expect-digest <sha256>",
        "Require the baseline manifest digest to equal this value (64 hex characters) and verify its blobs",
      )
      .option(
        "--focus-path <path>",
        "Boost a file or directory in the ranking; repeat the flag for more (never excludes anything)",
        collectOption,
        [] as string[],
      )
      .option(
        "--focus-symbol <name>",
        "Boost an exact symbol or qualified name in the ranking; repeat the flag for more (never excludes anything)",
        collectOption,
        [] as string[],
      );

  addContextOptions(
    program
      .command("context")
      .argument("[task]", "What you are about to work on")
      .allowExcessArguments(false)
      .description(
        "Prepare task context before agent work (no baseline needed); with --baseline it reviews changes",
      ),
  ).action(async (task: string | undefined, options: ContextCommandOptions) => {
    await runContextCommand("context", task, options);
  });

  addContextOptions(
    program
      .command("review")
      .argument("[task]", "What the agent was asked to do")
      .allowExcessArguments(false)
      .description("Review what changed since the latest (or --baseline) baseline, grounded in source"),
  ).action(async (task: string | undefined, options: ContextCommandOptions) => {
    await runContextCommand("review", task, options);
  });

  program
    .command("mcp")
    .description("Run the read-only MCP server (stdio by default; --transport http for Streamable HTTP)")
    .addOption(new Option("--transport <transport>", "Transport").choices(["stdio", "http"]).default("stdio"))
    .option("--host <host>", "HTTP bind address (default 127.0.0.1); a non-loopback host requires a token")
    .option("--port <port>", "HTTP port (default 3847; 0 picks a free port)")
    .option(
      "--root <dir>",
      "Approved project root (default: current directory); repeat the flag for more",
      collectOption,
      [] as string[],
    )
    .option(
      "--allowed-host <host>",
      "Additional accepted Host header value for HTTP; repeat the flag for more",
      collectOption,
      [] as string[],
    )
    .option(
      "--auth-token-file <path>",
      "HTTP: read the bearer token (at least 32 characters) from this file; otherwise MEMO_LOG_MCP_TOKEN is used",
    )
    .option("--stateless", "HTTP: no sessions; a fresh server per request")
    // Rejected on purpose (see runMcpCommand); registered so the value is never echoed in a parse error.
    .addOption(new Option("--auth-token <value>").hideHelp())
    .addOption(new Option("--token <value>").hideHelp())
    .allowExcessArguments(false)
    .action(async (options: McpCommandOptions) => {
      await runMcpCommand(options);
    });

  return program;
};

async function runRuntimeInference(
  targetDir: string,
  entries: ReadonlyArray<{ ref?: unknown }>,
): Promise<void> {
  const { inferBatch, renderInferenceMarkdown } = await import("../engine/runtimeInference.js");
  const { parseFile } = await import("../parsers/index.js");
  const { assertPathWithinRoot, normalizeRelativePath, resolveSecureRoot } = await import("../security/pathGuards.js");
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { randomUUID } = await import("node:crypto");

  const absoluteTarget = path.resolve(targetDir);
  const secureRoot = await resolveSecureRoot(absoluteTarget);
  const filePaths: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (typeof entry.ref !== "string") continue;
    const m = entry.ref.match(/^\[(.+?):\d+/);
    if (!m?.[1]) continue;
    let rel = "";
    try {
      rel = normalizeRelativePath(m[1]);
      if (!rel || rel.includes("..")) continue;
    } catch {
      continue;
    }
    const fp = path.resolve(secureRoot, rel);
    try {
      assertPathWithinRoot(secureRoot, fp);
    } catch {
      continue;
    }
    if (!seen.has(fp)) {
      seen.add(fp);
      filePaths.push(fp);
    }
  }

  const maxInferenceFiles = 50;
  if (filePaths.length > maxInferenceFiles) {
    console.warn(`WARN: INFERENCE_FILE_CAP_APPLIED — omitted ${filePaths.length - maxInferenceFiles} file(s) beyond first ${maxInferenceFiles}.`);
  }

  const pairs: Array<{ parsed: ParsedFile; content: string }> = [];
  for (const fp of filePaths.slice(0, maxInferenceFiles)) {
    try {
      const rel = path.relative(secureRoot, fp);
      const content = await fs.readFile(fp, "utf8");
      const sizeBuf = Buffer.byteLength(content, "utf8");
      const parsed = await parseFile(rel, content, sizeBuf);
      pairs.push({ parsed, content });
    } catch { /* skip unreadable files */ }
  }

  const results = inferBatch(pairs, { timeoutMs: 2000 });
  const md = renderInferenceMarkdown(results);
  const outPath = path.join(secureRoot, "MEMO_LOG_INFERENCE.md");
  const tmpPath = `${outPath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmpPath, md, "utf8");
    await fs.rename(tmpPath, outPath);
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }
  console.log(`Runtime inference written to: ${outPath}`);
}

async function runAgentConflictDetection(targetDir: string, quiet: boolean): Promise<void> {
  const path = await import("node:path");
  const { runAgentUiWorkflow } = await import("../engine/agentUi.js");

  const absoluteTarget = path.resolve(targetDir);
  const result = await runAgentUiWorkflow(absoluteTarget);

  if (!quiet) {
    for (const warning of result.warnings) {
      console.warn(warning);
    }
    if (!result.previousSnapshotFound) {
      console.log("Agent UI baseline snapshot created. Re-run with --agent-ui after the next scan to detect conflicts.");
      return;
    }
    console.log(`Conflict report written to: ${result.reportPath}`);
    if (result.report === null) {
      console.warn("⚠ Conflict comparison skipped. See warnings above and MEMO_LOG_CONFLICTS.md");
    } else if (result.report.totalConflicts > 0) {
      console.warn(`⚠ ${result.report.totalConflicts} conflict(s) detected. Review MEMO_LOG_CONFLICTS.md`);
    } else {
      console.log("No conflicts detected.");
    }
  }
}

// Entry point for running the CLI
export const runCli = async (argv?: string[]): Promise<number> => {
  const program = buildProgram();

  try {
    const args = argv ?? process.argv.slice(2);  // Use provided args or process arguments
    await program.parseAsync(args, { from: "user" });  // Parse and execute commands
    return 0;  // Success exit code
  } catch (error: unknown) {
    const exitCode = toExitCode(error);  // Convert error to exit code
    if (exitCode !== 0) {
      printErrorIfNeeded(error);  // Print error message if needed
    }
    return exitCode;  // Return appropriate exit code
  }
};
