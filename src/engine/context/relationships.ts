// Conservative, parser-based import relationships. These are static module-level facts,
// not call-graph or runtime facts: an importer may never actually call what it imports.
import path from "node:path";
import type { StructuralFileAnalysis, StructuralImport } from "../../parsers/structuralTypes.js";
import { compareStrings, uniqueSorted } from "./util.js";

export interface ImporterEdge {
  importer: string;
  import: StructuralImport;
  /** True when the importer bound the target module itself (for example `from pkg import mod`). */
  moduleBinding: boolean;
}

interface ResolvedTarget {
  target: string;
  moduleBinding: boolean;
}

export interface UnresolvedImport {
  path: string;
  specifier: string;
  reason: string;
}

export interface RelatedTest {
  testPath: string;
  targetPath: string;
  via: "direct_import" | "name_heuristic";
}

export interface RelationshipGraph {
  /** Resolved importer edges for a target file, sorted by importer then line. */
  importersOf(target: string): ImporterEdge[];
  /** Resolved module-level targets of an importer's imports (sorted, unique). */
  importsOf(importer: string): string[];
  unresolved: UnresolvedImport[];
}

const JS_TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const JS_TO_TS_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};
const PY_MODULE_SUFFIXES = [".py", ".pyi"];

function resolveJsTs(importer: string, specifier: string, fileSet: ReadonlySet<string>): string[] {
  const importerDir = path.posix.dirname(importer);
  const joined = path.posix.normalize(
    path.posix.join(importerDir === "." ? "" : importerDir, specifier),
  );
  if (joined === ".." || joined.startsWith("../")) {
    return [];
  }

  const candidates: string[] = [joined];
  const ext = path.posix.extname(joined);
  const mapped = JS_TO_TS_EXTENSIONS[ext];
  if (mapped !== undefined) {
    const stem = joined.slice(0, -ext.length);
    for (const replacement of mapped) {
      candidates.push(`${stem}${replacement}`);
    }
  }
  for (const extension of JS_TS_EXTENSIONS) {
    candidates.push(`${joined}${extension}`);
  }
  for (const extension of JS_TS_EXTENSIONS) {
    candidates.push(path.posix.join(joined, `index${extension}`));
  }
  const hit = candidates.find((candidate) => candidate !== "." && fileSet.has(candidate));
  return hit === undefined ? [] : [hit];
}

function pythonModuleFiles(
  parts: readonly string[],
  fileSet: ReadonlySet<string>,
  allowModuleFile = true,
): string[] {
  const joined = parts.join("/");
  const found: string[] = [];
  if (allowModuleFile && parts.length > 0) {
    for (const suffix of PY_MODULE_SUFFIXES) {
      if (fileSet.has(`${joined}${suffix}`)) {
        found.push(`${joined}${suffix}`);
      }
    }
  }
  for (const suffix of PY_MODULE_SUFFIXES) {
    const initPath = joined === "" ? `__init__${suffix}` : `${joined}/__init__${suffix}`;
    if (fileSet.has(initPath)) {
      found.push(initPath);
    }
  }
  return found;
}

function importedBareName(binding: string): string | null {
  if (binding === "*" || binding.startsWith("* as ")) {
    return null;
  }
  const asIndex = binding.indexOf(" as ");
  return asIndex === -1 ? binding : binding.slice(0, asIndex);
}

function resolvePython(
  importer: string,
  imp: StructuralImport,
  fileSet: ReadonlySet<string>,
): ResolvedTarget[] {
  const match = /^(\.+)(.*)$/.exec(imp.specifier);
  if (match === null) {
    return [];
  }
  const dots = match[1]?.length ?? 0;
  const rest = (match[2] ?? "").split(".").filter((part) => part.length > 0);
  const importerDir = path.posix.dirname(importer);
  const baseParts = importerDir === "." ? [] : importerDir.split("/");
  for (let level = 1; level < dots; level += 1) {
    if (baseParts.length === 0) {
      return []; // relative import climbs above the project root
    }
    baseParts.pop();
  }
  const moduleParts = [...baseParts, ...rest];
  const targets = new Map<string, boolean>();
  // `from . import x` names the package itself, so only its __init__ can be the module.
  for (const target of pythonModuleFiles(moduleParts, fileSet, rest.length > 0)) {
    targets.set(target, false);
  }
  for (const binding of imp.names) {
    const bare = importedBareName(binding);
    if (bare === null) {
      continue;
    }
    for (const target of pythonModuleFiles([...moduleParts, bare], fileSet)) {
      targets.set(target, true);
    }
  }
  return Array.from(targets.entries())
    .sort((a, b) => compareStrings(a[0], b[0]))
    .map(([target, moduleBinding]) => ({ target, moduleBinding }));
}

function aliasedBindings(imp: StructuralImport): string[] {
  return imp.names.filter(
    (name) =>
      name === "*" ||
      name.startsWith("* as ") ||
      (name.includes(" as ") && !name.startsWith("default as ")),
  );
}

