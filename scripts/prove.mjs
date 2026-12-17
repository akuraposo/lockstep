// Reproducible ablation: same model, same directive, same verifier.
//   npm run prove            → both lanes
//   npm run prove -- lockstep
//   npm run prove -- baseline

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SubQ } from '../src/subq.mjs';
import { runLockstep, runBaseline } from '../src/harness.mjs';
import { buildWorkspace } from '../src/corpus.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const which = (process.argv[2] || 'both').toLowerCase();
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const runDir = path.join(ROOT, 'runs', runId);
const templateDir = path.join(ROOT, 'workspace');

if (!fs.existsSync(templateDir)) {
  console.log('workspace missing — generating corpus…');
  buildWorkspace(templateDir);
}

const key = process.env.SUBQ_API_KEY;
if (!key) { console.error('SUBQ_API_KEY is not set'); process.exit(1); }

const clients = { lockstep: new SubQ({ apiKey: key, minIntervalMs: 1500 }), baseline: new SubQ({ apiKey: key, minIntervalMs: 400 }) };

const events = [];
const onEvent = (e) => {
  events.push({ t: Date.now(), ...e });
  if (e.type === 'turn_start') process.stdout.write(`\n[${e.lane}] turn ${e.turn} — ${e.role}\n`);
  if (e.type === 'turn') {
    const u = e.usage || {};
    const p = (e.patches || []).filter((x) => x.ok).length;
    process.stdout.write(`  ${(e.ms / 1000).toFixed(1)}s  in=${u.input} cached=${u.cached} out=${u.output} $${(u.cost || 0).toFixed(4)}  patches=${p}\n`);
  }
  if (e.type === 'snap') process.stdout.write(`  snap gate: ${JSON.stringify(e.answers)}\n`);
  if (e.type === 'lane_done') process.stdout.write(`[${e.lane}] ${e.passed}/${e.total} invariants, ${e.compactions} compactions\n`);
};

/** A lane that throws still leaves evidence: the failure is recorded, the other lane runs on. */
async function attempt(lane, fn) {
  try {
    return await fn();
  } catch (err) {
    console.error(`
[${lane}] FAILED: ${err.message}`);
    onEvent({ type: 'lane_failed', lane, message: err.message });
    return {
      lane, error: err.message, invariants: [], passed: 0, total: 0, turns: [],
      compactions: 0, smoke: { ok: false, output: `lane failed: ${err.message}` },
    };
  }
}

const results = {};
if (which === 'lockstep' || which === 'both') {
  results.lockstep = await attempt('lockstep', () => runLockstep({ client: clients.lockstep, templateDir, runDir, onEvent }));
}
if (which === 'baseline' || which === 'both') {
  results.baseline = await attempt('baseline', () => runBaseline({ client: clients.baseline, templateDir, runDir, onEvent }));
}

const report = {
  runId, generatedAt: new Date().toISOString(), task: 'payouts-idempotency',
  model: 'subq-savant-1.4', snapModel: 'subq-snap-1.3',
  lanes: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, {
    passed: v.passed, total: v.total, error: v.error || null, compactions: v.compactions, tapeTokens: v.tapeTokens || null,
    smoke: v.smoke,
    usage: clients[k]?.usage,
    invariants: v.invariants,
    turns: v.turns.map((t) => ({ turn: t.turn, role: t.role, responseId: t.responseId, ms: t.ms, usage: t.usage, patches: t.patches, snap: t.snap || null, compaction: t.compaction || null })),
  }])),
  totals: {
    cost: Object.values(clients).reduce((a, c) => a + c.usage.cost, 0),
    input: Object.values(clients).reduce((a, c) => a + c.usage.input, 0),
    cached: Object.values(clients).reduce((a, c) => a + c.usage.cached, 0),
    calls: Object.values(clients).reduce((a, c) => a + c.usage.calls, 0),
  },
  events,
};

fs.mkdirSync(path.join(ROOT, 'artifacts'), { recursive: true });
fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2));
fs.writeFileSync(path.join(ROOT, 'artifacts', 'ablation-report.json'), JSON.stringify(report, null, 2));

console.log('\n──────── RESULT ────────');
for (const [lane, r] of Object.entries(report.lanes)) {
  console.log(`${lane.padEnd(9)} ${r.passed}/${r.total} invariants  compactions=${r.compactions}  cost=$${(r.usage?.cost || 0).toFixed(4)}`);
}
console.log(`total cost $${report.totals.cost.toFixed(4)} · ${report.totals.calls} calls · cached ${(report.totals.cached / 1e6).toFixed(2)}M`);
console.log(`report → runs/${runId}/report.json`);
process.exit(0);
