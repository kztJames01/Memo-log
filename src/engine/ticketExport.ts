// One-way ticket export.
//
// Export is a pure file operation: it writes deterministic GitHub issue drafts
// and a ready-to-run `gh` script. It never calls the network and never executes
// `gh`. Running the script is an explicit human action outside memo-log.
import { mkdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { writeFileAtomicSync } from "./atomicWrite.js";
import { listCards, renderCardsMarkdown } from "./cards.js";
import { loadTickets } from "./tickets.js";
import type { Category } from "../types/categories.js";
import type { Ticket, TicketState } from "../types/ticket.js";

export const EXPORTS_DIR = ".memo-log/exports";

export interface TicketExportOptions {
  rootDir: string;
  state?: TicketState | undefined;
  category?: Category | undefined;
  outDir?: string | undefined;
}

export interface GithubIssueDraft {
  ticketId: string;
  title: string;
  labels: string[];
  marker: string;
  body: string;
}

export interface GithubExportResult {
  directory: string;
  issues: Array<{
    ticketId: string;
    title: string;
    labels: string[];
    bodyFile: string;
    jsonFile: string;
    marker: string;
  }>;
  indexFile: string;
  scriptFile: string;
}

export function githubTicketMarker(ticketId: string): string {
  return `<!-- memo-log-ticket:${ticketId} -->`;
}

export function buildGithubIssue(ticket: Ticket): GithubIssueDraft {
  const lines: string[] = [
    githubTicketMarker(ticket.id),
    "",
    `# ${ticket.title}`,
    "",
    "Deterministic ticket exported by memo-log. Facts only; no model output.",
    "",
    `- **Ticket:** \`${ticket.id}\``,
    `- **State:** ${ticket.state}`,
    ...(ticket.blockedReason !== undefined ? [`- **Blocked reason:** ${ticket.blockedReason}`] : []),
    `- **Impact score:** ${ticket.impactScore.toFixed(4)}`,
    `- **Session:** \`${ticket.sessionId ?? "none"}\``,
    `- **Created:** ${ticket.createdAt}`,
    "",
    "## Summary",
    "",
    ticket.summary,
    "",
    "## Changes",
    "",
  ];

  for (const change of ticket.changes) {
    lines.push(`- ${change.changeType} \`${change.path}\` (${change.category}, score ${change.impactScore.toFixed(4)})`);
    if (change.exportsAdded.length > 0) {
      lines.push(`  - added exports: ${change.exportsAdded.map((name) => `\`${name}\``).join(", ")}`);
    }
    if (change.exportsRemoved.length > 0) {
      lines.push(`  - removed exports: ${change.exportsRemoved.map((name) => `\`${name}\``).join(", ")}`);
    }
    if (change.signaturesChanged.length > 0) {
      lines.push(`  - signatures changed: ${change.signaturesChanged.map((name) => `\`${name}\``).join(", ")}`);
    }
  }

  lines.push("", "## Checklist", "");
  for (const item of ticket.checklist) {
    lines.push(`- [${item.status === "done" ? "x" : " "}] ${item.text} ${item.ref}`);
  }

  if (ticket.artifacts.length > 0) {
    lines.push("", "## Artifacts", "");
    for (const artifact of ticket.artifacts) {
      lines.push(`- ${artifact.kind}: \`${artifact.path ?? artifact.ref ?? artifact.sha ?? ""}\``);
    }
  }

  lines.push("");
  const categories = [...new Set(ticket.changes.map((change) => change.category))]
    .sort((a, b) => a.localeCompare(b));
  const labels = ["memo-log", `state:${ticket.state}`, ...categories.map((category) => `category:${category}`)];

  return {
    ticketId: ticket.id,
    title: `[memo-log] ${ticket.title}`.slice(0, 200),
    labels,
    marker: githubTicketMarker(ticket.id),
    body: lines.join("\n"),
  };
}

