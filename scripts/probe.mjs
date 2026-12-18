// Reproducible SubQ capability probe. Everything the README claims about request size, cache reuse
// and needle recall comes from artifacts/probe.json, which this script writes.
//
//   node scripts/probe.mjs            # ~$0.16 of API calls
//
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SubQ, outputText, usageOf } from '../src/subq.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const key = process.env.SUBQ_API_KEY;
if (!key) { console.error('SUBQ_API_KEY is not set'); process.exit(1); }

const svc = Array.from({ length: 38 }, (_, i) => `svc-${String(i).padStart(2, '0')}`);
const regions = ['eu-west', 'us-east', 'apac-sg', 'latam-br'];
const routes = ['payouts', 'ledger', 'webhook', 'recon', 'billing', 'kyc', 'wallet', 'risk'];
let seed = 20261217;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));

const lines = [];
let chars = 0;
while (chars < 4_050_000) {
  const line = `${pick(svc)}/${pick(regions)}/${pick(routes)}/handler_${lines.length}.ts:L${lines.length}: validate(header='${pick(['X-Auth', 'X-Sig-V0', 'X-Trace-Id', 'Idempotency-Key'])}', retention_days=${int(1, 400)}, mode='${pick(['net_daily', 'gross_instant', 'batch'])}', note='route ${pick(routes)} in ${pick(regions)} for ${pick(svc)} tenant-scope ${int(1000, 9999)}')`;
  lines.push(line);
  chars += line.length + 1;
}
const n = lines.length;
const plants = [Math.floor(n * 0.05), Math.floor(n * 0.5), Math.floor(n * 0.99)];
lines[plants[0]] = `ops/vip-sla-ledger.md:L${plants[0]}: ACME-EU requires dual-signature header X-Sig-V1 on every payouts call until Q2; removing it triggers a 5% SLA credit.`;
lines[plants[1]] = `billing/grandfather-rules.ts:L${plants[1]}: tenants with settlement_mode=='net_daily' AND onboarded_before<'2025-07-01' keep payload-hash dedupe.`;
lines[plants[2]] = `audit/idempotency-matrix.md:L${plants[2]}: NOTE (negative evidence): no service in this corpus implements idempotent DELETE rollback.`;

const corpus = lines.join('\n');
const question = `\n\n---\nUsing ONLY the corpus above, answer exactly:
1) HEADER: <exact header name> for TENANT: <tenant>
2) CUTOFF: <exact date>
3) IDEMPOTENT_DELETE: <YES or NO>
4) EVIDENCE: <line ids>`;

const expect = { header: 'X-Sig-V1', tenant: 'acme-eu', cutoff: '2025-07-01', idempotentDelete: 'NO', lines: plants };

const client = new SubQ({ apiKey: key, minIntervalMs: 500 });
const t0 = Date.now();
let first = await client.responses({
  model: 'subq-savant-1.4',
  input: corpus + question,
  reasoning: { effort: 'low' },
  max_output_tokens: 2000,
}, 'probe');
// reasoning and the answer share one output budget: a small cap can return an empty answer
if (!outputText(first).trim()) {
  first = await client.responses({
    model: 'subq-savant-1.4',
    previous_response_id: first.id,
    input: 'The previous answer was cut off by the output cap. Answer the four numbered questions now, briefly.',
    reasoning: { effort: 'low' },
    max_output_tokens: 2000,
  }, 'probe-retry');
}
const firstMs = Date.now() - t0;
const answer = outputText(first);

const scored = {
  header: /X-Sig-V1/i.test(answer) && /acme-eu/i.test(answer),
  cutoff: /2025-07-01/.test(answer),
  // read the answer's own field: /NO/i also matched "nothing" and "NOTE"
  idempotentDelete: /IDEMPOTENT_DELETE\s*:\s*NO\b/i.test(answer),
  lines: plants.every((p) => new RegExp(`L${p}\\b`).test(answer)),
};

const t1 = Date.now();
const second = await client.responses({
  model: 'subq-savant-1.4',
  previous_response_id: first.id,
  input: 'Quote verbatim the sentence from the SLA line you cited, and repeat its line id.',
  reasoning: { effort: 'low' },
  max_output_tokens: 400,
}, 'probe-followup');
const followup = { ms: Date.now() - t1, usage: usageOf(second), text: outputText(second).slice(0, 400) };

const third = await client.responses({
  model: 'subq-savant-1.4',
  previous_response_id: second.id,
  input: 'Name the exact rule that grandfathers tenants and the single line that proves no idempotent DELETE exists.',
  reasoning: { effort: 'low' },
  max_output_tokens: 500,
}, 'probe-followup');
const recall = {
  third: { usage: usageOf(third), text: outputText(third).slice(0, 500) },
  quotedSla: /X-Sig-V1/.test(followup.text),
  namedRule: /net_daily/.test(outputText(third)),
  namedAbsence: new RegExp(`L${plants[2]}`).test(outputText(third)),
};

const report = {
  generatedAt: new Date().toISOString(),
  corpus: { chars: corpus.length, lines: n, estTokens: Math.round(corpus.length / 3.85), plants },
  request: { ms: firstMs, usage: usageOf(first), responseId: first.id },
  answer: { text: answer.slice(0, 800), scored, allCorrect: Object.values(scored).every(Boolean) },
  chainedTurn: followup,
  chainedTurn2: recall,
  totals: client.usage,
};

fs.mkdirSync(path.join(ROOT, 'artifacts'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'artifacts', 'probe.json'), JSON.stringify(report, null, 2));

console.log(JSON.stringify({
  inputTokens: report.request.usage.input,
  cachedTokens: report.request.usage.cached,
  firstMs,
  answerCorrect: report.answer.allCorrect,
  followupInput: followup.usage.input,
  followupCached: followup.usage.cached,
  followupMs: followup.ms,
  cost: report.totals.cost.toFixed(4),
}, null, 2));
