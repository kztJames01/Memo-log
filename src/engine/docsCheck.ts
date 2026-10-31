// Deterministic documentation-coverage checks for CI (`scan --check-docs`).
//
// A changed file is considered documented when every tracked export in that
// file has a non-empty JSDoc/TSDoc/docstring description extracted by the
// parser. No git history, network access, or model calls are involved.
import { z } from "zod";

import type { DiffResult } from "./diff.js";
import { normalizeModulePath } from "./moduleResolution.js";
import type { AstExtract } from "../types/scan.js";

export const DocsCheckViolationSchema = z
  .object({
    path: z.string().min(1),
    changeType: z.enum(["ADDED", "MODIFIED"]),
    missingDocs: z.array(z.string().min(1)),
    documented: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  })
  .strict();

export const DocsCheckResultSchema = z
  .object({
    kind: z.literal("memo-log-docs-check"),
    schema: z.literal(1),
    ok: z.boolean(),
    criticalPaths: z.array(z.string().min(1)),
    checkedFiles: z.number().int().nonnegative(),
    documentedExports: z.number().int().nonnegative(),
    totalExports: z.number().int().nonnegative(),
    coverage: z.number().min(0).max(1),
    violations: z.array(DocsCheckViolationSchema),
  })
  .strict();

export type DocsCheckResult = z.infer<typeof DocsCheckResultSchema>;
export type DocsCheckViolation = z.infer<typeof DocsCheckViolationSchema>;

export interface DocsCheckOptions {
  criticalPaths: readonly string[];
  requireDocComments?: boolean | undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

/**
 * Convert a small, documented glob subset to a RegExp:
 * - `**` matches any number of path segments
 * - `*` matches within one segment
 * - `?` matches one non-separator character
 */
export function globToRegExp(glob: string): RegExp {
  const normalized = normalizeModulePath(glob.trim()).replace(/^\.\//, "");
  let expression = "^";

  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index] ?? "";
    const next = normalized[index + 1] ?? "";

    if (character === "*" && next === "*") {
      const afterDoubleStar = normalized[index + 2] ?? "";
      if (afterDoubleStar === "/") {
        expression += "(?:.*/)?";
        index += 2;
      } else {
        expression += ".*";
        index += 1;
      }
      continue;
    }

    if (character === "*") {
      expression += "[^/]*";
      continue;
    }

    if (character === "?") {
      expression += "[^/]";
      continue;
    }

    expression += escapeRegExp(character);
  }

  expression += "$";
  return new RegExp(expression);
}

export function matchesCriticalPath(
  filePath: string,
  patterns: readonly string[],
): boolean {
  const normalized = normalizeModulePath(filePath);
  return patterns.some((pattern) => globToRegExp(pattern).test(normalized));
}

export function evaluateDocsCoverage(
  diffResult: DiffResult,
  extracts: readonly AstExtract[],
  options: DocsCheckOptions,
): DocsCheckResult {
  const requireDocs = options.requireDocComments ?? true;
  const extractByPath = new Map<string, AstExtract>();
  for (const extract of extracts) {
    extractByPath.set(normalizeModulePath(extract.file), extract);
  }

  const violations: DocsCheckViolation[] = [];
  let checkedFiles = 0;
  let documentedExports = 0;
  let totalExports = 0;

  const changed = [...diffResult.changes]
    .filter((change) => change.changeType === "ADDED" || change.changeType === "MODIFIED")
    .sort((a, b) => a.path.localeCompare(b.path));

  for (const change of changed) {
    const path = normalizeModulePath(change.path);
    if (!matchesCriticalPath(path, options.criticalPaths)) {
      continue;
    }

    const extract = extractByPath.get(path);
    if (!extract || extract.exports.length === 0) {
      continue;
    }

    checkedFiles += 1;
    totalExports += extract.exports.length;

    const missingDocs = requireDocs
      ? extract.exports
          .filter((exp) => (exp.doc ?? "").trim().length === 0)
          .map((exp) => exp.name)
          .sort((a, b) => a.localeCompare(b))
      : [];

    documentedExports += extract.exports.length - missingDocs.length;

    if (missingDocs.length > 0) {
      violations.push({
        path,
        changeType: change.changeType === "ADDED" ? "ADDED" : "MODIFIED",
        missingDocs,
        documented: extract.exports.length - missingDocs.length,
        total: extract.exports.length,
      });
    }
  }

  violations.sort((a, b) => a.path.localeCompare(b.path));
  const coverage = totalExports > 0 ? documentedExports / totalExports : 1;

  return DocsCheckResultSchema.parse({
    kind: "memo-log-docs-check",
    schema: 1,
    ok: violations.length === 0,
    criticalPaths: [...options.criticalPaths].sort((a, b) => a.localeCompare(b)),
    checkedFiles,
    documentedExports,
    totalExports,
    coverage: Math.round(coverage * 1_000_000) / 1_000_000,
    violations,
  });
}