function selectTickets(tickets: readonly Ticket[], options: TicketExportOptions): Ticket[] {
  return tickets
    .filter((ticket) => {
      if (options.state !== undefined && ticket.state !== options.state) {
        return false;
      }
      if (
        options.category !== undefined &&
        !ticket.changes.some((change) => change.category === options.category)
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function writeGithubExport(options: TicketExportOptions): GithubExportResult {
  const tickets = selectTickets(loadTickets(options.rootDir), options);
  const directory = options.outDir ?? join(options.rootDir, EXPORTS_DIR, "github");
  mkdirSync(directory, { recursive: true });

  const issues: GithubExportResult["issues"] = [];
  for (const ticket of tickets) {
    const draft = buildGithubIssue(ticket);
    const bodyFile = join(directory, `${ticket.id}.md`);
    const jsonFile = join(directory, `${ticket.id}.json`);
    writeFileAtomicSync(bodyFile, draft.body);
    writeFileAtomicSync(jsonFile, `${JSON.stringify(draft, null, 2)}\n`);
    issues.push({
      ticketId: ticket.id,
      title: draft.title,
      labels: draft.labels,
      bodyFile,
      jsonFile,
      marker: draft.marker,
    });
  }

  const indexFile = join(directory, "index.json");
  writeFileAtomicSync(
    indexFile,
    `${JSON.stringify(
      {
        kind: "memo-log-github-export",
        schema: 1,
        count: issues.length,
        issues: issues.map((issue) => ({
          ticketId: issue.ticketId,
          title: issue.title,
          labels: issue.labels,
          bodyFile: relative(directory, issue.bodyFile).replace(/\\/g, "/"),
          jsonFile: relative(directory, issue.jsonFile).replace(/\\/g, "/"),
          marker: issue.marker,
        })),
      },
      null,
      2,
    )}\n`,
  );

  const scriptFile = join(directory, "gh-commands.sh");
  const scriptLines = [
    "#!/usr/bin/env bash",
    "# Generated by memo-log. Review before running. This script is not executed by memo-log.",
    "set -euo pipefail",
    "",
    "# Resolve --body-file paths relative to this script, not the caller's cwd.",
    'cd -- "$(dirname -- "$0")"',
    "",
    "# Each command creates one GitHub issue. Re-running creates duplicates unless you",
    "# first search for the marker comment shown above each command.",
    "",
  ];
  for (const issue of issues) {
    const body = relative(directory, issue.bodyFile).replace(/\\/g, "/");
    scriptLines.push(
      `# ${issue.marker}`,
      `gh issue create --title ${shellQuote(issue.title)} --body-file ${shellQuote(body)} --label ${issue.labels
        .map((label) => shellQuote(label))
        .join(" --label ")}`,
      "",
    );
  }
  writeFileAtomicSync(scriptFile, scriptLines.join("\n"));

  return { directory, issues, indexFile, scriptFile };
}

export function renderGithubExport(result: GithubExportResult): string {
  if (result.issues.length === 0) {
    return "No tickets matched the export filter.";
  }
  const lines = [
    `Exported ${result.issues.length} ticket(s) to ${result.directory}`,
    `Index: ${result.indexFile}`,
    `Script (not executed): ${result.scriptFile}`,
  ];
  for (const issue of result.issues) {
    lines.push(`- ${issue.ticketId} → ${issue.bodyFile}`);
  }
  return lines.join("\n");
}

export function writeMarkdownExport(options: TicketExportOptions): string {
  const tickets = selectTickets(loadTickets(options.rootDir), options);
  const target = options.outDir ?? join(options.rootDir, EXPORTS_DIR, "TICKETS_EXPORT.md");
  mkdirSync(dirname(target), { recursive: true });

  const lines = [
    "# Ticket export",
    "",
    "Deterministic export generated by memo-log. Facts only.",
    "",
  ];
  for (const ticket of tickets) {
    const draft = buildGithubIssue(ticket);
    lines.push(draft.body, "", "---", "");
  }
  const cards = listCards(options.rootDir);
  if (cards.length > 0) {
    lines.push(renderCardsMarkdown(cards), "");
  }
  writeFileAtomicSync(target, lines.join("\n"));
  return target;
}
