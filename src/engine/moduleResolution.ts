// Shared module-graph helpers.
//
// The graph is built exclusively from parsed relative imports. There is no
// heuristic resolution, no package.json lookup, and no network access: an
// import is either resolved to a file that the scan already parsed, or it is
// omitted from the internal graph.
import { join, posix } from "node:path";

import type { AstExtract } from "../types/scan.js";
import { writeFileAtomicSync } from "./atomicWrite.js";

export const DEPENDENCY_GRAPH_FILE = "MEMO_LOG_DEPS.md";

export function normalizeModulePath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

const RESOLVE_SUFFIXES = [
  "",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".pyi",
  ".rs",
  ".go",
] as const;

const INDEX_SUFFIXES = [
  "/index.ts",
  "/index.tsx",
  "/index.js",
  "/index.jsx",
] as const;

const JS_EXTENSION_REWRITES: ReadonlyArray<{
  ext: string;
  replacements: readonly string[];
}> = [
  { ext: ".js", replacements: [".ts", ".tsx"] },
  { ext: ".jsx", replacements: [".tsx", ".ts"] },
  { ext: ".mjs", replacements: [".mts"] },
  { ext: ".cjs", replacements: [".cts"] },
];

export function resolveImportPath(
  base: string,
  files: ReadonlySet<string>,
): string | undefined {
  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = `${base}${suffix}`;
    if (files.has(candidate)) {
      return candidate;
    }
  }
  for (const rule of JS_EXTENSION_REWRITES) {
    if (base.endsWith(rule.ext)) {
      const stem = base.slice(0, -rule.ext.length);
      for (const replacement of rule.replacements) {
        const candidate = `${stem}${replacement}`;
        if (files.has(candidate)) {
          return candidate;
        }
      }
    }
  }
  for (const suffix of INDEX_SUFFIXES) {
    const candidate = `${base}${suffix}`;
    if (files.has(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export interface ModuleEdge {
  from: string;
  to: string;
}

/**
 * Resolve every relative import to a parsed file. Returns importer -> imported
 * edges in deterministic order.
 */
export function buildModuleEdges(
  extracts: readonly AstExtract[],
): ModuleEdge[] {
  const files = new Set(extracts.map((extract) => normalizeModulePath(extract.file)));
  const edges: ModuleEdge[] = [];
  const seen = new Set<string>();

  for (const extract of [...extracts].sort((a, b) => a.file.localeCompare(b.file))) {
    const importer = normalizeModulePath(extract.file);
    const fromDir = posix.dirname(importer);
    for (const spec of [...extract.imports].sort((a, b) => a.localeCompare(b))) {
      if (!spec.startsWith(".")) {
        continue;
      }
      const base = posix.normalize(posix.join(fromDir, spec));
      const resolved = resolveImportPath(base, files);
      if (!resolved || resolved === importer) {
        continue;
      }
      const key = `${importer}\u0000${resolved}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      edges.push({ from: importer, to: resolved });
    }
  }

  edges.sort((a, b) => {
    const byFrom = a.from.localeCompare(b.from);
    if (byFrom !== 0) return byFrom;
    return a.to.localeCompare(b.to);
  });
  return edges;
}

/** Number of internal files that import each file. */
export function buildDependencyCounts(
  extracts: readonly AstExtract[],
): Map<string, number> {
  const dependents = new Map<string, Set<string>>();
  for (const edge of buildModuleEdges(extracts)) {
    const existing = dependents.get(edge.to) ?? new Set<string>();
    existing.add(edge.from);
    dependents.set(edge.to, existing);
  }

  const counts = new Map<string, number>();
  for (const [file, importers] of dependents) {
    counts.set(file, importers.size);
  }
  return counts;
}

export interface ModuleGraph {
  nodes: string[];
  edges: ModuleEdge[];
  /** Maximum number of edges traversed from the selected roots. */
  maxDepth?: number | undefined;
}

export interface BuildModuleGraphOptions {
  maxDepth?: number | undefined;
}

/**
 * Build a deterministic module graph. When maxDepth is supplied, the graph is
 * limited to that many import hops from entry files (files that are not
 * imported by another parsed file). If every file participates in a cycle, the
 * lexicographically first files are used as roots so output is still stable.
 */
export function buildModuleGraph(
  extracts: readonly AstExtract[],
  options: BuildModuleGraphOptions = {},
): ModuleGraph {
  const allNodes = [...new Set(extracts.map((extract) => normalizeModulePath(extract.file)))]
    .sort((a, b) => a.localeCompare(b));
  const allEdges = buildModuleEdges(extracts);

  if (options.maxDepth === undefined) {
    return {
      nodes: allNodes,
      edges: allEdges,
    };
  }

  const maxDepth = Math.max(0, Math.floor(options.maxDepth));
  const incoming = new Map<string, number>();
  for (const node of allNodes) {
    incoming.set(node, 0);
  }
  for (const edge of allEdges) {
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
  }

  const roots = allNodes.filter((node) => (incoming.get(node) ?? 0) === 0);
  const selectedRoots = roots.length > 0 ? roots : allNodes.slice(0, 1);

  const adjacency = new Map<string, string[]>();
  for (const node of allNodes) {
    adjacency.set(node, []);
  }
  for (const edge of allEdges) {
    const targets = adjacency.get(edge.from);
    if (targets) {
      targets.push(edge.to);
    }
  }

  const depthByNode = new Map<string, number>();
  const queue: string[] = [];
  for (const root of selectedRoots) {
    if (!depthByNode.has(root)) {
      depthByNode.set(root, 0);
      queue.push(root);
    }
  }

  const includedEdges: ModuleEdge[] = [];
  let cursor = 0;
  while (cursor < queue.length) {
    const node = queue[cursor];
    cursor += 1;
    if (node === undefined) {
      continue;
    }
    const depth = depthByNode.get(node) ?? 0;
    if (depth >= maxDepth) {
      continue;
    }
    for (const target of adjacency.get(node) ?? []) {
      includedEdges.push({ from: node, to: target });
      if (!depthByNode.has(target)) {
        depthByNode.set(target, depth + 1);
        queue.push(target);
      }
    }
  }

  includedEdges.sort((a, b) => {
    const byFrom = a.from.localeCompare(b.from);
    if (byFrom !== 0) return byFrom;
    return a.to.localeCompare(b.to);
  });

  const nodes = [...depthByNode.keys()].sort((a, b) => a.localeCompare(b));
  return {
    nodes,
    edges: includedEdges,
    maxDepth,
  };
}

function escapeMermaidLabel(label: string): string {
  return label.replace(/\\/g, "\\\\").replace(/"/g, "&quot;");
}

export function renderMermaidGraph(graph: ModuleGraph): string {
  const nodeIds = new Map<string, string>();
  graph.nodes.forEach((node, index) => {
    nodeIds.set(node, `n${index}`);
  });

  const lines: string[] = ["flowchart LR"];
  for (const node of graph.nodes) {
    lines.push(`  ${nodeIds.get(node)}["${escapeMermaidLabel(node)}"]`);
  }
  for (const edge of graph.edges) {
    const from = nodeIds.get(edge.from);
    const to = nodeIds.get(edge.to);
    if (from && to) {
      lines.push(`  ${from} --> ${to}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export interface RenderDependencyMarkdownOptions {
  maxDepth?: number | undefined;
}

export function renderDependencyMarkdown(
  graph: ModuleGraph,
  options: RenderDependencyMarkdownOptions = {},
): string {
  const lines: string[] = [
    "# Module Dependency Graph",
    "",
    "> Generated deterministically from parsed relative imports. No LLM calls, no network, no inferred edges.",
    "",
    `- **Files:** ${graph.nodes.length}`,
    `- **Internal edges:** ${graph.edges.length}`,
  ];

  if (options.maxDepth !== undefined) {
    lines.push(`- **Depth limit:** ${options.maxDepth}`);
  }

  lines.push("", "```mermaid", renderMermaidGraph(graph).trimEnd(), "```", "");
  return lines.join("\n");
}

export interface DependencyGraphWriteResult {
  path: string;
  graph: ModuleGraph;
}

export function writeDependencyGraph(
  rootDir: string,
  extracts: readonly AstExtract[],
  options: BuildModuleGraphOptions = {},
): DependencyGraphWriteResult {
  const graph = buildModuleGraph(extracts, options);
  const outputPath = join(rootDir, DEPENDENCY_GRAPH_FILE);
  writeFileAtomicSync(outputPath, `${renderDependencyMarkdown(graph, options)}\n`);
  return { path: outputPath, graph };
}
