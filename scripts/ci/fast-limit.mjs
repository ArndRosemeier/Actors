// Arnd's rule (2026-12-11), before the 2 minute budget: a fast test finishes in 100 ms or less.
// `npm test` writes vitest's JSON report and this fails the run for any test over the limit:
// make it lighter, or make it slow (`it.skipIf(!SLOW)(...)` with `const SLOW =
// process.env.ACTORS_SLOW === "1"`; the slow suite is `ACTORS_SLOW=1 npm test`). vitest runs one
// file at a time (--no-file-parallelism) so a test's time is its own: files in parallel made CI swing 3x.
import { readFileSync } from "node:fs";

const LIMIT_MS = 100;
if (process.env.ACTORS_SLOW === "1") process.exit(0);
const report = JSON.parse(readFileSync(process.argv[2], "utf8"));
const over = [];
for (const file of report.testResults) {
  for (const t of file.assertionResults) {
    if (t.status === "passed" && (t.duration ?? 0) > LIMIT_MS) over.push([t.duration, t.fullName, file.name]);
  }
}
over.sort((a, b) => b[0] - a[0]);
for (const [ms, name, file] of over) {
  console.error(`over 100 ms: ${name} (${file}): ${Math.round(ms)} ms. Make it lighter or make it slow.`);
}
process.exit(over.length ? 1 : 0);
