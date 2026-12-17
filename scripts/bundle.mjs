// Build the release bundle: what each lane actually changed, as a unified diff.
// Reads a finished run from disk, so it costs nothing to produce.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = path.join(ROOT, 'workspace');

function walk(dir, out = [], base = dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walk(abs, out, base);
    else out.push(path.relative(base, abs).split(path.sep).join('/'));
  }
  return out;
}

/** Plain LCS line diff, small enough for these files and easy to read. */
function diffLines(a, b) {
  const A = a.split('\n');
  const B = b.split('\n');
  const n = A.length;
  const m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push([' ', A[i]]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push(['-', A[i]]); i++; }
    else { out.push(['+', B[j]]); j++; }
  }
  while (i < n) out.push(['-', A[i++]]);
  while (j < m) out.push(['+', B[j++]]);
  return out;
}

function unified(relPath, before, after) {
  const lines = diffLines(before, after);
  const added = lines.filter((l) => l[0] === '+').length;
  const removed = lines.filter((l) => l[0] === '-').length;
  // keep the hunks readable: only the changed region plus two lines of context
  const keep = [];
  let budget = 3;
  let lastChange = -99;
  lines.forEach((l, idx) => {
    if (l[0] !== ' ') { lastChange = idx; keep.push(l); budget = 3; }
    else if (budget > 0 || idx - lastChange <= 2) { keep.push(l); budget -= 1; }
  });
  const text = keep.map(([sign, line]) => `${sign}${line}`).join('\n');
  return { path: relPath, added, removed, diff: text, truncated: keep.length !== lines.length };
}

function laneBundle(workDir) {
  const files = walk(workDir);
  const changed = [];
  for (const rel of files) {
    const after = fs.readFileSync(path.join(workDir, rel), 'utf8');
    const beforePath = path.join(TEMPLATE, rel);
    const before = fs.existsSync(beforePath) ? fs.readFileSync(beforePath, 'utf8') : '';
    if (before === after) continue;
    changed.push(unified(rel, before, after));
  }
  changed.sort((a, b) => (b.added + b.removed) - (a.added + a.removed));
  return { filesChanged: changed.length, added: changed.reduce((n, f) => n + f.added, 0), removed: changed.reduce((n, f) => n + f.removed, 0), files: changed };
}

const runArg = process.argv[2];
const runDir = runArg
  ? path.resolve(ROOT, runArg)
  : path.join(ROOT, 'runs', fs.readdirSync(path.join(ROOT, 'runs')).filter((d) => fs.existsSync(path.join(ROOT, 'runs', d, 'report.json'))).sort().pop());

const bundle = { runId: path.basename(runDir), generatedAt: new Date().toISOString(), lanes: {} };
for (const lane of ['lockstep', 'baseline']) {
  const workDir = path.join(runDir, lane, 'workspace');
  if (fs.existsSync(workDir)) bundle.lanes[lane] = laneBundle(workDir);
}

fs.writeFileSync(path.join(ROOT, 'artifacts', 'release-bundle.json'), JSON.stringify(bundle, null, 2));
for (const [lane, b] of Object.entries(bundle.lanes)) {
  console.log(`${lane.padEnd(9)} ${b.filesChanged} files, +${b.added} -${b.removed}`);
  for (const f of b.files) console.log(`   ${f.path}  +${f.added} -${f.removed}`);
}
console.log(`→ artifacts/release-bundle.json`);
