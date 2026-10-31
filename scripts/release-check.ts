// Pre-publish validation for memo-log.
//
// Every check runs locally against a temporary fixture. Nothing here touches the
// network, a model, or the user's repository. Run with `npm run release:check`.
//
// Checks map to the ML-D5 done-when list:
//   1. zero-network grep
//   2. determinism diff
//   3. reference enforcement
//   4. security bounds
//   5. schema validation
//   6. quiet-mode CI output
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import { runCli } from "../src/cli/runCli.js";
import { loadEffectiveConfig } from "../src/engine/config.js";
import { validateMemoryJsonFile } from "../src/engine/validate.js";
import { loadTickets } from "../src/engine/tickets.js";
import { buildQueryPayload } from "../src/cli/query.js";
import { buildGithubIssue } from "../src/engine/ticketExport.js";
import {
  assertPathWithinRoot,
  isPathWithinRoot,
  normalizeRelativePath,
  SecurityPathError,
} from "../src/security/pathGuards.js";
import { TicketSchema } from "../src/types/ticket.js";

interface CheckResult {
  name: string;
  ok: boolean;
  details: string[];
}

const REFERENCE_PATTERN = /^\[.+:\d+(?::\d+)?\]$/;

function pass(name: string, details: string[] = []): CheckResult {
  return { name, ok: true, details };
}

function fail(name: string, details: string[]): CheckResult {
  return { name, ok: false, details };
}

function captureStdout(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  return {
    chunks,
    restore: () => {
      process.stdout.write = original;
    },
  };
}

async function runSilently(args: string[]): Promise<number> {
  const capture = captureStdout();
  try {
    return await runCli(args);
  } finally {
    capture.restore();
  }
}

async function writeFixtureFile(root: string, relativePath: string, content: string): Promise<void> {
  const target = join(root, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
}

async function listSourceFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === "node_modules" || entry.name === "dist") {
      continue;
    }
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listSourceFiles(full)));
    } else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))) {
      files.push(full);
    }
  }
  return files;
}

// ---------------------------------------------------------------------------
// 1. Zero network
// ---------------------------------------------------------------------------

