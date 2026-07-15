import { resolve } from "node:path";

import { runT15BalanceMatrix } from "../../domain/game/t15-simulation.js";
import { loadContentBundle } from "../../infrastructure/content/load-content-bundle.js";

const runs = Number.parseInt(process.env["T15_RUNS_PER_COMBINATION"] ?? "1000", 10);
const content = await loadContentBundle({
  bundleDirectoryPath: resolve(process.cwd(), "content"),
  schemaDirectoryPath: resolve(process.cwd(), "schemas"),
});
const report = runT15BalanceMatrix(content, runs);
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
