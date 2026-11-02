// Deterministic Structural Graph Engine.
//
// Builds, incrementally updates, verifies, traverses, and renders the
// reference-anchored code-memory graph. Every node and edge comes strictly from
// parsed AST extracts, tickets, sessions, and user-authored cards.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import { reorderLongContext } from "../cli/exportContext.js";
import { writeFileAtomicSync } from "./atomicWrite.js";
import { cardHash, cardsForScope, loadCards, toPortableCard } from "./cards.js";
import { loadExtractsFromCache } from "./contextQuery.js";
import { CliError, ExitCode } from "./errors.js";
import { normalizeModulePath, resolveImportPath } from "./moduleResolution.js";
import { loadSession, loadCurrentSession } from "./sessions.js";
import { loadTickets } from "./tickets.js";
import type { PortableCard } from "../types/cards.js";
import {
  EDGE_TYPE_WEIGHTS,
  GRAPH_RANK_WEIGHTS,
  PersistedGraphSchema,
  type GraphEdge,
  type GraphEdgeType,
  type GraphNode,
  type GraphNodeKind,
  type PersistedGraph,
  type RankedGraphNode,
  type ScoreBreakdown,
} from "../types/graph.js";
import type { AstExtract } from "../types/scan.js";

export const GRAPH_PATH = ".memo-log/graph.json";
export const MAX_MERMAID_HOPS = 2;
export const MAX_MERMAID_NODES = 40;

