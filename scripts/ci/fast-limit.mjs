// Arnd's rule (2026-12-11), before the 2 minute budget: a fast test finishes in 100 ms or less.
// `npm test` writes vitest's JSON report and this fails the run for any test over the limit:
// make it lighter, or make it slow (`it.skipIf(!SLOW)(...)` with `const SLOW =
// process.env.ACTORS_SLOW === "1"`; the slow suite is `ACTORS_SLOW=1 npm test`). vitest runs one
// file at a time (--no-file-parallelism) so a test's time is its own: files in parallel made CI swing 3x.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const LIMIT_MS = 100;
if (process.env.ACTORS_SLOW === "1") process.exit(0);
const OVER_BUDGET = "// Over budget:";

// Why a really important test may take over 100 ms (Arnd, 2026-12-22): the
// `// Over budget: <reason>` line right above it.
function reasonOverBudget(file, title) {
  const lines = readFileSync(file, "utf8").split("\n");
  for (let i = 1; i < lines.length; i++) {
    const above = lines[i - 1].trim();
    if (above.startsWith(OVER_BUDGET) && lines[i].includes(title)) return above.slice(OVER_BUDGET.length).trim();
  }
  return "";
}

// The best of up to five runs of a test on its own: what the test costs, not what a busy machine
// added to it in the full run.
function alone(ms, fullName, file) {
  const out = "node_modules/.vitest-alone.json";
  const pattern = `^${fullName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
  for (let i = 0; i < 5 && ms > LIMIT_MS; i++) {
    const run = spawnSync("npx", ["vitest", "run", file, "-t", pattern, "--reporter=json", `--outputFile.json=${out}`], {
      stdio: "ignore",
      shell: process.platform === "win32",
    });
    if (run.status !== 0) return ms;
    const t = JSON.parse(readFileSync(out, "utf8")).testResults.flatMap((f) => f.assertionResults).find((t) => t.fullName === fullName && t.status === "passed");
    if (!t) return ms;
    ms = Math.min(ms, t.duration);
  }
  return ms;
}

const report = JSON.parse(readFileSync(process.argv[2], "utf8"));
const over = [];
for (const file of report.testResults) {
  for (const t of file.assertionResults) {
    if (t.status !== "passed" || (t.duration ?? 0) <= LIMIT_MS) continue;
    const reason = reasonOverBudget(file.name, t.title);
    if (reason) console.log(`over 100 ms, allowed: ${t.fullName}: ${Math.round(t.duration)} ms: ${reason}`);
    else {
      const ms = alone(t.duration, t.fullName, file.name);
      if (ms > LIMIT_MS) over.push([ms, t.fullName, file.name]);
    }
  }
}
over.sort((a, b) => b[0] - a[0]);
for (const [ms, name, file] of over) {
  console.error(`over 100 ms: ${name} (${file}): ${Math.round(ms)} ms. Make it lighter or make it slow; a really important one may write \`// Over budget: <reason>\` above it.`);
}
process.exit(over.length ? 1 : 0);
