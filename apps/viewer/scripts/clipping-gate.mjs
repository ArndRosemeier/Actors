// Clipping gate: measures poke-through over every outfit (scripts/penetration.mjs) and fails if any
// outfit on either body has more crossings than the baseline allows. Better results print the new
// numbers: write them into the baseline (--update) so the gate only ever tightens.
// Usage: node scripts/clipping-gate.mjs [url] [--update]   (dev server must be running)
import { compareLimits, partialRun } from "./clipping-limits.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [url = "http://localhost:5173/"] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const update = process.argv.includes("--update");
const baselineFile = join(here, "clipping-baseline.json");
const partial = partialRun(process.env);
if (update && partial) throw new Error("Updating the clipping baseline requires the complete, unmodified matrix.");

const report = join(process.env.RUNNER_TEMP ?? tmpdir(), "clipping-gate.json");
execFileSync(process.execPath, [join(here, "penetration.mjs"), url, report], { stdio: "inherit" });
const rows = JSON.parse(readFileSync(report, "utf8"));
const now = {};
for (const r of rows) now[`${r.body} ${r.outfit}`] = (now[`${r.body} ${r.outfit}`] ?? 0) + r.count;
const base = JSON.parse(readFileSync(baselineFile, "utf8"));
const { worse, better, next } = compareLimits(base, now);
const total = (o) => Object.values(o).reduce((s, x) => s + x, 0);
console.log(`\nClipping gate: ${total(now)} crossings (baseline ${total(base)}).`);
if (worse.length) {
  console.log(`More garment clipping than the baseline allows:\n  ${worse.join("\n  ")}`);
  console.log(`See ${report} for where (penetration-look.mjs shoots each spot).`);
  process.exit(1);
}
if (update && better.length) writeFileSync(baselineFile, JSON.stringify(next, null, 1) + "\n");
if (!partial && better.length) console.log(`Fewer than the baseline (${update ? "baseline updated" : "run with --update to lock them in"}):\n  ${better.join("\n  ")}`);
