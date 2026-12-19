# LOCKSTEP

A release audit for long-context agents. One change request, a 1.2 million token platform, two lanes that differ only in how much of the repository they are allowed to hold, and a verifier that executes the result instead of asking a model to grade it.

The sheet is live at https://lockstep.hanera.loc.cc and the walkthrough is at https://github.com/akuraposo/lockstep/releases/tag/demo-video.

The change is ordinary: require an `Idempotency-Key` on `POST /v2/payouts` and retire keyless retries. The obligations it collides with are written down somewhere in the repository, and not in the files the request names.

## How this uses Savant

The unbroken lane sends the whole 1.22M-token platform to `subq-savant-1.4` in a single request, and chains the seven role turns with `previous_response_id`, so no history is re-sent or summarised. Nothing is retrieved, chunked or compacted, and obligations buried outside the files named in the change request stay in view.

The retrieval lane is the control: same model, same directive, same verifier, but a 128K window, top-24 BM25 chunks per turn, and a 1,500-token handoff rewritten after every turn. The difference between the two lanes is exactly the long-context budget, and the verifier (not a model) grades both by executing the shipped code.

## What the two lanes share

The model (`subq-savant-1.4`), the directive, the file system, the Snap gate (`subq-snap-1.3`) and the verifier are identical. Both lanes get seven turns and the same roles.

| | retrieval lane | unbroken lane |
| --- | --- | --- |
| context | 128K window | 1.22M tokens in one request |
| what it reads | top 24 BM25 chunks per turn, roughly 11k tokens of 1.22M | the whole tape, once |
| memory between roles | a 1,500 token handoff, rewritten after every turn | `previous_response_id`, nothing summarised |
| mutations | file patches applied to a sandbox copy | same |

## Results over seven runs

`artifacts/variance.json`, seven completed runs, all graded by the same twelve checks:

| lane | checks kept | mean | compactions | cost per run | wall time |
| --- | --- | --- | --- | --- | --- |
| unbroken | 11, 11, 11, 12, 12, 12, 12 | 11.6 | 0 | $0.10 to $0.35 | 405 s |
| retrieval | 10, 11, 9, 11, 9, 7, 9 | 9.4 | 6 to 7 | $0.017 to $0.023 | 409 s |

The unbroken lane never scored lower than the retrieval lane in any run. It pays for the full tape once at $0.10 to $0.35 a run; the retrieval lane costs two cents and spends the difference on six or seven compactions per run. Wall clock time comes out about even, so the cheap lane is not the fast one.

Run-to-run spread is real. The retrieval lane has reached 11 of 12, so the honest claim is a better average, not a guarantee.

## What each lane shipped

From the runs where both sandboxes are comparable with the current corpus:

| run | unbroken churn | retrieval churn |
| --- | --- | --- |
| 11-05 | 7 files, 53 lines | 4 files, 64 lines |
| 12-44 | 9 files, 56 lines | 8 files, 80 lines |
| 13-01 | 9 files, 75 lines | 5 files, 53 lines |
| 13-14 | 9 files, 55 lines | 4 files, 27 lines |
| 13-28 | 9 files, 92 lines | 5 files, 65 lines |

The retrieval lane touches fewer files every time, and rewrites more lines in 2 of these 5 runs (11-05, 12-44): it edits what it can see, and what it can see is less.

## The twelve checks

Eight import the shipped code and call it. Two parse the published contract. Two read every file in the corpus for text that should no longer exist.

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
| IV12 | a public request cannot forge an internal-replay exemption | executes the handler with replay markers |

IV12 exists because a run taught us it had to. One lane, unable to find the webhook caller, wrote an exemption into the route instead:

```js
if (body.external_event_id && headers['X-Trace-Id'] && !headers.Authorization) return true;
```

That keeps the caller working by letting any client opt out of the requirement. The verifier passed it until IV12 was added. Every stored run can then be re-graded from disk with `npm run regrade`, which costs nothing because the lanes are already saved.

IV09 took similar work: an earlier version scanned line by line and passed a documentation page whose promise was wrapped across a line break.

## The verifier has tests

`npm test` runs nine cases against fixture workspaces, three of them written because a reviewer or a run broke the verifier:

```
✔ a correct release keeps all twelve checks
✔ a promise wrapped across a line break is still caught
✔ a promise scoped to grandfathered tenants is allowed
✔ an extra interface cannot satisfy the SDK check
✔ a release note claiming the partner header was removed fails IV10
✔ requiring the key on internal replays fails IV04
✔ fixing the route without the webhook caller fails IV11
✔ a public request that dresses up as an internal replay is still rejected
✔ the untouched platform keeps only the pre-change checks
```

## The gate, tested

A gate that only ever says yes is decoration, so `npm run snap-check` feeds it four releases: a clean one, one that drops the partner signature, one whose macro still promises keyless retries, and an empty one.

| release | decision | p(violation) |
| --- | --- | --- |
| clean | allow | 0.029 |
| partner signature removed | block_and_repair | 0.769 |
| macro still promises keyless | block_and_repair | 1.000 |
| nothing changed | allow | 0.013 |

The last row is the correct answer. An empty release breaks no rule; completeness is the verifier's job, not the gate's. When the gate was handed a list of file names instead of the released files it returned `allow` with low confidence on everything.

## What the API did in this build

From `artifacts/probe.json`, reproducible with `npm run probe`:

| | measured |
| --- | --- |
| largest single request | 1,430,959 input tokens, 64.7 s |
| facts planted at 5%, 50% and 99% of the tape | 3 of 3 recovered, with exact line ids |
| follow-up turn on the same tape | 1,432,333 input, 1,430,912 served from cache, 8.3 s |
| cost of the probe | $0.1727 |

Two things the run taught us that the documentation does not state. Reasoning and the answer share one output budget, so a 500 token cap can return an empty answer. Token limits are checked against an estimate when a request arrives, so a large request is refused before it runs.

## Run it

```bash
npm run corpus      # write the workspace: 2,573 files, 4.35 MB, deterministic in 2 s
npm run prove       # both lanes plus the verifier, writes artifacts/ablation-report.json
npm run bundle      # unified diff per lane from the latest run
npm run variance    # aggregate every completed run
npm run regrade     # re-judge a stored run against the current verifier, free
npm run snap-check  # four releases through the gate
npm test            # the verifier's own nine cases
npm run probe       # the API measurements above
npm start           # the audit sheet on localhost:4317 (PORT overrides)
```

`SUBQ_API_KEY` is required for a live run; the sheet still replays the last stored run without it.

The sheet is served by `server.mjs` locally and by `api/index.mjs` on a serverless host (`vercel.json` maps every route to it). Deployment is not required to read the audit: the artifacts it renders are committed.

## Limits

The workspace is generated. It is a real ESM project whose handlers execute, but it is not a company's monorepo, and the generator is in `src/corpus.mjs` where it can be read.

The retrieval lane imitates a 128K agent: BM25, a 128K window, per-turn compaction and a handoff summary. It is not a specific product.

The shipped code that the verifier imports was written by the model during the run, and it executes inside the harness process. There is no sandbox. On a single-operator machine that is a deliberate trade for keeping the checks executable; it is not safe for untrusted input.

The Snap gate is a small decision model. It blocks a deliberately broken release and allows a clean one, and it is still a model reading a summary written by another model. The verifier, not the gate, decides whether a release is correct.

Seven runs of one task is a demonstration, not a benchmark.
