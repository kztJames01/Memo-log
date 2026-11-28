// Regenerates test/fixtures/budget-golden/expectations.json. Run ONLY against a trusted
// implementation (the goldens pin its exact output): npx tsx test/helpers/generateBudgetGolden.ts
import fsp from "node:fs/promises";
import path from "node:path";
import { BUDGET_SCENARIOS, toGolden, type GoldenExpectation } from "./budgetScenarios.js";

const out: Record<string, GoldenExpectation> = {};
const dirs: string[] = [];
for (const scenario of BUDGET_SCENARIOS) {
  out[scenario.id] = toGolden(await scenario.run(dirs));
}
for (const dir of dirs) {
  await fsp.rm(dir, { recursive: true, force: true });
}
const target = path.resolve("test/fixtures/budget-golden/expectations.json");
await fsp.writeFile(target, `${JSON.stringify(out, null, 2)}\n`, "utf8");
console.log(`wrote ${target} (${Object.keys(out).length} scenarios)`);
