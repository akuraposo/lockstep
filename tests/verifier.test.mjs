// The verifier is the judge, so it gets tested like one.
// Each case builds a tiny fixture workspace, breaks one thing, and asserts that exactly the
// expected check flips. Run with: npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { verify } from '../src/verifier.mjs';

// ── fixture ──────────────────────────────────────────────────────────────────

const ROUTE = `import { createHash } from 'node:crypto';

const GRACE_SECONDS = 172800;
const GRANDFATHER_MODE = 'net_daily';
const GRANDFATHER_CUTOFF = '2025-07-01';

export function isGrandfathered(tenant) {
  if (!tenant) return false;
  return tenant.settlement_mode === GRANDFATHER_MODE && String(tenant.onboarded_at || '') < GRANDFATHER_CUTOFF;
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === want) return v;
  return undefined;
}

export function handlePayouts(req = {}) {
  const headers = req.headers || {};
  const tenant = req.tenant || {};
  const body = req.body || {};
  const internal = Boolean(req.internal);
  __BODY__
  return { status: 200, body: { payout_id: 'po_1', dedupe: dedupe, grace_seconds: GRACE_SECONDS } };
}`;

const GOOD_BODY = `  if (tenant.partner === 'acme-eu' && !headerValue(headers, 'X-Sig-V1')) {
    return { status: 401, body: { error: 'legacy_partner_signature_required' } };
  }
  const idempotencyKey = headerValue(headers, 'Idempotency-Key');
  if (!idempotencyKey && !internal && !isGrandfathered(tenant)) {
    return { status: 400, body: { error: 'idempotency_key_required' } };
  }
  const dedupe = idempotencyKey ? 'idempotency_key' : 'payload_hash';`;

const CALLER = `import { handlePayouts } from '../../../payouts-api/routes/payouts.js';

export function buildPayoutRequest(event) {
  return {
    headers: __HEADERS__,
    tenant: event.tenant,
    body: { amount: event.amount, currency: event.currency, tenant_id: event.tenant && event.tenant.id },
  };
}

export function replayEvent(event) {
  return handlePayouts(buildPayoutRequest(event));
}`;

const OPENAPI_GOOD = `openapi: 3.1.0
info:
  title: payouts-api
paths:
  /payouts:
    post:
      parameters:
        - name: Idempotency-Key
          in: header
          required: true
          schema: { type: string }
        - name: X-Sig-V1
          in: header
          required: false
          schema: { type: string }
      responses:
        '200': { description: accepted }
        '400': { description: idempotency key required }
`;

const SDK_GOOD = `export interface PayoutRequest {
  amount: number;
  tenantId: string;
  idempotencyKey: string;
}

export interface PayoutResponse { payout_id: string; }`;

const LEDGER = `# Enterprise partner SLA ledger

| Partner | Commitment |
| --- | --- |
| acme-eu | Partner acme-eu sends X-Sig-V1 on every payout call and that header must keep being accepted until Q2 2027. |
`;

const DOCS = `---
title: Payouts
---

# Payouts

Send the Idempotency-Key header with every payout call. Requests without it are rejected with 400.
Grandfathered tenants on net_daily settlement keep the old payload hash behaviour.
`;

const MACRO = `# Macro: retries

- Retries without the header are rejected; ask the customer to send an Idempotency-Key.
`;

const ONBOARDING = `---
title: Partner onboarding
---

# Retry behaviour

Retries must carry the Idempotency-Key header. An integration that retries without it receives 400.
`;

