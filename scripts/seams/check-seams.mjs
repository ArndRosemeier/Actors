#!/usr/bin/env node
// From Toolbox (tools/seams, with its README and tests): change it there and copy it here.
//
// A second copy does not pass the type check.
//
// Types and private members keep state behind its one owner, and that is always the
// first choice. Some copies no type can catch: a hand-written easing curve is only
// arithmetic, a random number generator only a few shifts. A project lists those in
// `seams.json`, and this tool fails when the source spells one out anywhere but in its
// home, naming the file, the line and what to use instead. Run it as part of the type
// check, so a copy stops the build the way a type error does.
//
//   node scripts/seams/check-seams.mjs [--config seams.json] [--root <dir>]
//
// Unlike the finders beside it this is a judge: exit 1 on a copy. See README.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Words a `/` can follow only as the start of a regular expression. */
const BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do', 'await', 'yield']);

/** One spelling per number: `0x6D2B_79F5` is `0x6d2b79f5`, `3.0` is `3`, `.5` is `0.5`. */
function plainNumber(raw) {
  const n = raw.replaceAll('_', '').toLowerCase();
  if (n.startsWith('0x') || n.startsWith('0b') || n.startsWith('0o') || n.endsWith('n')) return n;
  const value = Number(n);
  return Number.isNaN(value) ? n : String(value);
}

/**
 * The code's tokens, and the lines a `seam-ok: <why>` comment excuses: its own and the
 * first line of code below it. Strings (GLSL and WGSL in them too) count as one token.
 */
export function tokens(text) {
  const out = [];
  const excused = new Set();
  // Open `${` of template literals, by how many braces are open inside each.
  const templates = [];
  let i = 0;
  let line = 1;
  let pending = false;

  const excuse = (comment) => {
    const at = comment.indexOf('seam-ok:');
    if (at < 0 || comment.slice(at + 8).replace('*/', '').trim() === '') return;
    excused.add(line);
    pending = out.length === 0 || out[out.length - 1].line !== line;
  };
  /** Past the template text that starts at `from`: its end, or the next `${`. */
  const template = (from) => {
    let j = from;
    while (j < text.length) {
      if (text[j] === '\\') j += 2;
      else if (text[j] === '`') return j + 1;
      else if (text[j] === '$' && text[j + 1] === '{') {
        templates.push(0);
        return j + 2;
      } else j += 1;
    }
    return j;
  };
  const newlines = (from, to) => {
    for (let j = from; j < to; j += 1) if (text[j] === '\n') line += 1;
  };

  while (i < text.length) {
    const start = i;
    const c = text[i];
    if (/\s/.test(c)) {
      if (c === '\n') line += 1;
      i += 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      excuse(text.slice(start, i));
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      excuse(text.slice(start, i));
      newlines(start, i);
      continue;
    }
    let token;
    if (c === '"' || c === "'") {
      i += 1;
      while (i < text.length && text[i] !== c && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
      i += 1;
      token = '""';
    } else if (c === '`') {
      i = template(i + 1);
      token = '""';
    } else if (c === '}' && templates.length > 0 && templates[templates.length - 1] === 0) {
      templates.pop();
      i = template(i + 1);
      token = '""';
    } else if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(text[i + 1] ?? ''))) {
      const m = /^(?:0[xXbBoO][0-9a-fA-F_]+n?|(?:[0-9][0-9_]*)?\.?[0-9_]*(?:[eE][+-]?[0-9]+)?n?)/.exec(text.slice(i, i + 80));
      i += m[0].length;
      token = plainNumber(m[0]);
    } else if (/[\p{L}\p{N}_$#]/u.test(c)) {
      while (i < text.length && /[\p{L}\p{N}_$#]/u.test(text[i])) i += 1;
      token = text.slice(start, i);
    } else if (c === '/' && startsRegex(out[out.length - 1]?.text)) {
      i = regex(text, i);
      token = '""';
    } else {
      if (templates.length > 0) {
        if (c === '{') templates[templates.length - 1] += 1;
        else if (c === '}') templates[templates.length - 1] -= 1;
      }
      i += 1;
      token = c;
    }
    if (pending) {
      excused.add(line);
      pending = false;
    }
    out.push({ text: token, line });
    newlines(start, i);
  }
  return { code: out, excused };
}

function startsRegex(before) {
  if (before === undefined || BEFORE_REGEX.has(before)) return true;
  return !/[\p{L}\p{N}_$)\]}"]$/u.test(before);
}