const NETWORK_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "fetch()", pattern: /\bfetch\s*\(/ },
  { label: "node:http(s)", pattern: /from\s+["']node:(?:http|https|http2)["']/ },
  { label: "node:net/tls/dgram", pattern: /from\s+["']node:(?:net|tls|dgram)["']/ },
  { label: "require http(s)", pattern: /require\(\s*["'](?:node:)?(?:http|https|http2)["']\s*\)/ },
  { label: "outbound http request", pattern: /\b(?:http|https)\.(?:request|get)\s*\(/ },
  { label: "outbound connect", pattern: /\b(?:net|tls)\.connect\s*\(/ },
  { label: "createConnection", pattern: /\bcreateConnection\s*\(/ },
  { label: "axios", pattern: /\baxios\b/ },
  { label: "undici", pattern: /\bundici\b/ },
  { label: "XMLHttpRequest", pattern: /\bXMLHttpRequest\b/ },
  { label: "WebSocket", pattern: /\bnew\s+WebSocket\b/ },
];

// The opt-in MCP Streamable HTTP transport must create an inbound listener.
// It is the only file allowed to import node:http, and every outbound client
// API remains banned everywhere (including this file).
const INBOUND_HTTP_ALLOWLIST = new Set(["src/mcp/http.ts"]);

async function checkZeroNetwork(): Promise<CheckResult> {
  const violations: string[] = [];
  for (const root of ["src", "packages/vscode-extension/src"]) {
    for (const file of await listSourceFiles(root)) {
      const text = await readFile(file, "utf8");
      const lines = text.split("\n");
      const relativeFile = relative(process.cwd(), file).split("\\").join("/");
      const isInboundTransport = INBOUND_HTTP_ALLOWLIST.has(relativeFile);
      lines.forEach((line, index) => {
        for (const { label, pattern } of NETWORK_PATTERNS) {
          if (isInboundTransport && label === "node:http(s)") {
            continue;
          }
          if (pattern.test(line)) {
            violations.push(`${file}:${index + 1}: ${label}: ${line.trim()}`);
          }
        }
      });
    }
  }

  if (violations.length > 0) {
    return fail("zero-network", violations);
  }
  return pass("zero-network", [
    "no outbound network APIs in src/ or the extension",
    "node:http is limited to the opt-in inbound MCP transport",
  ]);
}

// ---------------------------------------------------------------------------
// Fixture used by the remaining checks
// ---------------------------------------------------------------------------

interface Fixture {
  root: string;
  ticketCount: number;
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "memo-log-release-"));
  await runSilently(["init", root]);
  await writeFixtureFile(
    root,
    "src/auth/login.ts",
    [
      "/** Authenticate a user. */",
      "export function login(email: string): string {",
      "  return email;",
      "}",
      "",
    ].join("\n"),
  );
  await writeFixtureFile(
    root,
    "src/util/math.ts",
    ["/** Add two numbers. */", "export function add(a: number, b: number): number {", "  return a + b;", "}", ""].join("\n"),
  );
  await runSilently(["scan", root, "--format", "both", "--quiet"]);

  await runSilently(["session", "start", "release validation", "-C", root, "--json"]);
  await writeFixtureFile(
    root,
    "src/auth/login.ts",
    [
      "/** Authenticate a user with a password. */",
      "export function login(email: string, password: string): string {",
      "  return email && password;",
      "}",
      "export function logout(): void {}",
      "",
    ].join("\n"),
  );
  await runSilently(["session", "end", "-C", root, "--json"]);

  return { root, ticketCount: loadTickets(root).length };
}

// ---------------------------------------------------------------------------
// 2. Determinism
// ---------------------------------------------------------------------------

function normalizeSnapshot(text: string, root: string): string {
  const parsed = JSON.parse(text) as Record<string, unknown>;
  delete parsed["generatedAt"];
  delete parsed["targetDir"];
  if (Array.isArray(parsed["warnings"])) {
    parsed["warnings"] = (parsed["warnings"] as unknown[]).map((warning) =>
      String(warning).split(root).join("<root>"),
    );
  }
  return JSON.stringify(parsed, null, 2);
}

function normalizeMarkdown(text: string, root: string): string {
  return text
    .replace(/_Last generated: [^_]+_/g, "_Last generated: <timestamp>_")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<timestamp>")
    .split(root)
    .join("<root>");
}

async function checkDeterminism(_fixture: Fixture): Promise<CheckResult> {
  const details: string[] = [];
  // Scan output is intentionally stateful: the Markdown includes commit
  // suggestions for files that changed since the previous scan. Compare two
  // independent trees with identical inputs instead of rescanning one tree.
  const base = await mkdtemp(join(tmpdir(), "memo-log-determinism-"));

  try {
    const roots = [join(base, "a"), join(base, "b")];
    for (const root of roots) {
      await runSilently(["init", root]);
      await writeFixtureFile(
        root,
        "src/auth/login.ts",
        [
          "/** Authenticate a user. */",
          "export function login(email: string): string {",
          "  return email;",
          "}",
          "",
        ].join("\n"),
      );
      await writeFixtureFile(
        root,
        "src/util/math.ts",
        [
          "/** Add two numbers. */",
          "export function add(a: number, b: number): number {",
          "  return a + b;",
          "}",
          "",
        ].join("\n"),
      );
      await runSilently(["scan", root, "--format", "both", "--quiet"]);
    }

    const [firstRoot, secondRoot] = roots as [string, string];
    const firstJson = normalizeSnapshot(
      await readFile(join(firstRoot, "MEMO_LOG.json"), "utf8"),
      firstRoot,
    );
    const secondJson = normalizeSnapshot(
      await readFile(join(secondRoot, "MEMO_LOG.json"), "utf8"),
      secondRoot,
    );
    if (firstJson !== secondJson) {
      details.push("MEMO_LOG.json differs across identical trees");
    }

    const firstMd = normalizeMarkdown(
      await readFile(join(firstRoot, "MEMO_LOG.md"), "utf8"),
      firstRoot,
    );
    const secondMd = normalizeMarkdown(
      await readFile(join(secondRoot, "MEMO_LOG.md"), "utf8"),
      secondRoot,
    );
    if (firstMd !== secondMd) {
      details.push("MEMO_LOG.md differs across identical trees");
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }

  const tickets = loadTickets(_fixture.root);
  if (tickets.length === 0) {
    details.push("fixture produced no ticket, so ticket determinism could not be checked");
  } else {
    const first = buildGithubIssue(tickets[0]!);
    const second = buildGithubIssue(tickets[0]!);
    if (JSON.stringify(first) !== JSON.stringify(second)) {
      details.push("buildGithubIssue is not deterministic");
    }
  }

  return details.length === 0
    ? pass("determinism", ["identical trees produce identical output; ticket rendering is stable"])
    : fail("determinism", details);
}

// ---------------------------------------------------------------------------
// 3. Reference enforcement
// ---------------------------------------------------------------------------

async function checkReferences(fixture: Fixture): Promise<CheckResult> {
  const details: string[] = [];
  const tickets = loadTickets(fixture.root);

  if (tickets.length === 0) {
    return fail("references", ["fixture produced no ticket to inspect"]);
  }

  for (const ticket of tickets) {
    if (ticket.checklist.length === 0) {
      details.push(`${ticket.id}: checklist is empty`);
    }
    for (const item of ticket.checklist) {
      if (!REFERENCE_PATTERN.test(item.ref)) {
        details.push(`${ticket.id}/${item.id}: invalid ref "${item.ref}"`);
      }
      if (item.verified !== true) {
        details.push(`${ticket.id}/${item.id}: checklist item is not verified`);
      }
    }
  }

  const loaded = await loadEffectiveConfig({ targetDir: fixture.root });
  const query = buildQueryPayload({
    rootDir: loaded.rootDir,
    jsonPath: loaded.config.output.json,
    limit: 20,
  });
  for (const entry of query.entries) {
    if (!REFERENCE_PATTERN.test(entry.ref)) {
      details.push(`query entry ${entry.kind}: invalid ref "${entry.ref}"`);
    }
  }

  return details.length === 0
    ? pass("references", [`${tickets.length} ticket(s) and ${query.entries.length} query entry(ies) anchored`])
    : fail("references", details);
}

// ---------------------------------------------------------------------------
// 4. Security bounds
// ---------------------------------------------------------------------------

async function checkSecurity(): Promise<CheckResult> {
  const details: string[] = [];
  const root = "/tmp/memo-log-security-root";

  try {
    assertPathWithinRoot(root, join(root, "src", "ok.ts"));
  } catch {
    details.push("assertPathWithinRoot rejected a legitimate child path");
  }

  try {
    assertPathWithinRoot(root, join(root, "..", "escape.ts"));
    details.push("assertPathWithinRoot accepted a parent-traversal path");
  } catch (error) {
    if (!(error instanceof SecurityPathError)) {
      details.push("parent traversal did not raise SecurityPathError");
    }
  }

  if (isPathWithinRoot(root, join(root, "..", "escape.ts"))) {
    details.push("isPathWithinRoot accepted a path outside the root");
  }

  try {
    normalizeRelativePath("src/\u0000/evil.ts");
    details.push("normalizeRelativePath accepted a null byte");
  } catch (error) {
    if (!(error instanceof SecurityPathError)) {
      details.push("null byte did not raise SecurityPathError");
    }
  }

  const extensionPackage = JSON.parse(
    await readFile(join("packages", "vscode-extension", "package.json"), "utf8"),
  ) as {
    capabilities?: { untrustedWorkspaces?: { supported?: boolean } };
  };
  if (extensionPackage.capabilities?.untrustedWorkspaces?.supported !== false) {
    details.push("extension does not declare untrustedWorkspaces.supported = false");
  }

  const extensionSources = await listSourceFiles("packages/vscode-extension/src");
  for (const file of extensionSources) {
    const text = await readFile(file, "utf8");
    if (/\beval\s*\(/.test(text) || /\bnew\s+Function\s*\(/.test(text)) {
      details.push(`${relative(process.cwd(), file)} uses eval or new Function`);
    }
  }

  const argsGuard = await readFile(
    join("packages", "vscode-extension", "src", "securityUtils.ts"),
    "utf8",
  );
  if (!argsGuard.includes('new Set(["scan", "audit"])')) {
    details.push("extension CLI allow-list no longer restricts to scan/audit");
  }

  return details.length === 0
    ? pass("security", ["path guards, no eval, trusted-workspace only"])
    : fail("security", details);
}

// ---------------------------------------------------------------------------
// 5. Schema validation
// ---------------------------------------------------------------------------

async function checkSchema(fixture: Fixture): Promise<CheckResult> {
  const details: string[] = [];

  try {
    validateMemoryJsonFile(join(fixture.root, "MEMO_LOG.json"));
  } catch (error) {
    details.push(`MEMO_LOG.json failed schema validation: ${String(error)}`);
  }

  const tickets = loadTickets(fixture.root);
  for (const ticket of tickets) {
    if (!TicketSchema.safeParse(ticket).success) {
      details.push(`${ticket.id} failed TicketSchema`);
    }
  }

  const config = JSON.parse(await readFile(join(fixture.root, ".memolog.json"), "utf8")) as unknown;
  if (typeof config !== "object" || config === null) {
    details.push(".memolog.json is not an object");
  }

  return details.length === 0
    ? pass("schema", [`MEMO_LOG.json and ${tickets.length} ticket(s) validated`])
    : fail("schema", details);
}

// ---------------------------------------------------------------------------
// 6. Quiet-mode CI output
// ---------------------------------------------------------------------------

async function checkQuietMode(fixture: Fixture): Promise<CheckResult> {
  const details: string[] = [];
  const capture = captureStdout();
  let exitCode: number;
  try {
    exitCode = await runCli(["scan", fixture.root, "--format", "both", "--quiet"]);
  } finally {
    capture.restore();
  }

  const output = capture.chunks.join("");
  if (exitCode !== 0) {
    details.push(`scan --quiet exited ${exitCode}`);
  }
  if (output.trim().length > 0) {
    details.push(`scan --quiet wrote ${output.length} byte(s) to stdout`);
  }

  // CI contract: `--check-docs --quiet` prints exactly one JSON object, even
  // when the check fails (exit 5).
  const docsCapture = captureStdout();
  let docsExit: number;
  try {
    docsExit = await runCli(["scan", fixture.root, "--check-docs", "--quiet"]);
  } finally {
    docsCapture.restore();
  }
  const docsOutput = docsCapture.chunks.join("").trim();
  if (docsExit !== 0 && docsExit !== 5) {
    details.push(`scan --check-docs --quiet exited ${docsExit}`);
  }
  try {
    const parsed = JSON.parse(docsOutput) as { kind?: unknown };
    if (parsed.kind !== "memo-log-docs-check") {
      details.push("--check-docs --quiet did not emit kind=memo-log-docs-check");
    }
  } catch {
    details.push("--check-docs --quiet did not emit a single JSON object");
  }

  return details.length === 0
    ? pass("quiet-mode", ["scan --quiet is silent; --check-docs --quiet emits one JSON object"])
    : fail("quiet-mode", details);
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const results: CheckResult[] = [];
  const fixture = await createFixture();

  try {
    results.push(await checkZeroNetwork());
    results.push(await checkDeterminism(fixture));
    results.push(await checkReferences(fixture));
    results.push(await checkSecurity());
    results.push(await checkSchema(fixture));
    results.push(await checkQuietMode(fixture));
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }

  const failed = results.filter((result) => !result.ok);
  for (const result of results) {
    process.stdout.write(`${result.ok ? "PASS" : "FAIL"}  ${result.name}\n`);
    for (const detail of result.details) {
      process.stdout.write(`      ${detail}\n`);
    }
  }

  process.stdout.write(
    `\n${results.length - failed.length}/${results.length} release checks passed.\n`,
  );
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

void main();
