// Regenerates test/fixtures/index-parity/<case>/expected.json from the
// TypeScript engine. Review the diff before committing: these files are the
// golden output every engine must reproduce byte-for-byte.
//
// Usage: npx tsx scripts/update-index-parity.ts
import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { dumpIndex, serializeIndexDump } from "../src/engine/indexDump.js";
import { openIndexDatabase } from "../src/engine/indexSchema.js";
import { TsIndexEngine } from "../src/engine/tsIndexEngine.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "..", "test", "fixtures", "index-parity");

for (const entry of (await readdir(fixtures, { withFileTypes: true })).filter((e) => e.isDirectory())) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "memolog-parity-"));
  try {
    await cp(path.join(fixtures, entry.name, "repo"), tmp, { recursive: true });
    await new TsIndexEngine().index(tmp);
    const db = await openIndexDatabase(tmp);
    try {
      await writeFile(path.join(fixtures, entry.name, "expected.json"), serializeIndexDump(dumpIndex(db)));
    } finally {
      db.close();
    }
    console.log(`updated ${entry.name}`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
