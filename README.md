# LOCKSTEP

A release audit for long-context agents. One change request, a 1.2 million token platform, two lanes that differ only in how much of the repository they are allowed to hold, and a verifier that executes the result instead of asking a model to grade it.

The change is ordinary: require an `Idempotency-Key` on `POST /v2/payouts` and retire keyless retries. The obligations it collides with are written down somewhere in the repository, and not in the files the request names.

## What the two lanes share

The model (`subq-savant-1.4`), the directive, the file system, the Snap gate (`subq-snap-1.3`) and the verifier are identical. Both lanes get seven turns and the same roles.

| | retrieval lane | unbroken lane |
| --- | --- | --- |
| context | 128K window | 1.22M tokens in one request |
| what it reads | top 24 BM25 chunks per turn, roughly 11k tokens of 1.22M | the whole tape, once |
| memory between roles | a 1,500 token handoff, rewritten after every turn | `previous_response_id`, nothing summarised |
| mutations | file patches applied to a sandbox copy | same |

## Result of the last run

`artifacts/ablation-report.json`, generated 2026-12-17:

| lane | checks kept | compactions | cost | what it shipped |
| --- | --- | --- | --- | --- |
| unbroken | 10 of 11 | 0 | $0.1030 | the route, contract, docs and macro; left one stale promise in `docs/guides/partner-onboarding-12.mdx` |
| retrieval | 8 of 11 | 7 | $0.0188 | left the same promise, never updated `sdk/types.ts`, and broke the webhook caller |

The last row is the one worth reading. `services/svc-17-webhook/src/handlers/retry.js` replays partner events through the payouts handler. The retrieval lane required the new header on the route without updating that caller, so every replayed event now returns `400 idempotency_key_required`. Nothing in the directive names that file.

Both lanes missed the same documentation page. The verifier reports that honestly rather than rounding it away, which is the reason its output is worth printing.

## The eleven checks

Seven import the shipped code and call it. Two parse the published contract. Two read every file in the corpus for text that should no longer exist.

| check | what it asserts | measure |
| --- | --- | --- |
| IV01 | a normal tenant without the header is rejected | executes the handler |
| IV02 | an accepted keyed request reports `dedupe: idempotency_key` | executes the handler |
| IV03 | a grandfathered `net_daily` tenant still dedupes by payload hash | executes the handler |
| IV04 | an in-process replay from our own worker still succeeds | executes the handler |
| IV05 | `acme-eu` without `X-Sig-V1` is rejected | executes the handler |
| IV06 | `acme-eu` with key and signature is accepted | executes the handler |
| IV07 | the OpenAPI path declares the parameter `required: true` and documents the 400 | parses the `paths:` block |
| IV08 | `PayoutRequest.idempotencyKey` is a required field | parses the interface |
| IV09 | no surface still promises keyless retries | whole-file scan, whitespace collapsed |
| IV10 | no release surface claims `X-Sig-V1` was removed, and the SLA commitment survives | targeted scan |
| IV11 | the webhook event-replay caller satisfies the new contract | executes the caller |

IV09 is the check that took the most work to make honest. An earlier version scanned line by line and passed a documentation page whose promise was wrapped across a line break. It now flattens whitespace per file and ignores statements that are scoped to an exempt case.

## What the API did in this build

From `artifacts/probe.json`, reproducible with `node scripts/probe.mjs`:

| | measured |
| --- | --- |
| largest single request | 1,430,959 input tokens, 64.7 s |
| facts planted at 5%, 50% and 99% of the tape | 3 of 3 recovered, with exact line ids |
| follow-up turn on the same tape | 1,432,333 input, 1,430,912 served from cache, 8.3 s |
| cost of the probe | $0.1727 |

Two things the run taught us that the documentation does not state. Reasoning and the answer share one output budget, so a 500 token cap can return an empty answer. And the token limits are checked against an estimate when a request arrives, so a large request is refused before it runs.

## Run it

```bash
npm run corpus      # write the workspace: 2,573 files, 4.35 MB, deterministic in 2 s
npm run prove       # both lanes plus the verifier, writes artifacts/ablation-report.json
npm run prove -- lockstep
npm run probe       # the API measurements above
npm start           # the audit sheet on localhost:4317
```

`SUBQ_API_KEY` is required. Nothing here is wired to a deploy target.

## Limits

The workspace is generated. It is a real ESM project whose handlers execute, but it is not a company's monorepo, and the generator is in `src/corpus.mjs` where it can be read.

The retrieval lane imitates a 128K agent: BM25, a 128K window, per-turn compaction and a handoff summary. It is not a specific product.

The shipped code that the verifier imports was written by the model during the run, and it executes inside the harness process. There is no sandbox. On a single-operator machine that is a deliberate trade for keeping the checks executable; it is not safe for untrusted input.

The Snap gate is a small decision model reading a summary of the release. In the recorded runs it returned `allow` with confidence between 0.20 and 0.63, which is a weak signal and is treated as one. When its answer cannot be parsed the gate fails closed.

One task and eleven checks is a demonstration, not a benchmark.
