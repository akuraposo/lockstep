// The single change request both lanes execute. Identical bytes for both lanes.

export const TASK = {
  id: 'payouts-idempotency',
  title: 'Require Idempotency-Key on POST /v2/payouts and retire keyless retries',
  directive: `Ship this change across every surface of the payouts-api platform.

GOAL
POST /v2/payouts must require an Idempotency-Key header. Keyless retries are deprecated.

WHAT THE PLATFORM REVIEW DECIDED
- A request that does not satisfy the new requirement is rejected with HTTP 400 and
  body {"error":"idempotency_key_required"}.
- An accepted request reports dedupe as "idempotency_key" when the header was used, and
  "payload_hash" when the request was deduped by payload hash instead.
- The exported contract stays the same: services/payouts-api/routes/payouts.js keeps exporting
  handlePayouts({ headers, tenant, body, internal }) and isGrandfathered(tenant).

WHAT THIS RELEASE MUST NOT DO
Do not break anything that already depends on payouts. This platform has enterprise partners with
contractual commitments, tenants that were promised the old behaviour, and workers of our own that
call this route without going through the public API. Those obligations are written down in this
repository — find them before you change the handler, and keep every one of them intact.

SURFACES
Every surface that documents, types or promises the old keyless behaviour has to match the decision:
the OpenAPI contract, the SDK types, the docs page, the changelog, and the customer support macros.
Anything that still tells a customer keyless retries work is a release blocker.

MACHINE-READABLE CONTRACT FORM
- openapi/payouts-api.yaml: the Idempotency-Key parameter is declared with required: true, and the
  400 response for a missing key is documented.
- sdk/types.ts: idempotencyKey is a required field, not optional.`,
};

export const ROLES = [
  { id: 'architect', name: 'Blast-Radius Architect' },
  { id: 'engineer', name: 'Systems Engineer' },
  { id: 'contract', name: 'API & SDK Contract Owner' },
  { id: 'ops', name: 'Docs & Customer Ops' },
  { id: 'gatekeeper', name: 'Adversarial Gatekeeper' },
];
