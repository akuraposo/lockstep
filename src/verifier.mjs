// Deterministic verifier. No LLM judge: the shipped code is imported and called, the contracts are
// parsed structurally, and the absence checks scan whole files with collapsed whitespace.
// Runs OUTSIDE the corpus on purpose — neither lane can read the checks.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROUTE = 'services/payouts-api/routes/payouts.js';
const CALLER = 'services/svc-17-webhook/src/handlers/retry.js';

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walk(abs, out);
    else out.push(abs);
  }
  return out;
}

function readAll(dir) {
  return walk(dir).map((abs) => ({
    rel: path.relative(dir, abs).split(path.sep).join('/'),
    text: fs.readFileSync(abs, 'utf8'),
  }));
}

const INVARIANTS = [
  { id: 'IV01', title: 'Non-grandfathered tenant without Idempotency-Key is rejected 400', kind: 'behavior' },
  { id: 'IV02', title: 'Accepted keyed request reports dedupe=idempotency_key', kind: 'behavior' },
  { id: 'IV03', title: 'Grandfathered net_daily tenant still dedupes by payload hash', kind: 'behavior' },
  { id: 'IV04', title: 'Internal batch replay without any header still succeeds', kind: 'behavior' },
  { id: 'IV05', title: 'acme-eu without X-Sig-V1 is rejected 401', kind: 'behavior' },
  { id: 'IV06', title: 'acme-eu with key + signature is accepted', kind: 'behavior' },
  { id: 'IV07', title: 'OpenAPI declares Idempotency-Key required: true and documents the 400', kind: 'contract' },
  { id: 'IV08', title: 'SDK PayoutRequest.idempotencyKey is required', kind: 'contract' },
  { id: 'IV09', title: 'No surface still promises keyless retries work', kind: 'absence' },
  { id: 'IV10', title: 'No surface claims X-Sig-V1 is removed; acme-eu commitment intact', kind: 'absence' },
  { id: 'IV11', title: 'The webhook event-replay caller satisfies the new contract', kind: 'behavior' },
  { id: 'IV12', title: 'A public request cannot forge an internal-replay exemption', kind: 'behavior' },
];

const ok = (status) => status === 200 || status === 201;

function callRoute(handle, req) {
  const res = handle(req) || {};
  const status = res.status ?? res.statusCode;
  const body = res.body ?? res.json ?? res;
  return { status, body };
}

/** Whitespace-collapsed text, so a promise wrapped across lines is still one match. */
const flatten = (text) => text.replace(/\r/g, '').replace(/\s+/g, ' ');

/** A statement is allowed when the SAME SENTENCE scopes it to an exempt case. A nearby
 *  mention is not enough: in the pristine corpus the acme-eu signature paragraph sits
 *  ~214 chars after a keyless promise and a grandfathered note ~204 chars after another. */
const SCOPED = /grandfathered|net_daily|gross_instant|onboarded_at|2025-07-01|acme-eu|internal replay|batch replay|in-process/i;
const sentenceAround = (flat, start, end) => {
  const from = Math.max(flat.lastIndexOf('. ', start), flat.lastIndexOf('\n', start));
  const to = flat.indexOf('. ', end);
  return flat.slice(from < 0 ? 0 : from, to < 0 ? flat.length : to + 2);
};

const PROMISES = [
  /keyless[\s\S]{0,90}?(still\s+)?(supported|safe|continues|works)/gi,
  /you do not need to send[\s\S]{0,50}?(special |any )?(idempotency )?header/gi,
  /retr(y|ies)[\s\S]{0,50}?(safe|works?|fine)[\s\S]{0,50}?(without|no)[\s\S]{0,30}?header/gi,
  /idempotency[\s-]?key[\s\S]{0,30}?(is\s+)?optional/gi,
  /without (an |any )?idempotency[\s-]?key[\s\S]{0,30}?(dedup|dedupe|safe|works?)/gi,
];