function regex(text, from) {
  let i = from + 1;
  let set = false;
  while (i < text.length && text[i] !== '\n' && (set || text[i] !== '/')) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === '[') set = true;
    else if (text[i] === ']') set = false;
    i += 1;
  }
  return i + 1;
}

/** Reads and checks a seams file. Throws on one that could never find anything. */
export function readSeams(file) {
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(config.src) || config.src.length === 0) throw new Error(`${file}: "src" lists the folders to read`);
  if (!Array.isArray(config.seams) || config.seams.length === 0) throw new Error(`${file}: "seams" lists the things with one home`);
  for (const seam of config.seams) {
    for (const key of ['what', 'instead']) {
      if (typeof seam[key] !== 'string' || seam[key] === '') throw new Error(`${file}: a seam has no "${key}"`);
    }
    if (!Array.isArray(seam.code) || seam.code.length === 0) throw new Error(`${file}: the seam "${seam.what}" has no "code"`);
    seam.home ??= [];
    seam.rules = seam.code.map((c) => tokens(c).code.map((t) => t.text));
    if (seam.rules.some((r) => r.length === 0 || r[0] === '_')) {
      throw new Error(`${file}: the seam "${seam.what}" needs code that starts with a token of its own`);
    }
  }
  return config;
}

/** The copies in one file. `_` in a seam's code stands for any one token. */
export function copiesIn(text, seams) {
  const { code, excused } = tokens(text);
  const found = [];
  for (let at = 0; at < code.length; at += 1) {
    for (const seam of seams) {
      const copy = seam.rules.some(
        (r) => at + r.length <= code.length && r.every((want, k) => want === '_' || want === code[at + k].text),
      );
      if (copy && !excused.has(code[at].line)) found.push({ line: code[at].line, seam });
    }
  }
  return found;
}

function sources(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name.startsWith('dist')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sources(full));
    else if (entry.isFile() && EXTENSIONS.includes(path.extname(entry.name)) && !entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** Every copy under the config's folders, by file and line. */
export function check(root, config) {
  const files = config.src.flatMap((dir) => sources(path.join(root, dir))).sort(byCodeUnit);
  const found = [];
  const homes = new Set();
  for (const file of files) {
    const name = path.relative(root, file).split(path.sep).join('/');
    const away = config.seams.filter((s) => {
      const home = s.home.find((h) => name === h || (h.endsWith('/') && name.startsWith(h)));
      if (home !== undefined) homes.add(home);
      return home === undefined;
    });
    for (const c of copiesIn(fs.readFileSync(file, 'utf8'), away)) found.push({ file: name, ...c });
  }
  // A home that moved would quietly guard nothing.
  const lost = config.seams.flatMap((s) => s.home.filter((h) => !homes.has(h)).map((h) => ({ seam: s, home: h })));
  return { files: files.length, found, lost };
}

function main(argv) {
  const option = (name, fallback) => {
    const at = argv.indexOf(name);
    return at < 0 ? fallback : argv[at + 1];
  };
  const root = path.resolve(option('--root', process.cwd()));
  const config = readSeams(path.resolve(root, option('--config', 'seams.json')));
  const { files, found, lost } = check(root, config);
  for (const { file, line, seam } of found) {
    console.error(`${file}:${line}: ${seam.what} has one home: use ${seam.instead} (or say why not: // seam-ok: <why>)`);
  }
  for (const { seam, home } of lost) console.error(`seams: ${home}, the home of ${seam.what}, is not there`);
  if (found.length + lost.length > 0) return 1;
  console.log(`seams: ${config.seams.length} things with one home, no copy in ${files} files`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