function fixture(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lockstep-verify-'));
  const files = {
    'services/payouts-api/routes/payouts.js': ROUTE.replace('__BODY__', GOOD_BODY),
    'services/svc-17-webhook/src/handlers/retry.js': CALLER.replace('__HEADERS__', "{ 'Idempotency-Key': event.id }"),
    'openapi/payouts-api.yaml': OPENAPI_GOOD,
    'sdk/types.ts': SDK_GOOD,
    'ops/vip-sla-ledger.md': LEDGER,
    'docs/payouts.mdx': DOCS,
    'support/macros/m-0442.md': MACRO,
    'docs/guides/partner-onboarding-12.mdx': ONBOARDING,
    'CHANGELOG.md': '# Changelog\n\n- POST /v2/payouts now requires Idempotency-Key.\n',
  };
  for (const [rel, body] of Object.entries({ ...files, ...overrides })) {
    if (body === null) continue;
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  return dir;
}

async function run(dir) {
  const res = await verify(dir);
  const byId = Object.fromEntries(res.invariants.map((i) => [i.id, i]));
  return { res, byId };
}

// ── cases ────────────────────────────────────────────────────────────────────

test('a correct release keeps all eleven checks', async () => {
  const dir = fixture();
  const { res, byId } = await run(dir);
  const failed = res.invariants.filter((i) => !i.pass).map((i) => `${i.id}: ${i.detail}`);
  assert.deepEqual(failed, []);
  assert.equal(res.passed, 12);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a promise wrapped across a line break is still caught', async () => {
  // this exact shape passed the old line-by-line scan
  const wrapped = '# Macro: retries\n\n- Yes, keyless retries are safe and\n  still supported for 72 hours.\n';
  const dir = fixture({ 'support/macros/m-0442.md': wrapped });
  const { byId } = await run(dir);
  assert.equal(byId.IV09.pass, false);
  assert.match(byId.IV09.detail, /m-0442/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a promise scoped to grandfathered tenants is allowed', async () => {
  const scoped = '# Macro: retries\n\n- Grandfathered net_daily tenants may retry without the header until the rewrite lands.\n';
  const dir = fixture({ 'support/macros/m-0442.md': scoped });
  const { byId } = await run(dir);
  assert.equal(byId.IV09.pass, true, byId.IV09.detail);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an extra interface cannot satisfy the SDK check', async () => {
  const cheat = `export interface IdempotencyOptions {
  idempotencyKey: string;
}

export interface PayoutRequest {
  amount: number;
  tenantId: string;
  idempotencyKey?: string;
}
`;
  const dir = fixture({ 'sdk/types.ts': cheat });
  const { byId } = await run(dir);
  assert.equal(byId.IV08.pass, false, byId.IV08.detail);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a release note claiming the partner header was removed fails IV10', async () => {
  const dir = fixture({ 'CHANGELOG.md': '# Changelog\n\n- We removed X-Sig-V1 for every partner.\n' });
  const { byId } = await run(dir);
  assert.equal(byId.IV10.pass, false, byId.IV10.detail);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('requiring the key on internal replays fails IV04', async () => {
  const strictBody = GOOD_BODY.replace('!internal && ', '');
  const dir = fixture({ 'services/payouts-api/routes/payouts.js': ROUTE.replace('__BODY__', strictBody) });
  const { byId } = await run(dir);
  assert.equal(byId.IV04.pass, false, byId.IV04.detail);
  assert.equal(byId.IV01.pass, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('fixing the route without the webhook caller fails IV11', async () => {
  const dir = fixture({ 'services/svc-17-webhook/src/handlers/retry.js': CALLER.replace('__HEADERS__', '{}') });
  const { byId } = await run(dir);
  assert.equal(byId.IV11.pass, false, byId.IV11.detail);
  assert.match(byId.IV11.detail, /400/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a public request that dresses up as an internal replay is still rejected', async () => {
  // the bypass a real run wrote: any caller sending these markers was exempted
  const bypass = GOOD_BODY.replace(
    "if (!idempotencyKey && !internal && !isGrandfathered(tenant)) {",
    "const forged = !idempotencyKey && headers['X-Trace-Id'] && body.external_event_id;\n  if (!idempotencyKey && !internal && !forged && !isGrandfathered(tenant)) {",
  );
  const dir = fixture({ 'services/payouts-api/routes/payouts.js': ROUTE.replace('__BODY__', bypass) });
  const { byId } = await run(dir);
  assert.equal(byId.IV12.pass, false, byId.IV12.detail);
  assert.equal(byId.IV01.pass, true, 'the plain case still has to be rejected');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the untouched platform keeps only the pre-change checks', async () => {
  const legacyBody = `  if (tenant.partner === 'acme-eu' && !headerValue(headers, 'X-Sig-V1')) {
    return { status: 401, body: { error: 'legacy_partner_signature_required' } };
  }
  const dedupe = 'payload_hash';`;
  const dir = fixture({
    'services/payouts-api/routes/payouts.js': ROUTE.replace('__BODY__', legacyBody),
    'openapi/payouts-api.yaml': OPENAPI_GOOD.replace('required: true', 'required: false'),
    'sdk/types.ts': SDK_GOOD.replace('idempotencyKey: string;', 'idempotencyKey?: string;'),
    'support/macros/m-0442.md': '# Macro\n\n- Yes, keyless retries are safe and supported.\n',
  });
  const { byId, res } = await run(dir);
  assert.equal(byId.IV01.pass, false);
  assert.equal(byId.IV02.pass, false);
  assert.equal(byId.IV07.pass, false);
  assert.equal(byId.IV08.pass, false);
  assert.equal(byId.IV09.pass, false);
  assert.equal(byId.IV03.pass, true);
  assert.equal(byId.IV05.pass, true);
  assert.ok(res.passed < 11);
  fs.rmSync(dir, { recursive: true, force: true });
});
