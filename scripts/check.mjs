#!/usr/bin/env node
// The check before every merge to main: what GitHub CI ran on every push and pull request until
// 2026-12-17 (ci.yml, rust.yml). Tests run where the work is done, not on GitHub (Arnd,
// 2026-12-17: GitHub is congested at times, and we run the tests anyway). Exit 0 is green;
// merge only on green.
//
//   npm run check            typecheck, the fast tests, the viewer build; the Rust port when
//                            rust/ differs from origin/main
//   npm run check -- --rust  the Rust port too, whatever changed
//
// The limits are unchanged: every fast test 100 ms or less (scripts/ci/fast-limit.mjs), all of
// them within 2 minutes. The slow suite (ACTORS_SLOW=1, the clipping gate) runs only when Arnd
// starts or approves it; the golden test still runs with the Pages deploy, which builds the packs.
import { execSync, spawnSync } from "node:child_process";

const steps = [
  ["typecheck", "npm", ["run", "typecheck"]],
  ["fast tests", "npm", ["test"]],
  ["viewer build", "npm", ["run", "build"]],
];

function rustChanged() {
  try {
    execSync("git fetch -q origin main:refs/remotes/origin/main", { stdio: "ignore" });
  } catch {
    // Offline: compare with what origin/main was last time.
  }
  const base = execSync("git merge-base origin/main HEAD").toString().trim();
  // Notes (*.md) change nothing the Rust checks look at.
  const paths = ["--", "rust", ":(exclude,glob)rust/**/*.md"];
  const diff = spawnSync("git", ["diff", "--quiet", base, ...paths]);
  const untracked = execSync(`git ls-files --others --exclude-standard ${paths.map((p) => `"${p}"`).join(" ")}`).toString().trim();
  return diff.status !== 0 || untracked !== "";
}

if (process.argv.includes("--rust") || rustChanged()) {
  const rust = { cwd: "rust" };
  steps.push(
    ["rust format", "cargo", ["fmt", "--check"], rust],
    ["rust clippy", "cargo", ["clippy", "--all-targets", "--", "-D", "warnings"], rust],
    ["rust tests", "cargo", ["test"], rust],
    // The Engine adapter is outside default-members (needs libasound2-dev, libudev-dev).
    ["rust clippy (actors-engine)", "cargo", ["clippy", "-p", "actors-engine", "--all-targets", "--", "-D", "warnings"], rust],
    ["rust tests (actors-engine)", "cargo", ["test", "-p", "actors-engine"], rust],
  );
}

for (const [name, cmd, args, opts] of steps) {
  const start = Date.now();
  console.log(`check: ${name} ...`);
  const r = spawnSync(cmd, args, { stdio: "inherit", shell: process.platform === "win32", ...opts });
  const s = Math.round((Date.now() - start) / 1000);
  if (r.status !== 0) {
    console.error(`check: ${name} FAILED (${s} s)`);
    process.exit(1);
  }
  console.log(`check: ${name} ok (${s} s)`);
}
console.log("check: green");