export function buildRelationshipGraph(
  files: ReadonlyMap<string, StructuralFileAnalysis>,
): RelationshipGraph {
  const fileSet = new Set(files.keys());
  const importersByTarget = new Map<string, ImporterEdge[]>();
  const importsByImporter = new Map<string, Set<string>>();
  const unresolved: UnresolvedImport[] = [];

  const importerPaths = Array.from(files.keys()).sort(compareStrings);
  for (const importerPath of importerPaths) {
    const analysis = files.get(importerPath);
    if (analysis === undefined || analysis.parseStatus !== "parsed") {
      continue;
    }
    for (const imp of analysis.imports) {
      if (imp.isDynamic) {
        unresolved.push({
          path: importerPath,
          specifier: imp.specifier,
          reason: "dynamic import: the target is not statically resolved",
        });
        continue;
      }
      if (!imp.isRelative) {
        continue; // package / absolute imports are outside the conservative resolver
      }

      const targets: ResolvedTarget[] =
        analysis.language === "py"
          ? resolvePython(importerPath, imp, fileSet)
          : resolveJsTs(importerPath, imp.specifier, fileSet).map((target) => ({
              target,
              moduleBinding: false,
            }));

      if (targets.length === 0) {
        unresolved.push({
          path: importerPath,
          specifier: imp.specifier,
          reason: "relative import did not resolve to an analyzed file",
        });
      }
      for (const { target, moduleBinding } of targets) {
        if (target === importerPath) {
          continue;
        }
        const edges = importersByTarget.get(target) ?? [];
        edges.push({ importer: importerPath, import: imp, moduleBinding });
        importersByTarget.set(target, edges);
        const imported = importsByImporter.get(importerPath) ?? new Set<string>();
        imported.add(target);
        importsByImporter.set(importerPath, imported);
      }

      const aliased = aliasedBindings(imp);
      if (imp.isNamespaceOrAlias && aliased.length > 0) {
        unresolved.push({
          path: importerPath,
          specifier: imp.specifier,
          reason: `namespace or alias binding (${aliased.join(", ")}): usage through the local name is not traced`,
        });
      }
    }
  }

  unresolved.sort(
    (a, b) =>
      compareStrings(a.path, b.path) ||
      compareStrings(a.specifier, b.specifier) ||
      compareStrings(a.reason, b.reason),
  );

  return {
    importersOf(target: string): ImporterEdge[] {
      return [...(importersByTarget.get(target) ?? [])].sort(
        (a, b) => compareStrings(a.importer, b.importer) || a.import.line - b.import.line,
      );
    },
    importsOf(importer: string): string[] {
      return uniqueSorted(importsByImporter.get(importer) ?? []);
    },
    unresolved,
  };
}

/**
 * True when the import binds the whole module, a wildcard, or names the symbol.
 * Aliased bindings only match by their original name (usage through the alias is untraced).
 */
export function importMayReference(edge: ImporterEdge, topLevelName: string): boolean {
  if (edge.moduleBinding) {
    return true;
  }
  return edge.import.names.some(
    (name) => name === "*" || name.startsWith("* as ") || importedBareName(name) === topLevelName,
  );
}

/** Files that import `target` and might reference the named top-level symbol. */
export function directImportersOfSymbol(
  graph: RelationshipGraph,
  target: string,
  topLevelName: string,
  includeImporter: (importerPath: string) => boolean = () => true,
): string[] {
  return uniqueSorted(
    graph
      .importersOf(target)
      .filter((edge) => includeImporter(edge.importer) && importMayReference(edge, topLevelName))
      .map((edge) => edge.importer),
  );
}

export function isTestFile(filePath: string): boolean {
  const base = path.posix.basename(filePath).toLowerCase();
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(base)) {
    return true;
  }
  if (/^test_.+\.pyi?$/.test(base) || /_test\.pyi?$/.test(base)) {
    return true;
  }
  const segments = path.posix.dirname(filePath).toLowerCase().split("/");
  return segments.some((segment) => segment === "__tests__" || segment === "tests" || segment === "test");
}

function stemOf(filePath: string): string {
  let base = path.posix.basename(filePath).toLowerCase();
  base = base.replace(/\.[^.]+$/, "");
  base = base.replace(/\.(test|spec)$/, "").replace(/^test_/, "").replace(/_test$/, "");
  return base;
}

/**
 * Test files related to the target files: direct import first, otherwise a
 * name-based heuristic (same file stem). The two are labeled separately.
 */
export function findRelatedTests(
  graph: RelationshipGraph,
  targets: readonly string[],
  allPaths: Iterable<string>,
): RelatedTest[] {
  const targetSet = new Set(targets);
  const found = new Map<string, RelatedTest>();

  for (const target of Array.from(targetSet).sort(compareStrings)) {
    for (const edge of graph.importersOf(target)) {
      if (isTestFile(edge.importer) && !targetSet.has(edge.importer)) {
        const key = `${edge.importer}\u0000${target}`;
        found.set(key, { testPath: edge.importer, targetPath: target, via: "direct_import" });
      }
    }
  }

  const directlyRelatedTests = new Set(Array.from(found.values()).map((entry) => entry.testPath));
  const allTests = Array.from(allPaths).filter((p) => isTestFile(p) && !targetSet.has(p));
  for (const target of Array.from(targetSet).sort(compareStrings)) {
    if (isTestFile(target)) {
      continue;
    }
    const targetStem = stemOf(target);
    for (const testPath of allTests) {
      if (directlyRelatedTests.has(testPath)) {
        continue;
      }
      if (stemOf(testPath) === targetStem) {
        found.set(`${testPath}\u0000${target}`, { testPath, targetPath: target, via: "name_heuristic" });
      }
    }
  }

  return Array.from(found.values()).sort(
    (a, b) =>
      compareStrings(a.testPath, b.testPath) ||
      compareStrings(a.targetPath, b.targetPath) ||
      compareStrings(a.via, b.via),
  );
}
