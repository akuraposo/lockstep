// Aggregate repeated runs so the numbers are a distribution, not one anecdote.
// Reads runs/*/report.json and writes artifacts/variance.json.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNS = path.join(ROOT, 'runs');

const reports = fs.readdirSync(RUNS)
  .map((d) => path.join(RUNS, d, 'report.json'))
  .filter((p) => fs.existsSync(p))
  .map((p) => ({ p, r: JSON.parse(fs.readFileSync(p, 'utf8')) }))
  // only runs where both lanes were graded by the same suite
  .filter(({ r }) => {
    const l = r.lanes?.lockstep;
    const b = r.lanes?.baseline;
    return l && b && l.total === b.total && l.total >= 10;
  })
  .sort((a, b) => a.r.generatedAt.localeCompare(b.r.generatedAt));

if (!reports.length) {
  console.log('no eleven-check runs yet');
  process.exit(1);
}

const TEMPLATE = path.join(ROOT, 'workspace');

/** How much each lane actually rewrote: changed files and changed lines. */
function churn(workDir) {
  if (!fs.existsSync(workDir)) return null;
  let files = 0;
  let added = 0;
  const walk = (dir, rel = '') => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) { walk(abs, r); continue; }
      const after = fs.readFileSync(abs, 'utf8');
      const beforePath = path.join(TEMPLATE, r);
      const before = fs.existsSync(beforePath) ? fs.readFileSync(beforePath, 'utf8') : '';
      if (before === after) continue;
      files += 1;
      const a = before ? before.split('\n') : [];
      const b = after ? after.split('\n') : [];
      // churn = lines added + lines removed, and a duplicated added line counts twice:
      // comparing against a set counted only the first copy of each and never removals.
      const countsB = new Map();
      for (const l of b) countsB.set(l, (countsB.get(l) || 0) + 1);
      const countsA = new Map();
      for (const l of a) countsA.set(l, (countsA.get(l) || 0) + 1);
      let addedHere = 0;
      let removedHere = 0;
      for (const [l, n] of countsB) addedHere += Math.max(0, n - (countsA.get(l) || 0));
      for (const [l, n] of countsA) removedHere += Math.max(0, n - (countsB.get(l) || 0));
      added += addedHere + removedHere;
    }
  };
  walk(workDir);
  // a run made against an older corpus disagrees with the current template on every file
  if (files > 40) return { files: null, linesTouched: null, note: 'corpus drift' };
  return { files, linesTouched: added };
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const range = (xs) => `${Math.min(...xs)}..${Math.max(...xs)}`;

const rows = reports.map(({ r }) => {
  const l = r.lanes.lockstep;
  const b = r.lanes.baseline;
  return {
    run: r.runId,
    lockstep: l ? { passed: l.passed, total: l.total, error: l.error || null, compactions: l.compactions, cost: l.usage.cost, seconds: Math.round(l.turns.reduce((n, t) => n + t.ms, 0) / 1000), ...churn(path.join(RUNS, r.runId, 'lockstep', 'workspace')) } : null,
    baseline: b ? { passed: b.passed, total: b.total, error: b.error || null, compactions: b.compactions, cost: b.usage.cost, seconds: Math.round(b.turns.reduce((n, t) => n + t.ms, 0) / 1000), ...churn(path.join(RUNS, r.runId, 'baseline', 'workspace')) } : null,
  };
});

const pick = (fn) => rows.map(fn).filter((v) => typeof v === 'number');
const summary = {};
for (const [lane, key] of [['lockstep', 'lockstep'], ['baseline', 'baseline']]) {
  const passed = pick((x) => x[key]?.passed);
  const cost = pick((x) => x[key]?.cost);
  const secs = pick((x) => x[key]?.seconds);
  const comp = pick((x) => x[key]?.compactions);
  if (!passed.length) continue;
  summary[lane] = {
    runs: passed.length,
    checks: range(passed),
    meanChecks: Number(mean(passed).toFixed(2)),
    compactions: range(comp),
    meanCostUsd: Number(mean(cost).toFixed(4)),
    meanSeconds: Math.round(mean(secs)),
  };
}

const out = { generatedAt: new Date().toISOString(), runs: rows, summary };
fs.writeFileSync(path.join(ROOT, 'artifacts', 'variance.json'), JSON.stringify(out, null, 2));

console.log('run                                    unbroken          retrieval         compactions   churn (files/lines)');
for (const r of rows) {
  const f = (x) => (x ? `${x.passed}/${x.total}${x.error ? ' ERR' : ''} $${x.cost.toFixed(3)}`.padEnd(17) : ''.padEnd(17));
  const g = (x) => (x && x.files ? x.files + '/' + x.linesTouched : '-');
  const ch = `${g(r.lockstep)} vs ${g(r.baseline)}`;
  console.log(`${r.run.padEnd(38)} ${f(r.lockstep)} ${f(r.baseline)} ${String(r.lockstep?.compactions)}/${String(r.baseline?.compactions)}`.padEnd(96) + ch);
}
console.log('');
for (const [lane, s] of Object.entries(summary)) {
  console.log(`${lane.padEnd(9)} ${s.runs} runs · checks ${s.checks} (mean ${s.meanChecks}) · compactions ${s.compactions} · ~${s.meanSeconds}s · $${s.meanCostUsd}`);
}
console.log('\n-> artifacts/variance.json');