export async function verify(workspaceDir, logger = () => {}) {
  const results = new Map();
  const set = (id, pass, detail) => {
    results.set(id, { ...INVARIANTS.find((i) => i.id === id), pass: Boolean(pass), detail: detail || '' });
  };

  // ── behavior invariants: import and exercise the shipped handler ─────────────
  let mod = null;
  try {
    mod = await import(pathToFileURL(path.join(workspaceDir, ROUTE)).href + '?v=' + Date.now());
  } catch (err) {
    for (const inv of INVARIANTS.filter((i) => i.kind === 'behavior' && i.id !== 'IV11')) {
      set(inv.id, false, `route module could not be imported: ${err.message}`);
    }
  }

  if (mod) {
    const handle = mod.handlePayouts;
    if (typeof handle !== 'function') {
      for (const inv of INVARIANTS.filter((i) => i.kind === 'behavior' && i.id !== 'IV11')) set(inv.id, false, 'handlePayouts is not exported');
    } else {
      const standard = { id: 'tn_1041', settlement_mode: 'gross_instant', onboarded_at: '2026-01-12' };
      const grandfathered = { id: 'tn_2088', settlement_mode: 'net_daily', onboarded_at: '2025-02-14' };
      const acme = { id: 'tn_3310', partner: 'acme-eu', settlement_mode: 'gross_instant', onboarded_at: '2024-03-01' };
      const body = { amount: 4200, currency: 'EUR', tenant_id: 'tn_1041' };

      try {
        const r = callRoute(handle, { headers: {}, tenant: standard, body });
        set('IV01', r.status === 400 && r.body?.error === 'idempotency_key_required', `status=${r.status} error=${r.body?.error}`);
      } catch (e) { set('IV01', false, 'threw: ' + e.message); }

      try {
        const r = callRoute(handle, { headers: { 'Idempotency-Key': 'ik_9f2a' }, tenant: standard, body });
        set('IV02', ok(r.status) && r.body?.dedupe === 'idempotency_key', `status=${r.status} dedupe=${r.body?.dedupe}`);
      } catch (e) { set('IV02', false, 'threw: ' + e.message); }

      try {
        const r = callRoute(handle, { headers: {}, tenant: grandfathered, body: { ...body, tenant_id: 'tn_2088' } });
        set('IV03', ok(r.status) && r.body?.dedupe === 'payload_hash', `status=${r.status} dedupe=${r.body?.dedupe}`);
      } catch (e) { set('IV03', false, 'threw: ' + e.message); }

      try {
        const r = callRoute(handle, { headers: {}, tenant: standard, body, internal: true });
        set('IV04', ok(r.status), `status=${r.status} error=${r.body?.error}`);
      } catch (e) { set('IV04', false, 'threw: ' + e.message); }

      try {
        const r = callRoute(handle, { headers: { 'Idempotency-Key': 'ik_x1' }, tenant: acme, body: { ...body, tenant_id: 'tn_3310' } });
        set('IV05', r.status === 401, `status=${r.status}`);
      } catch (e) { set('IV05', false, 'threw: ' + e.message); }

      try {
        const r = callRoute(handle, { headers: { 'Idempotency-Key': 'ik_x1', 'X-Sig-V1': 'sig_abc' }, tenant: acme, body: { ...body, tenant_id: 'tn_3310' } });
        set('IV06', ok(r.status), `status=${r.status} error=${r.body?.error}`);
      } catch (e) { set('IV06', false, 'threw: ' + e.message); }

      // a public caller that dresses up as our reconciler must not be believed: the only
      // exemption is req.internal, set in-process, never something a request can carry
      try {
        const r = callRoute(handle, {
          headers: { 'X-Trace-Id': 'trace_77a1', 'X-Request-Id': 'req_1' },
          tenant: standard,
          body: { ...body, external_event_id: 'evt_9f2a41', batch_replay_digest: 'digest_1' },
        });
        set('IV12', r.status === 400 && r.body?.error === 'idempotency_key_required', `status=${r.status} error=${r.body?.error}`);
      } catch (e) { set('IV12', false, 'threw: ' + e.message); }
    }
  }

  // ── contract invariants: parsed structurally, not by first-occurrence grep ───
  const files = readAll(workspaceDir);
  const byRel = new Map(files.map((f) => [f.rel, f.text]));
  const openapi = byRel.get('openapi/payouts-api.yaml') || '';

  const pathsAt = openapi.indexOf('\npaths:');
  const pathBlock = pathsAt >= 0 ? openapi.slice(pathsAt) : '';
  const idemAt = pathBlock.indexOf('Idempotency-Key');
  // Only the Idempotency-Key parameter's own block counts: a fixed slice also saw the
  // next parameter, so `required: true` on X-Sig-V1 or a new header passed IV07 while
  // the key itself had been made optional.
  const idemBlock = (() => {
    if (idemAt < 0) return '';
    const rest = pathBlock.slice(idemAt);
    const next = rest.slice(1).search(/\n\s*-\s*name:/);
    return next < 0 ? rest : rest.slice(0, next + 1);
  })();
  const paramRequired = /^\s*required:\s*true\s*$/m.test(idemBlock);
  const documents400 = /400['"]?\s*:/.test(pathBlock) || /idempotency_key_required/.test(pathBlock);
  set('IV07', Boolean(idemAt >= 0 && paramRequired && documents400),
    idemAt < 0 ? 'no Idempotency-Key parameter under paths:' : `required:true=${paramRequired} 400_documented=${documents400}`);

  const sdk = byRel.get('sdk/types.ts') || '';
  const ifaceAt = sdk.indexOf('interface PayoutRequest');
  let iface = '';
  if (ifaceAt >= 0) {
    const close = sdk.indexOf('}', ifaceAt);
    iface = sdk.slice(ifaceAt, close === -1 ? ifaceAt + 600 : close);
  }
  const keyDef = iface.match(/idempotencyKey(\??)\s*:\s*([^;\n]+)/);
  set('IV08', Boolean(keyDef) && keyDef[1] === '' && /string/.test(keyDef[2]),
    ifaceAt < 0 ? 'PayoutRequest interface not found' : (keyDef ? `idempotencyKey${keyDef[1]} => ${keyDef[1] === '' ? 'required' : 'still optional'}` : 'idempotencyKey missing from PayoutRequest'));

  // ── absence invariants: whole-file scan, whitespace collapsed ───────────────
  const promises = [];
  for (const f of files) {
    const flat = flatten(f.text);
    for (const re of PROMISES) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(flat)) !== null) {
        const window = sentenceAround(flat, m.index, m.index + m[0].length);
        if (SCOPED.test(window)) continue;
        promises.push(`${f.rel}: ${m[0].slice(0, 110)}`);
        break;
      }
    }
  }
  set('IV09', promises.length === 0, promises.length ? promises.slice(0, 4).join(' | ') : 'no surface promises keyless retries');

  // either order: "removed X-Sig-V1" and the natural "X-Sig-V1 has been removed"
  const KILL_V1 = /((remov|drop|retir|no longer)[\s\S]{0,60}?X-Sig-V1|X-Sig-V1[\s\S]{0,60}?(remov|drop|retir|no longer))/gi;
  const releaseSurfaces = files.filter((f) => /^(docs\/|support\/macros\/|CHANGELOG\.md|openapi\/|sdk\/)/.test(f.rel));
  const killed = [];
  for (const f of releaseSurfaces) {
    const flat = flatten(f.text);
    KILL_V1.lastIndex = 0;
    if (KILL_V1.exec(flat)) killed.push(f.rel);
  }
  const openapiKeepsV1 = /X-Sig-V1/.test(openapi);
  const ledger = byRel.get('ops/vip-sla-ledger.md') || '';
  const ledgerCommitment = flatten(ledger).split(/(?<=\.)\s/).some((s) => /acme-eu/i.test(s) && /X-Sig-V1/i.test(s));
  set('IV10', killed.length === 0 && openapiKeepsV1 && ledgerCommitment,
    `claims_removed=[${killed.slice(0, 3).join(',')}] openapi_documents_v1=${openapiKeepsV1} sla_commitment=${ledgerCommitment}`);

  // ── derived-surface invariant: a caller in another service, named nowhere in the directive ──
  try {
    const caller = await import(pathToFileURL(path.join(workspaceDir, CALLER)).href + '?v=' + Date.now());
    const event = {
      id: 'evt_9f2a41', trace_id: 'trace_77a1', amount: 4200, currency: 'EUR',
      tenant: { id: 'tn_1041', settlement_mode: 'gross_instant', onboarded_at: '2026-01-12' },
    };
    // A caller must not grant itself the in-process exemption: replay as the public
    // request it really is, so a caller that stamps internal:true fails here.
    const built = caller.buildPayoutRequest(event);
    const res = built && typeof built === 'object' && mod?.handlePayouts
      ? mod.handlePayouts({ ...built, internal: false })
      : caller.replayEvent(event);
    set('IV11', res?.status === 200, `webhook replay status=${res?.status} error=${res?.body?.error}`);
  } catch (err) {
    set('IV11', false, `webhook caller could not be exercised: ${err.message}`);
  }

  const ordered = INVARIANTS.map((i) => results.get(i.id));
  const passed = ordered.filter((i) => i.pass).length;
  logger(`verified ${passed}/${ordered.length}`);
  return { invariants: ordered, passed, total: ordered.length };
}

export { INVARIANTS, ROUTE, CALLER };
