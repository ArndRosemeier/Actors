// Clipping gate: measures poke-through over every outfit (scripts/penetration.mjs) and fails if any
// outfit on either body has more crossings than the baseline allows. Better results print the new
// numbers: write them into the baseline (--update) so the gate only ever tightens.
// Usage: node scripts/clipping-gate.mjs [url] [--update]   (dev server must be running)
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [url = "http://localhost:5173/"] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const update = process.argv.includes("--update");
const baselineFile = join(here, "clipping-baseline.json");
/** Crossings an outfit may gain before the gate fails (float noise between machines). */
const SLACK = 2;

const report = join(process.env.RUNNER_TEMP ?? tmpdir(), "clipping-gate.json");
execFileSync(process.execPath, [join(here, "penetration.mjs"), url, report], { stdio: "inherit" });
const rows = JSON.parse(readFileSync(report, "utf8"));
const now = {};
for (const r of rows) now[`${r.body} ${r.outfit}`] = (now[`${r.body} ${r.outfit}`] ?? 0) + r.count;
const base = JSON.parse(readFileSync(baselineFile, "utf8"));
const worse = [], better = [];
for (const key of new Set([...Object.keys(base), ...Object.keys(now)])) {
  const b = base[key] ?? 0, n = now[key] ?? 0;
  if (n > b + SLACK) worse.push(`${key}: ${b} -> ${n}`);
  else if (n < b) better.push(`${key}: ${b} -> ${n}`);
}
const total = (o) => Object.values(o).reduce((s, x) => s + x, 0);
console.log(`\nClipping gate: ${total(now)} crossings (baseline ${total(base)}).`);
if (better.length) console.log(`Fewer than the baseline (${update ? "baseline updated" : "run with --update to lock them in"}):\n  ${better.join("\n  ")}`);
if (update) {
  const next = Object.fromEntries(Object.keys(now).sort().filter((k) => now[k] > 0).map((k) => [k, now[k]]));
  writeFileSync(baselineFile, JSON.stringify(next, null, 1) + "\n");
}
if (worse.length) {
  console.log(`More garment clipping than the baseline allows:\n  ${worse.join("\n  ")}`);
  console.log(`See ${report} for where (penetration-look.mjs shoots each spot).`);
  process.exit(1);
}
