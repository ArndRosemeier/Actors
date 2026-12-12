/** Allow two vertices of floating-point noise. Never bank the tolerance on update. */
export function compareLimits(base, now) {
  const better = [], worse = [], next = {};
  for (const key of [...new Set([...Object.keys(base), ...Object.keys(now)])].sort()) {
    const b = base[key] ?? 0, n = now[key] ?? 0;
    if (n > b + 2) worse.push(`${key}: ${b} -> ${n}`);
    else if (n < b) better.push(`${key}: ${b} -> ${n}`);
    const limit = Math.min(b, n);
    if (limit > 0) next[key] = limit;
  }
  return { better, worse, next: worse.length ? null : next };
}

export function partialRun(env) {
  return ["OUTFITS", "POSES", "BODIES", "NOFIX", "NOSHELLS"].some(key => env[key] !== undefined);
}
