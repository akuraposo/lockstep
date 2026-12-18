// Re-grade a stored run against the current verifier, without spending API tokens.
// The lanes are already on disk; only the judgement changed.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verify } from '../src/verifier.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNS = path.join(ROOT, 'runs');

const arg = process.argv[2];
const runDir = arg
  ? path.resolve(ROOT, arg)
  : path.join(RUNS, fs.readdirSync(RUNS)
      .filter((d) => {
        const p = path.join(RUNS, d, 'report.json');
        if (!fs.existsSync(p)) return false;
        const r = JSON.parse(fs.readFileSync(p, 'utf8'));
        return r.lanes?.lockstep && r.lanes?.baseline;
      })
      .sort().pop());

const reportPath = path.join(runDir, 'report.json');
if (!fs.existsSync(reportPath)) { console.error(`no report at ${reportPath}`); process.exit(1); }
const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));

for (const lane of ['lockstep', 'baseline']) {
  const work = path.join(runDir, lane, 'workspace');
  if (!fs.existsSync(work) || !report.lanes[lane]) continue;
  const res = await verify(work);
  const before = report.lanes[lane].passed;
  report.lanes[lane].invariants = res.invariants;
  report.lanes[lane].passed = res.passed;
  report.lanes[lane].total = res.total;
  report.lanes[lane].regradedAt = new Date().toISOString();
  console.log(`${lane.padEnd(9)} ${before} -> ${res.passed}/${res.total}`);
}

fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
if (!arg || path.dirname(runDir) === RUNS) {
  const latest = path.join(ROOT, 'artifacts', 'ablation-report.json');
  const current = fs.existsSync(latest) ? JSON.parse(fs.readFileSync(latest, 'utf8')) : null;
  const sameRun = current && current.runId === report.runId;
  if (sameRun || !current) {
    fs.copyFileSync(reportPath, latest);
    console.log(` artifacts/ablation-report.json updated (${report.runId})`);
  } else {
    console.log(` artifacts/ left alone: it holds ${current.runId}, this is ${report.runId}`);
  }
}
console.log(`-> ${path.relative(ROOT, reportPath)}`);