export function graphPath(rootDir: string): string {
  return join(rootDir, GRAPH_PATH);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export function createNodeId(kind: GraphNodeKind, key: string, contentHash: string): string {
  return `${kind}:${key}:${contentHash.slice(0, 12)}`;
}

export function createEdgeId(
  type: GraphEdgeType,
  from: string,
  to: string,
  ref: string,
): { id: string; contentHash: string } {
  const contentHash = sha256(`${type}\0${from}\0${to}\0${ref}`);
  return {
    id: `E:${type}:${contentHash.slice(0, 12)}`,
    contentHash,
  };
}

export function computeGraphIntegrityHash(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  fileHashes: Readonly<Record<string, string>>,
): string {
  const sortedNodes = [...nodes].sort((a, b) => a.id.localeCompare(b.id));
  const sortedEdges = [...edges].sort((a, b) => a.id.localeCompare(b.id));
  const sortedFiles = Object.entries(fileHashes).sort(([a], [b]) => a.localeCompare(b));
  return sha256(
    JSON.stringify({
      nodes: sortedNodes.map((n) => [n.id, n.kind, n.key, n.ref, n.contentHash]),
      edges: sortedEdges.map((e) => [e.id, e.type, e.from, e.to, e.ref, e.contentHash]),
      files: sortedFiles,
    }),
  );
}

interface FileSubgraph {
  fileHash: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  fileNodeId: string;
}

function buildFileSubgraph(
  extract: AstExtract,
  allFiles: ReadonlySet<string>,
  fileNodeIdsByPath: ReadonlyMap<string, string>,
): FileSubgraph {
  const filePath = normalizeModulePath(extract.file);
  const fileHash =
    extract.contentHash && /^[0-9a-f]{64}$/.test(extract.contentHash)
      ? extract.contentHash
      : sha256(
          JSON.stringify({
            file: filePath,
            exports: extract.exports.map((e) => [e.name, e.kind, e.line, e.signature ?? ""]),
            imports: [...extract.imports].sort(),
          }),
        );
  const fileNodeId = fileNodeIdsByPath.get(filePath) ?? createNodeId("File", filePath, fileHash);
  const nodes: GraphNode[] = [
    {
      id: fileNodeId,
      kind: "File",
      key: filePath,
      label: filePath,
      ref: `[${filePath}:1]`,
      contentHash: fileHash,
      meta: {
        exports: extract.exports.length,
        imports: extract.imports.length,
      },
    },
  ];
  const edges: GraphEdge[] = [];

  for (const exp of [...extract.exports].sort((a, b) => a.line - b.line || a.name.localeCompare(b.name))) {
    const symKey = `${filePath}#${exp.name}`;
    const symRef = `[${filePath}:${exp.line}]`;
    const symHash = sha256(`${symKey}\0${exp.kind}\0${exp.line}\0${exp.signature ?? ""}`);
    const symNodeId = createNodeId("Symbol", symKey, symHash);
    nodes.push({
      id: symNodeId,
      kind: "Symbol",
      key: symKey,
      label: `${exp.name} (${exp.kind})`,
      ref: symRef,
      contentHash: symHash,
      meta: {
        file: filePath,
        symbolKind: exp.kind,
        line: exp.line,
      },
    });
    const defEdge = createEdgeId("defines", fileNodeId, symNodeId, symRef);
    edges.push({
      id: defEdge.id,
      type: "defines",
      from: fileNodeId,
      to: symNodeId,
      ref: symRef,
      contentHash: defEdge.contentHash,
    });
    const expEdge = createEdgeId("exports", fileNodeId, symNodeId, symRef);
    edges.push({
      id: expEdge.id,
      type: "exports",
      from: fileNodeId,
      to: symNodeId,
      ref: symRef,
      contentHash: expEdge.contentHash,
    });
  }

  const fromDir = posix.dirname(filePath);
  for (const spec of [...new Set(extract.imports)].sort((a, b) => a.localeCompare(b))) {
    const ref = `[${filePath}:1]`;
    if (spec.startsWith(".")) {
      const base = posix.normalize(posix.join(fromDir, spec));
      const resolved = resolveImportPath(base, allFiles) ?? (base.endsWith(".js") ? resolveImportPath(base.slice(0, -3), allFiles) : undefined);
      const targetNodeId = resolved ? fileNodeIdsByPath.get(resolved) : undefined;
      if (resolved && resolved !== filePath && targetNodeId) {
        const impEdge = createEdgeId("imports", fileNodeId, targetNodeId, ref);
        edges.push({
          id: impEdge.id,
          type: "imports",
          from: fileNodeId,
          to: targetNodeId,
          ref,
          contentHash: impEdge.contentHash,
        });
        const depEdge = createEdgeId("depends_on", fileNodeId, targetNodeId, ref);
        edges.push({
          id: depEdge.id,
          type: "depends_on",
          from: fileNodeId,
          to: targetNodeId,
          ref,
          contentHash: depEdge.contentHash,
        });
      }
    } else {
      const pkgHash = sha256(`dep:${spec}`);
      const depNodeId = createNodeId("Dependency", spec, pkgHash);
      nodes.push({
        id: depNodeId,
        kind: "Dependency",
        key: spec,
        label: spec,
        ref,
        contentHash: pkgHash,
      });
      const depEdge = createEdgeId("depends_on", fileNodeId, depNodeId, ref);
      edges.push({
        id: depEdge.id,
        type: "depends_on",
        from: fileNodeId,
        to: depNodeId,
        ref,
        contentHash: depEdge.contentHash,
      });
    }
  }

  return { fileHash, nodes, edges, fileNodeId };
}

export interface BuildGraphOptions {
  rootDir: string;
  extracts?: readonly AstExtract[] | undefined;
  /** When true, ignore `.memo-log/graph.json` and rebuild every node and edge from scratch. */
  forceFull?: boolean | undefined;
  /** When true, persist `.memo-log/graph.json` atomically. */
  write?: boolean | undefined;
}

export function loadPersistedGraph(rootDir: string): PersistedGraph | null {
  const file = graphPath(rootDir);
  if (!existsSync(file)) {
    return null;
  }
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const parsed = PersistedGraphSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function buildGraph(options: BuildGraphOptions): PersistedGraph {
  const extracts = [...(options.extracts ?? loadExtractsFromCache(options.rootDir))].sort((a, b) =>
    normalizeModulePath(a.file).localeCompare(normalizeModulePath(b.file)),
  );
  const previous = options.forceFull === true ? null : loadPersistedGraph(options.rootDir);

  const allFiles = new Set(extracts.map((e) => normalizeModulePath(e.file)));
  const fileHashes: Record<string, string> = {};
  const fileNodeIdsByPath = new Map<string, string>();

  for (const extract of extracts) {
    const filePath = normalizeModulePath(extract.file);
    const fileHash =
      extract.contentHash && /^[0-9a-f]{64}$/.test(extract.contentHash)
        ? extract.contentHash
        : sha256(
            JSON.stringify({
              file: filePath,
              exports: extract.exports.map((e) => [e.name, e.kind, e.line, e.signature ?? ""]),
              imports: [...extract.imports].sort(),
            }),
          );
    fileHashes[filePath] = fileHash;
    fileNodeIdsByPath.set(filePath, createNodeId("File", filePath, fileHash));
  }

  const canReuseAllFiles =
    previous !== null &&
    Object.keys(previous.fileHashes).length === Object.keys(fileHashes).length &&
    Object.entries(fileHashes).every(([file, hash]) => previous.fileHashes[file] === hash);

  const nodeMap = new Map<string, GraphNode>();
  const edgeMap = new Map<string, GraphEdge>();

  if (canReuseAllFiles && previous) {
    for (const node of previous.nodes) {
      if (node.kind === "File" || node.kind === "Symbol" || node.kind === "Dependency") {
        nodeMap.set(node.id, node);
      }
    }
    for (const edge of previous.edges) {
      if (
        edge.type === "defines" ||
        edge.type === "exports" ||
        edge.type === "imports" ||
        edge.type === "depends_on"
      ) {
        edgeMap.set(edge.id, edge);
      }
    }
  } else {
    for (const extract of extracts) {
      const sub = buildFileSubgraph(extract, allFiles, fileNodeIdsByPath);
      for (const node of sub.nodes) {
        nodeMap.set(node.id, node);
      }
      for (const edge of sub.edges) {
        edgeMap.set(edge.id, edge);
      }
    }
  }

  // Sessions & Tickets
  const tickets = loadTickets(options.rootDir);
  const ticketNodeIds = new Map<string, string>();
  const sessionSeen = new Set<string>();

  const activeSession = loadCurrentSession(options.rootDir);
  if (activeSession) {
    sessionSeen.add(activeSession.id);
  }
  for (const ticket of tickets) {
    if (ticket.sessionId !== undefined) {
      sessionSeen.add(ticket.sessionId);
    }
  }

  const sessionNodeIds = new Map<string, string>();
  for (const sessionId of [...sessionSeen].sort()) {
    const sess = loadSession(options.rootDir, sessionId);
    const sHash = sha256(
      JSON.stringify([sessionId, sess?.status ?? "ended", sess?.startedAt ?? "", sess?.ticketId ?? ""]),
    );
    const sNodeId = createNodeId("Session", sessionId, sHash);
    sessionNodeIds.set(sessionId, sNodeId);
    nodeMap.set(sNodeId, {
      id: sNodeId,
      kind: "Session",
      key: sessionId,
      label: sess?.label ? `${sessionId} (${sess.label})` : sessionId,
      ref: sessionId,
      contentHash: sHash,
      ...(sess?.startedAt !== undefined ? { updatedAt: sess.startedAt } : {}),
    });
  }

  for (const ticket of [...tickets].sort((a, b) => a.id.localeCompare(b.id))) {
    const tHash = sha256(
      JSON.stringify([
        ticket.id,
        ticket.state,
        ticket.updatedAt,
        ticket.changes.map((c) => [c.path, c.changeType, c.impactScore]),
        ticket.checklist.map((item) => [item.id, item.status, item.ref, item.evidence ?? ""]),
      ]),
    );
    const tNodeId = createNodeId("Ticket", ticket.id, tHash);
    ticketNodeIds.set(ticket.id, tNodeId);
    nodeMap.set(tNodeId, {
      id: tNodeId,
      kind: "Ticket",
      key: ticket.id,
      label: `${ticket.id}: ${ticket.title}`,
      ref: ticket.id,
      contentHash: tHash,
      updatedAt: ticket.updatedAt,
      meta: {
        state: ticket.state,
        impactScore: ticket.impactScore,
      },
    });

    if (ticket.sessionId !== undefined) {
      const sNodeId = sessionNodeIds.get(ticket.sessionId);
      if (sNodeId) {
        const edge = createEdgeId("changed_in", tNodeId, sNodeId, ticket.id);
        edgeMap.set(edge.id, {
          id: edge.id,
          type: "changed_in",
          from: tNodeId,
          to: sNodeId,
          ref: ticket.id,
          contentHash: edge.contentHash,
        });
      }
    }

    for (const change of ticket.changes) {
      const normPath = normalizeModulePath(change.path);
      const fNodeId = fileNodeIdsByPath.get(normPath);
      const ref = `[${normPath}:1]`;
      if (fNodeId) {
        const edge = createEdgeId("changed_in", fNodeId, tNodeId, ref);
        edgeMap.set(edge.id, {
          id: edge.id,
          type: "changed_in",
          from: fNodeId,
          to: tNodeId,
          ref,
          contentHash: edge.contentHash,
        });
      }
    }

    for (const item of ticket.checklist) {
      const refMatch = item.ref.match(/^\[([^:\]]+):\d+/);
      const refFile = refMatch?.[1] ? normalizeModulePath(refMatch[1]) : undefined;
      const targetFileNodeId = refFile ? fileNodeIdsByPath.get(refFile) : undefined;
      if (targetFileNodeId) {
        const refEdge = createEdgeId("references", tNodeId, targetFileNodeId, item.ref);
        edgeMap.set(refEdge.id, {
          id: refEdge.id,
          type: "references",
          from: tNodeId,
          to: targetFileNodeId,
          ref: item.ref,
          contentHash: refEdge.contentHash,
        });
      }
      if (item.evidence !== undefined) {
        const evRef = item.evidence;
        const evFileMatch = evRef.match(/^\[([^:\]]+):\d+/);
        const evFile = evFileMatch?.[1] ? normalizeModulePath(evFileMatch[1]) : undefined;
        const evTargetId = (evFile ? fileNodeIdsByPath.get(evFile) : undefined) ?? targetFileNodeId ?? tNodeId;
        const evEdge = createEdgeId("ticket_to_done_when_to_evidence", tNodeId, evTargetId, evRef);
        edgeMap.set(evEdge.id, {
          id: evEdge.id,
          type: "ticket_to_done_when_to_evidence",
          from: tNodeId,
          to: evTargetId,
          ref: evRef,
          contentHash: evEdge.contentHash,
        });
      }
    }

    for (const artifact of ticket.artifacts) {
      if (artifact.kind === "commit" && artifact.sha !== undefined) {
        const cHash = sha256(`commit:${artifact.sha}`);
        const cNodeId = createNodeId("Commit", artifact.sha, cHash);
        nodeMap.set(cNodeId, {
          id: cNodeId,
          kind: "Commit",
          key: artifact.sha,
          label: `commit ${artifact.sha.slice(0, 7)}`,
          ref: artifact.sha,
          contentHash: cHash,
          updatedAt: ticket.updatedAt,
        });
        const edge = createEdgeId("touched_by_commit", tNodeId, cNodeId, artifact.sha);
        edgeMap.set(edge.id, {
          id: edge.id,
          type: "touched_by_commit",
          from: tNodeId,
          to: cNodeId,
          ref: artifact.sha,
          contentHash: edge.contentHash,
        });
      }
    }
  }

  // Cards (G-6: Scoped cards as graph nodes)
  const cards = loadCards(options.rootDir);
  const cardNodeIds = new Map<string, string>();
  for (const card of [...cards].sort((a, b) => a.id.localeCompare(b.id))) {
    const cHash = cardHash(card);
    const cNodeId = createNodeId("Card", card.id, cHash);
    cardNodeIds.set(card.id, cNodeId);
    nodeMap.set(cNodeId, {
      id: cNodeId,
      kind: "Card",
      key: card.id,
      label: `[${card.type}] ${card.content}`,
      ref: card.refs[0] ?? card.id,
      contentHash: cHash,
      updatedAt: card.createdAt,
      meta: {
        cardType: card.type,
        scope: card.scope,
        ...(card.scopeTarget !== undefined ? { scopeTarget: card.scopeTarget } : {}),
        replaced: card.replacedBy !== undefined,
      },
    });
  }

  for (const card of cards) {
    const cNodeId = cardNodeIds.get(card.id)!;
    if (card.replaces !== undefined) {
      const oldNodeId = cardNodeIds.get(card.replaces);
      if (oldNodeId) {
        const repEdge = createEdgeId("card_replaces_card", cNodeId, oldNodeId, card.id);
        edgeMap.set(repEdge.id, {
          id: repEdge.id,
          type: "card_replaces_card",
          from: cNodeId,
          to: oldNodeId,
          ref: card.id,
          contentHash: repEdge.contentHash,
        });
      }
    }

    if (card.scope === "ticket" && card.scopeTarget !== undefined) {
      const tNodeId = ticketNodeIds.get(card.scopeTarget);
      if (tNodeId) {
        const hasEdge = createEdgeId("has_card", tNodeId, cNodeId, card.refs[0] ?? card.id);
        edgeMap.set(hasEdge.id, {
          id: hasEdge.id,
          type: "has_card",
          from: tNodeId,
          to: cNodeId,
          ref: card.refs[0] ?? card.id,
          contentHash: hasEdge.contentHash,
        });
      }
    }

    for (const ref of card.refs) {
      const fileMatch = ref.match(/^\[([^:\]]+):\d+/);
      const refFile = fileMatch?.[1] ? normalizeModulePath(fileMatch[1]) : undefined;
      const fNodeId = refFile ? fileNodeIdsByPath.get(refFile) : undefined;
      if (fNodeId) {
        const hasEdge = createEdgeId("has_card", fNodeId, cNodeId, ref);
        edgeMap.set(hasEdge.id, {
          id: hasEdge.id,
          type: "has_card",
          from: fNodeId,
          to: cNodeId,
          ref,
          contentHash: hasEdge.contentHash,
        });
      } else if (/^T-[0-9a-f]{12}$/.test(ref)) {
        const tNodeId = ticketNodeIds.get(ref);
        if (tNodeId) {
          const hasEdge = createEdgeId("has_card", tNodeId, cNodeId, ref);
          edgeMap.set(hasEdge.id, {
            id: hasEdge.id,
            type: "has_card",
            from: tNodeId,
            to: cNodeId,
            ref,
            contentHash: hasEdge.contentHash,
          });
        }
      }
    }

    if (card.scope === "folder" && card.scopeTarget !== undefined) {
      const prefix = normalizeModulePath(card.scopeTarget).replace(/\/+$/, "");
      for (const [filePath, fNodeId] of fileNodeIdsByPath.entries()) {
        if (filePath === prefix || filePath.startsWith(`${prefix}/`)) {
          const hasEdge = createEdgeId("has_card", fNodeId, cNodeId, card.refs[0] ?? card.id);
          edgeMap.set(hasEdge.id, {
            id: hasEdge.id,
            type: "has_card",
            from: fNodeId,
            to: cNodeId,
            ref: card.refs[0] ?? card.id,
            contentHash: hasEdge.contentHash,
          });
        }
      }
    }
  }

  const nodes = [...nodeMap.values()].sort((a, b) => a.id.localeCompare(b.id));
  const edges = [...edgeMap.values()].sort((a, b) => a.id.localeCompare(b.id));
  const integrityHash = computeGraphIntegrityHash(nodes, edges, fileHashes);

  const graph: PersistedGraph = {
    schema: 1,
    integrityHash,
    fileHashes,
    nodes,
    edges,
  };

  if (options.write === true) {
    writeFileAtomicSync(graphPath(options.rootDir), `${JSON.stringify(graph, null, 2)}\n`);
  }

  return graph;
}

export interface VerifyGraphResult {
  valid: boolean;
  rebuiltHash: string;
  persistedHash?: string | undefined;
  nodeCount: number;
  edgeCount: number;
}

/** Rebuild the graph from scratch and compare its SHA-256 integrity hash against incremental/persisted state. */
export function verifyGraph(rootDir: string, extracts?: readonly AstExtract[]): VerifyGraphResult {
  const persisted = loadPersistedGraph(rootDir) ?? buildGraph({ rootDir, extracts, write: true });
  const rebuilt = buildGraph({ rootDir, extracts, forceFull: true, write: false });
  const expected = computeGraphIntegrityHash(rebuilt.nodes, rebuilt.edges, rebuilt.fileHashes);
  const valid =
    rebuilt.integrityHash === expected &&
    persisted.integrityHash === rebuilt.integrityHash;
  return {
    valid,
    rebuiltHash: rebuilt.integrityHash,
    persistedHash: persisted.integrityHash,
    nodeCount: rebuilt.nodes.length,
    edgeCount: rebuilt.edges.length,
  };
}

/** Resolve a seed string (node ID, file path, `file#symbol`, ticket ID, card ID, or `[file:line]`) to a GraphNode. */
export function resolveGraphSeed(graph: PersistedGraph, seed: string): GraphNode | null {
  const trimmed = seed.trim();
  const bracketMatch = trimmed.match(/^\[([^:\]]+):\d+/);
  const canonical = bracketMatch?.[1] ? normalizeModulePath(bracketMatch[1]) : normalizeModulePath(trimmed);

  const exactId = graph.nodes.find((n) => n.id === trimmed);
  if (exactId) return exactId;

  const exactKey = graph.nodes.find((n) => n.key === canonical || n.key === trimmed);
  if (exactKey) return exactKey;

  const bySymbolSuffix = graph.nodes.find(
    (n) => n.kind === "Symbol" && (n.key.endsWith(`#${trimmed}`) || n.label.startsWith(`${trimmed} (`)),
  );
  if (bySymbolSuffix) return bySymbolSuffix;

  const byFileSuffix = graph.nodes.find((n) => n.kind === "File" && n.key.endsWith(`/${canonical}`));
  return byFileSuffix ?? null;
}

function buildDegreeMap(edges: readonly GraphEdge[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const edge of edges) {
    counts.set(edge.from, (counts.get(edge.from) ?? 0) + 1);
    counts.set(edge.to, (counts.get(edge.to) ?? 0) + 1);
  }
  return counts;
}

function scoreNode(params: {
  node: GraphNode;
  hopDistance: number;
  viaEdgeType?: GraphEdgeType | undefined;
  degree: number;
  maxDegree: number;
  recencyRank: number;
}): { score: number; breakdown: ScoreBreakdown } {
  const hop = round4(params.hopDistance === 0 ? 1 : 1 / (1 + params.hopDistance * 0.5));
  const edgeWeight = round4(
    params.viaEdgeType !== undefined ? EDGE_TYPE_WEIGHTS[params.viaEdgeType] : 1,
  );
  const recency = round4(params.recencyRank);
  const degree = round4(params.maxDegree > 0 ? Math.min(1, params.degree / params.maxDegree) : 0);
  const total = round4(
    hop * GRAPH_RANK_WEIGHTS.hop +
      edgeWeight * GRAPH_RANK_WEIGHTS.edgeWeight +
      recency * GRAPH_RANK_WEIGHTS.recency +
      degree * GRAPH_RANK_WEIGHTS.degree,
  );
  return {
    score: total,
    breakdown: { hop, edgeWeight, recency, degree, total },
  };
}

export interface GraphQueryOptions {
  rootDir: string;
  seed: string;
  edgeTypes?: readonly GraphEdgeType[] | undefined;
  depth?: number | undefined;
  limit?: number | undefined;
  extracts?: readonly AstExtract[] | undefined;
}

export interface GraphQueryResult {
  kind: "memo-log-graph-query";
  schema: 1;
  integrityHash: string;
  seed: GraphNode;
  depth: number;
  nodes: RankedGraphNode[];
  edges: GraphEdge[];
}

export function queryGraph(options: GraphQueryOptions): GraphQueryResult {
  const depth = options.depth ?? 2;
  if (!Number.isInteger(depth) || depth < 1 || depth > 3) {
    throw new CliError("Graph query depth must be an integer between 1 and 3.", ExitCode.ConfigError);
  }
  const limit = options.limit ?? 25;
  const graph = buildGraph({ rootDir: options.rootDir, extracts: options.extracts });
  const seedNode = resolveGraphSeed(graph, options.seed);
  if (!seedNode) {
    throw new CliError(`Graph seed node not found: ${options.seed}`, ExitCode.ConfigError);
  }

  const allowedTypes =
    options.edgeTypes && options.edgeTypes.length > 0 ? new Set(options.edgeTypes) : null;
  const filteredEdges = graph.edges.filter((e) => !allowedTypes || allowedTypes.has(e.type));

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const adj = new Map<string, Array<{ neighborId: string; edge: GraphEdge }>>();
  for (const edge of filteredEdges) {
    const a = adj.get(edge.from) ?? [];
    a.push({ neighborId: edge.to, edge });
    adj.set(edge.from, a);
    const b = adj.get(edge.to) ?? [];
    b.push({ neighborId: edge.from, edge });
    adj.set(edge.to, b);
  }

  const visited = new Map<string, { hop: number; viaEdgeType?: GraphEdgeType | undefined }>();
  visited.set(seedNode.id, { hop: 0 });
  const queue: string[] = [seedNode.id];
  const subgraphEdgeMap = new Map<string, GraphEdge>();

  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const currentInfo = visited.get(currentId)!;
    if (currentInfo.hop >= depth) {
      continue;
    }
    const neighbors = [...(adj.get(currentId) ?? [])].sort(
      (a, b) => a.neighborId.localeCompare(b.neighborId) || a.edge.id.localeCompare(b.edge.id),
    );
    for (const { neighborId, edge } of neighbors) {
      subgraphEdgeMap.set(edge.id, edge);
      const prev = visited.get(neighborId);
      if (!prev) {
        visited.set(neighborId, { hop: currentInfo.hop + 1, viaEdgeType: edge.type });
        queue.push(neighborId);
      } else if (
        prev.hop === currentInfo.hop + 1 &&
        prev.viaEdgeType !== undefined &&
        EDGE_TYPE_WEIGHTS[edge.type] > EDGE_TYPE_WEIGHTS[prev.viaEdgeType]
      ) {
        visited.set(neighborId, { hop: prev.hop, viaEdgeType: edge.type });
      }
    }
  }

  const degrees = buildDegreeMap(graph.edges);
  const maxDegree = Math.max(1, ...degrees.values());

  const timestamps = [...new Set(graph.nodes.map((n) => n.updatedAt).filter((t): t is string => t !== undefined))].sort();
  const recencyOf = (node: GraphNode): number => {
    if (!node.updatedAt || timestamps.length === 0) return 0.5;
    const idx = timestamps.indexOf(node.updatedAt);
    return timestamps.length === 1 ? 1 : (idx + 1) / timestamps.length;
  };

  const ranked: RankedGraphNode[] = [];
  for (const [nodeId, info] of visited.entries()) {
    const node = nodeById.get(nodeId);
    if (!node) continue;
    const { score, breakdown } = scoreNode({
      node,
      hopDistance: info.hop,
      viaEdgeType: info.viaEdgeType,
      degree: degrees.get(nodeId) ?? 0,
      maxDegree,
      recencyRank: recencyOf(node),
    });
    ranked.push({
      node,
      hopDistance: info.hop,
      ...(info.viaEdgeType !== undefined ? { viaEdgeType: info.viaEdgeType } : {}),
      score,
      breakdown,
    });
  }

  ranked.sort((a, b) => {
    if (a.hopDistance === 0 && b.hopDistance !== 0) return -1;
    if (b.hopDistance === 0 && a.hopDistance !== 0) return 1;
    if (b.score !== a.score) return b.score - a.score;
    if (a.hopDistance !== b.hopDistance) return a.hopDistance - b.hopDistance;
    return a.node.id.localeCompare(b.node.id);
  });

  const keptNodes = ranked.slice(0, Math.max(1, limit));
  const keptIds = new Set(keptNodes.map((r) => r.node.id));
  const keptEdges = [...subgraphEdgeMap.values()]
    .filter((e) => keptIds.has(e.from) && keptIds.has(e.to))
    .sort((a, b) => a.id.localeCompare(b.id));

  return {
    kind: "memo-log-graph-query",
    schema: 1,
    integrityHash: graph.integrityHash,
    seed: seedNode,
    depth,
    nodes: keptNodes,
    edges: keptEdges,
  };
}

export interface GraphPathResult {
  kind: "memo-log-graph-path";
  schema: 1;
  integrityHash: string;
  from: GraphNode;
  to: GraphNode;
  found: boolean;
  hops: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export function findGraphPath(options: {
  rootDir: string;
  from: string;
  to: string;
  extracts?: readonly AstExtract[] | undefined;
}): GraphPathResult {
  const graph = buildGraph({ rootDir: options.rootDir, extracts: options.extracts });
  const fromNode = resolveGraphSeed(graph, options.from);
  if (!fromNode) {
    throw new CliError(`Source node not found: ${options.from}`, ExitCode.ConfigError);
  }
  const toNode = resolveGraphSeed(graph, options.to);
  if (!toNode) {
    throw new CliError(`Target node not found: ${options.to}`, ExitCode.ConfigError);
  }

  if (fromNode.id === toNode.id) {
    return {
      kind: "memo-log-graph-path",
      schema: 1,
      integrityHash: graph.integrityHash,
      from: fromNode,
      to: toNode,
      found: true,
      hops: 0,
      nodes: [fromNode],
      edges: [],
    };
  }

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const adj = new Map<string, Array<{ neighborId: string; edge: GraphEdge }>>();
  for (const edge of graph.edges) {
    const a = adj.get(edge.from) ?? [];
    a.push({ neighborId: edge.to, edge });
    adj.set(edge.from, a);
    const b = adj.get(edge.to) ?? [];
    b.push({ neighborId: edge.from, edge });
    adj.set(edge.to, b);
  }

  const prev = new Map<string, { parentId: string; edge: GraphEdge }>();
  const seen = new Set<string>([fromNode.id]);
  const queue: string[] = [fromNode.id];
  let found = false;

  while (queue.length > 0 && !found) {
    const currentId = queue.shift()!;
    const neighbors = [...(adj.get(currentId) ?? [])].sort(
      (a, b) => a.neighborId.localeCompare(b.neighborId) || a.edge.id.localeCompare(b.edge.id),
    );
    for (const { neighborId, edge } of neighbors) {
      if (seen.has(neighborId)) continue;
      seen.add(neighborId);
      prev.set(neighborId, { parentId: currentId, edge });
      if (neighborId === toNode.id) {
        found = true;
        break;
      }
      queue.push(neighborId);
    }
  }

  if (!found) {
    return {
      kind: "memo-log-graph-path",
      schema: 1,
      integrityHash: graph.integrityHash,
      from: fromNode,
      to: toNode,
      found: false,
      hops: -1,
      nodes: [],
      edges: [],
    };
  }

  const pathNodes: GraphNode[] = [];
  const pathEdges: GraphEdge[] = [];
  let cursor = toNode.id;
  while (cursor !== fromNode.id) {
    const step = prev.get(cursor)!;
    pathNodes.unshift(nodeById.get(cursor)!);
    pathEdges.unshift(step.edge);
    cursor = step.parentId;
  }
  pathNodes.unshift(fromNode);

  return {
    kind: "memo-log-graph-path",
    schema: 1,
    integrityHash: graph.integrityHash,
    from: fromNode,
    to: toNode,
    found: true,
    hops: pathEdges.length,
    nodes: pathNodes,
    edges: pathEdges,
  };
}

export interface GraphContextPackResult {
  kind: "memo-log-graph-context-pack";
  schema: 1;
  integrityHash: string;
  seed: GraphNode;
  ordering: "long-context-reorder" | "ranked";
  budgetTokens: number;
  usedTokens: number;
  droppedCount: number;
  droppedIds: string[];
  cards: PortableCard[];
  items: RankedGraphNode[];
}

function estimateTokens(value: unknown): number {
  return Math.max(1, Math.ceil(JSON.stringify(value).length / 4));
}

export function buildGraphContextPack(options: {
  rootDir: string;
  seed: string;
  budget?: number | undefined;
  depth?: number | undefined;
  reorder?: boolean | undefined;
  extracts?: readonly AstExtract[] | undefined;
}): GraphContextPackResult {
  const budget = options.budget ?? 1200;
  if (!Number.isInteger(budget) || budget < 20) {
    throw new CliError("Context pack budget must be an integer >= 20 tokens.", ExitCode.ConfigError);
  }
  const subgraph = queryGraph({
    rootDir: options.rootDir,
    seed: options.seed,
    depth: options.depth ?? 2,
    limit: 200,
    extracts: options.extracts,
  });

  const seedFile =
    subgraph.seed.kind === "File"
      ? subgraph.seed.key
      : subgraph.seed.kind === "Symbol"
        ? subgraph.seed.key.split("#")[0]
        : undefined;
  const seedTicket = subgraph.seed.kind === "Ticket" ? subgraph.seed.key : undefined;
  const scopedCards = cardsForScope(options.rootDir, { file: seedFile, ticketId: seedTicket }).map(
    toPortableCard,
  );

  let usedTokens = 0;
  const keptCards: PortableCard[] = [];
  const cardCeiling = Math.floor(budget * 0.25);
  for (const card of scopedCards) {
    const cost = estimateTokens(card);
    if (usedTokens + cost > cardCeiling) break;
    keptCards.push(card);
    usedTokens += cost;
  }

  const keptItems: RankedGraphNode[] = [];
  const droppedIds: string[] = [];
  for (const item of subgraph.nodes) {
    const cost = estimateTokens(item);
    if (usedTokens + cost <= budget || keptItems.length === 0) {
      keptItems.push(item);
      usedTokens += cost;
    } else {
      droppedIds.push(item.node.id);
    }
  }

  const applyReorder = options.reorder !== false;
  const orderedItems = applyReorder ? reorderLongContext(keptItems) : keptItems;

  return {
    kind: "memo-log-graph-context-pack",
    schema: 1,
    integrityHash: subgraph.integrityHash,
    seed: subgraph.seed,
    ordering: applyReorder ? "long-context-reorder" : "ranked",
    budgetTokens: budget,
    usedTokens,
    droppedCount: droppedIds.length,
    droppedIds,
    cards: keptCards,
    items: orderedItems,
  };
}

function sanitizeMermaidLabel(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/["`[\]()]/g, "'")
    .replace(/\|/g, "¦")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

/**
 * Render a 1–2 hop Mermaid neighborhood diagram (`flowchart LR`).
 * Rejects `depth > 2` so the diagram stays readable and deterministic.
 */
export function renderGraphMermaid(options: {
  rootDir: string;
  seed: string;
  depth?: number | undefined;
  extracts?: readonly AstExtract[] | undefined;
}): { mermaid: string; query: GraphQueryResult } {
  const depth = options.depth ?? 1;
  if (!Number.isInteger(depth) || depth < 1 || depth > MAX_MERMAID_HOPS) {
    throw new CliError(
      `Mermaid graph view is limited to 1–2 hops (requested depth=${depth}). Use \`memo-log graph query\` for deeper traversal.`,
      ExitCode.ConfigError,
    );
  }
  const query = queryGraph({
    rootDir: options.rootDir,
    seed: options.seed,
    depth,
    limit: MAX_MERMAID_NODES + 1,
    extracts: options.extracts,
  });
  if (query.nodes.length > MAX_MERMAID_NODES) {
    throw new CliError(
      `Neighborhood exceeds ${MAX_MERMAID_NODES} nodes (${query.nodes.length}). Narrow with --depth 1 or export via \`memo-log graph query --json\`.`,
      ExitCode.ConfigError,
    );
  }

  const displayNodes = [...query.nodes].sort((a, b) =>
    Number(b.node.id === query.seed.id) - Number(a.node.id === query.seed.id) ||
    a.hopDistance - b.hopDistance ||
    b.score - a.score ||
    a.node.id.localeCompare(b.node.id),
  );
  const shortId = new Map<string, string>();
  displayNodes.forEach((entry, idx) => {
    shortId.set(entry.node.id, `N${idx}`);
  });

  const lines: string[] = ["flowchart LR"];
  for (const entry of displayNodes) {
    const alias = shortId.get(entry.node.id)!;
    const label = sanitizeMermaidLabel(`${entry.node.kind}: ${entry.node.label}`);
    lines.push(`  ${alias}["${label}"]`);
    const kindClass = entry.node.kind.toLowerCase();
    lines.push(`  class ${alias} kind-${kindClass}`);
    lines.push(`  %% memo-log-node ${alias} hop-${entry.hopDistance}${entry.node.id === query.seed.id ? " seed" : ""}`);
    if (entry.node.id === query.seed.id) {
      lines.push(`  style ${alias} stroke:#b7f36b,stroke-width:3px`);
    }
  }
  for (const edge of query.edges) {
    const fromAlias = shortId.get(edge.from);
    const toAlias = shortId.get(edge.to);
    if (fromAlias && toAlias) {
      lines.push(`  ${fromAlias} -->|${edge.type}| ${toAlias}`);
    }
  }
  lines.push(
    "  classDef kind-file fill:#121610,stroke:#68745a,color:#eee9dc",
    "  classDef kind-symbol fill:#171a24,stroke:#8995c2,color:#eee9dc",
    "  classDef kind-ticket fill:#241b13,stroke:#d19a62,color:#eee9dc",
    "  classDef kind-session fill:#18221b,stroke:#82ad79,color:#eee9dc",
    "  classDef kind-card fill:#211b25,stroke:#b49ac8,color:#eee9dc",
    "  classDef kind-dependency fill:#122322,stroke:#68aaa2,color:#eee9dc",
    "  classDef kind-commit fill:#242018,stroke:#b6a46c,color:#eee9dc",
  );
  return { mermaid: lines.join("\n"), query };
}
