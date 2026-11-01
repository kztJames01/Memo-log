// Shared index-engine contract.
//
// The TypeScript engine lives on main. A future Rust engine must implement the
// same interface and write the same SQLite schema, so callers (CLI, MCP, review
// page) never need to know which language produced the index.
export type IndexEngineName = "ts" | "rust";

export type IndexFileChangeType = "ADDED" | "MODIFIED" | "REMOVED";

export interface IndexFileChange {
  path: string;
  changeType: IndexFileChangeType;
}

export interface IndexExportChange {
  path: string;
  name: string;
}

/**
 * Conflict records are produced by the write path in a later phase. The field
 * exists now so every engine and caller returns the same shape.
 */
export interface IndexConflict {
  kind: "stale_read" | "concurrent_edit" | "breaking_change" | "branch_drift" | "card_drift";
  path?: string | undefined;
  symbol?: string | undefined;
  /** Sessions involved, sorted. Present for session-scoped rules. */
  sessions?: string[] | undefined;
  detail: string;
}

export interface IndexChanges {
  /** Changed files only, sorted by path. */
  files: IndexFileChange[];
  /** Sorted by path, then export name. */
  exports_added: IndexExportChange[];
  /** Sorted by path, then export name. */
  exports_removed: IndexExportChange[];
  /** Sorted by path, then export name. */
  exports_changed: IndexExportChange[];
  conflicts: IndexConflict[];
  /** Non-fatal read/parse warnings, sorted lexicographically. */
  warnings: string[];
}

export interface IndexOptions {
  /**
   * Restrict reported changes to paths changed since this git revision.
   * Indexing still walks the whole tree and compares content hashes.
   */
  since?: string | undefined;
  /**
   * Re-read every discovered file instead of trusting the stored size/mtime
   * hint. Content hashes still decide what counts as a change.
   */
  rebuild?: boolean | undefined;
}

export interface IndexEngine {
  index(repo: string, opts?: IndexOptions): Promise<IndexChanges>;
  version(): { engine: IndexEngineName; schema: number };
}