export function renderDocsCheck(result: DocsCheckResult): string {
  const lines: string[] = [];
  if (result.ok) {
    lines.push(
      `Docs check passed: ${result.checkedFiles} critical file(s) checked, ${result.documentedExports}/${result.totalExports} exports documented.`,
    );
    return lines.join("\n");
  }

  lines.push(
    `Docs check failed: ${result.violations.length} critical file(s) have undocumented exports.`,
  );
  for (const violation of result.violations) {
    lines.push(
      `- ${violation.path} (${violation.changeType}): missing docs for ${violation.missingDocs
        .map((name) => `\`${name}\``)
        .join(", ")}`,
    );
  }
  return lines.join("\n");
}

// Whole-tree compliance reporting.
//
// `--check-docs` only inspects files changed in the current diff, which is the
// right default for PR gates. Compliance mode answers the broader question:
// "how much of the critical surface is documented right now?" It never looks at
// git history and never writes files.

export const DocsComplianceFileSchema = z
  .object({
    path: z.string().min(1),
    documented: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    missingDocs: z.array(z.string().min(1)),
  })
  .strict();

export const DocsComplianceResultSchema = z
  .object({
    kind: z.literal("memo-log-docs-compliance"),
    schema: z.literal(1),
    ok: z.boolean(),
    criticalPaths: z.array(z.string().min(1)),
    criticalFiles: z.number().int().nonnegative(),
    documentedExports: z.number().int().nonnegative(),
    totalExports: z.number().int().nonnegative(),
    coverage: z.number().min(0).max(1),
    uncoveredFiles: z.array(DocsComplianceFileSchema),
  })
  .strict();

export type DocsComplianceResult = z.infer<typeof DocsComplianceResultSchema>;
export type DocsComplianceFile = z.infer<typeof DocsComplianceFileSchema>;

export interface ComplianceOptions {
  criticalPaths: readonly string[];
  requireDocComments?: boolean | undefined;
}

export function evaluateCompliance(
  extracts: readonly AstExtract[],
  options: ComplianceOptions,
): DocsComplianceResult {
  const requireDocs = options.requireDocComments ?? true;
  const uncoveredFiles: DocsComplianceFile[] = [];
  let criticalFiles = 0;
  let documentedExports = 0;
  let totalExports = 0;

  const sorted = [...extracts].sort((a, b) => a.file.localeCompare(b.file));
  for (const extract of sorted) {
    const path = normalizeModulePath(extract.file);
    if (!matchesCriticalPath(path, options.criticalPaths)) {
      continue;
    }
    if (extract.exports.length === 0) {
      continue;
    }

    criticalFiles += 1;
    totalExports += extract.exports.length;

    const missingDocs = requireDocs
      ? extract.exports
          .filter((exp) => (exp.doc ?? "").trim().length === 0)
          .map((exp) => exp.name)
          .sort((a, b) => a.localeCompare(b))
      : [];

    documentedExports += extract.exports.length - missingDocs.length;
    if (missingDocs.length > 0) {
      uncoveredFiles.push({
        path,
        documented: extract.exports.length - missingDocs.length,
        total: extract.exports.length,
        missingDocs,
      });
    }
  }

  const coverage = totalExports > 0 ? documentedExports / totalExports : 1;

  return DocsComplianceResultSchema.parse({
    kind: "memo-log-docs-compliance",
    schema: 1,
    ok: uncoveredFiles.length === 0,
    criticalPaths: [...options.criticalPaths].sort((a, b) => a.localeCompare(b)),
    criticalFiles,
    documentedExports,
    totalExports,
    coverage: Math.round(coverage * 1_000_000) / 1_000_000,
    uncoveredFiles,
  });
}

export function renderCompliance(result: DocsComplianceResult): string {
  const percent = (result.coverage * 100).toFixed(2);
  const lines: string[] = [
    `Documentation coverage: ${percent}% (${result.documentedExports}/${result.totalExports} exports in ${result.criticalFiles} critical file(s)).`,
  ];

  if (result.uncoveredFiles.length === 0) {
    lines.push("All critical exports are documented.");
    return lines.join("\n");
  }

  lines.push("", "Uncovered critical files:");
  for (const file of result.uncoveredFiles) {
    lines.push(
      `- ${file.path}: ${file.documented}/${file.total} documented; missing ${file.missingDocs
        .map((name) => `\`${name}\``)
        .join(", ")}`,
    );
  }
  return lines.join("\n");
}
