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
  // only runs graded by the full eleven-check suite
  .filter(({ r }) => Object.values(r.lanes || {}).some((l) => l.total === 11))
  .sort((a, b) => a.r.generatedAt.localeCompare(b.r.generatedAt));

if (!reports.length) {
  console.log('no eleven-check runs yet');
  process.exit(1);
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const range = (xs) => `${Math.min(...xs)}..${Math.max(...xs)}`;

const rows = reports.map(({ r }) => {
  const l = r.lanes.lockstep;
  const b = r.lanes.baseline;
  return {
    run: r.runId,
    lockstep: l ? { passed: l.passed, total: l.total, compactions: l.compactions, cost: l.usage.cost, seconds: Math.round(l.turns.reduce((n, t) => n + t.ms, 0) / 1000) } : null,
    baseline: b ? { passed: b.passed, total: b.total, compactions: b.compactions, cost: b.usage.cost, seconds: Math.round(b.turns.reduce((n, t) => n + t.ms, 0) / 1000) } : null,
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

console.log('run                                    lockstep        baseline        compactions');
for (const r of rows) {
  const f = (x) => (x ? `${x.passed}/${x.total} $${x.cost.toFixed(3)}`.padEnd(15) : ''.padEnd(15));
  console.log(`${r.run.padEnd(38)} ${f(r.lockstep)} ${f(r.baseline)} ${r.lockstep?.compactions} / ${r.baseline?.compactions}`);
}
console.log('');
for (const [lane, s] of Object.entries(summary)) {
  console.log(`${lane.padEnd(9)} ${s.runs} runs · checks ${s.checks} (mean ${s.meanChecks}) · compactions ${s.compactions} · ~${s.meanSeconds}s · $${s.meanCostUsd}`);
}
console.log('\n-> artifacts/variance.json');
