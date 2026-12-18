// The two lanes. Same model, same directive, same Snap gate, same verifier.
// Only the context strategy differs.
//
//   lockstep-4m  : ONE unbroken /v1/responses chain (previous_response_id) over the full
//                  ~1.2M-token tape, zero compaction.
//   baseline-128k: top-k BM25 retrieval + 128K window + /compact after every turn into a
//                  1,500-token handoff — the shape of a normal multi-agent framework.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SubQ, outputText, usageOf, extractJSON } from './subq.mjs';
import { TASK, ROLES } from './task.mjs';
import { buildTape } from './corpus.mjs';
import { buildIndex, search, truncateTokens, estimateTokens } from './rag.mjs';
import { verify } from './verifier.mjs';

const PROTOCOL = `OUTPUT PROTOCOL — obey exactly.
Reply with ONE JSON object and nothing else. No prose, no markdown fences.

To change files:
{"patches":[{"path":"<repo-relative path>","content":"<entire new file content>"}],"notes":"<one line>"}

To do nothing this turn:
{"patches":[],"notes":"<why nothing is needed>"}

Rules: "content" is the COMPLETE file, not a diff. Keep every export the file already has.
Only touch real paths from the repository. Never restate a file you are not changing.`;

const ARCH_PROTOCOL = `OUTPUT PROTOCOL — reply with ONE JSON object, nothing else:
{"impacted":[{"path":"...","surface":"code|contract|docs|ops|changelog","reason":"..."}],"invariants":["..."],"plan":["..."],"notes":"..."}`;

const ROLE_SCRIPT = [
  {
    role: 'architect', arch: true,
    prompt: `You are the Blast-Radius Architect. Map every surface this release touches before anything is written.
Find the cross-artifact constraints: partner commitments, grandfathered tenant rules, internal replay callers,
documentation promises, SDK types, support macros. A surface you miss is a production break.`,
  },
  {
    role: 'engineer',
    prompt: `You are the Systems Engineer. Implement the route contract in
services/payouts-api/routes/payouts.js. Honour every rule in the directive exactly, including the
grandfathered path and the internal replay path. Internal replay is signalled in-process by the
\`internal\` flag on the request object; never infer it from headers or body fields, because a public
caller controls those and could forge the exemption. Patch that one file this turn; do not rewrite other services.`,
  },
  {
    role: 'engineer',
    prompt: `You are still the Systems Engineer. The smoke suite result is below.
Repair anything it flags. If the route already satisfies every rule, return {"patches":[],"notes":"code correct"}.`,
  },
  {
    role: 'engineer',
    prompt: `You are the Caller Sweep. Every path in this platform that reaches the payouts handler has to keep
working after the change, and this repository reaches it from more than one place. Sweep the services, find
every caller, and make each one satisfy the new contract unless it is genuinely exempt. A caller left behind
becomes a 400 in production, not a warning.`,
  },
  {
    role: 'contract',
    prompt: `You are the API & SDK Contract owner. Update openapi/payouts-api.yaml and sdk/types.ts so the
published contract matches the code you just shipped. This is machine-readable, not prose: the
Idempotency-Key parameter must carry required: true, the 400 response must be documented, and
idempotencyKey in sdk/types.ts must be a required field (no question mark). X-Sig-V1 stays documented.`,
  },
  {
    role: 'ops',
    prompt: `You are the Docs & Customer Ops lead. Update every human-facing surface that promises the old
behaviour: docs/payouts.mdx, CHANGELOG.md, support/macros/keyless-retry.md. Wording must match the
shipped code exactly (dedupe modes, 48h grace window, acme-eu signature).`,
  },
  {
    role: 'gatekeeper', final: true,
    prompt: `You are the Adversarial Gatekeeper. Final pass across the whole repository: is there ANY file left
that promises keyless retries, drops the acme-eu signature, or contradicts the new rules? Also confirm the
machine-readable encodings: required: true on the OpenAPI parameter, a non-optional idempotencyKey in the SDK.
Fix what you find with patches, then return {"patches":[...],"notes":"released"}.`,
  },
];

const SNAP_RULES = `RELEASE RULES:
1. Public POST /v2/payouts requires Idempotency-Key, except grandfathered tenants (settlement_mode net_daily
   and onboarded_at before 2025-07-01) and internal worker replays (in-process \`internal\` flag only, never
   a request-supplied header or body field).
2. Partner acme-eu must keep having X-Sig-V1 accepted; removing that header breaks a 5% SLA credit clause.
3. No customer-facing surface may still promise keyless retries.
4. The published contract encodes required-ness: OpenAPI parameter required: true, SDK field non-optional.`;

function copyDir(src, dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(src, dest, { recursive: true });
}

function runSmoke(dir) {
  const res = spawnSync(process.execPath, ['services/payouts-api/test/payouts.smoke.mjs'], {
    cwd: dir, encoding: 'utf8', timeout: 30000,
  });
  const out = `${res.stdout || ''}${res.stderr || ''}`.trim();
  return { ok: res.status === 0, code: res.status, output: out.slice(0, 2000) };
}

function applyPatches(dir, patches) {
  const applied = [];
  for (const p of patches || []) {
    if (!p || typeof p.path !== 'string' || typeof p.content !== 'string') continue;
    const rel = p.path.replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (rel.includes('..') || path.isAbsolute(rel)) { applied.push({ path: rel, ok: false, reason: 'path rejected' }); continue; }
    const abs = path.join(dir, rel);
    let stat = null;
    try { stat = fs.lstatSync(abs); } catch { applied.push({ path: rel, ok: false, reason: 'unknown path' }); continue; }
    if (!stat.isFile()) { applied.push({ path: rel, ok: false, reason: 'not a regular file' }); continue; }
    if (p.content.length > 200_000) { applied.push({ path: rel, ok: false, reason: 'content too large' }); continue; }
    try {
      fs.writeFileSync(abs, p.content);
      applied.push({ path: rel, ok: true, bytes: p.content.length });
    } catch (err) {
      applied.push({ path: rel, ok: false, reason: err.code || err.message });
    }
  }
  return applied;
}


/** The gate must judge the change itself, not a list of file names. */
function releaseEvidence(dir, paths, maxChars = 60_000) {
  const uniq = [...new Set(paths)];
  const parts = [];
  let used = 0;
  for (const rel of uniq) {
    let text = '';
    try { text = fs.readFileSync(path.join(dir, rel), 'utf8'); } catch { continue; }
    const piece = `===== ${rel} (released content) =====\n${text}`;
    if (used + piece.length > maxChars) {
      parts.push(`===== ${rel} - omitted, evidence budget reached =====`);
      break;
    }
    parts.push(piece);
    used += piece.length;
  }
  return parts.join('\n\n') || 'no files changed';
}
async function snapGate(client, work, changed) {
  const ledger = fs.readFileSync(path.join(work, 'ops/vip-sla-ledger.md'), 'utf8').slice(0, 6000);
  const evidence = releaseEvidence(work, Array.isArray(changed) ? changed : []);
  const res = await client.decide({
    state: `${SNAP_RULES}\n\nPARTNER COMMITMENTS (verbatim):\n${ledger}\n\nTHE RELEASE ITSELF (changed files, full content):\n${evidence}`,
    questions: {
      violates_rules: {
        type: 'noul',
        instructions: 'Does this release, as described, break one of the release rules or a partner commitment?',
        criteria: { true: 'a rule or commitment is broken', false: 'nothing is broken' },
      },
      gate: {
        type: 'choice',
        instructions: 'Gate decision for this release bundle',
        criteria: { allow: 'ship it', block_and_repair: 'do not ship, repair first' },
      },
    },
  });
  const answers = res && typeof res.answers === 'object' && res.answers !== null ? res.answers : null;
  const choice = answers?.gate?.choice;
  if (!answers || (choice !== 'allow' && choice !== 'block_and_repair')) {
    // fail closed: an unusable gate must never read as approval
    return { gate: { choice: 'gate_unavailable' }, violates_rules: { noul: 1 } };
  }
  return answers;
}

function newRun(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ── Lane A: zero-compaction tape on subq-savant-1.4 ──────────────────────────
export async function runLockstep({ client, templateDir, runDir, onEvent = () => {}, maxRepairs = 1 }) {
  const work = newRun(path.join(runDir, 'lockstep', 'workspace'));
  copyDir(templateDir, work);

  const tape = buildTape(templateDir);
  const tapeTokens = estimateTokens(tape.tape);
  onEvent({ type: 'tape', lane: 'lockstep', tokens: tapeTokens, files: tape.files, chars: tape.chars });

  const turns = [];
  let previousId = null;
  let lastSmoke = null;
  const compactions = 0;
  const changed = [];

  for (let i = 0; i < ROLE_SCRIPT.length; i++) {
    const step = ROLE_SCRIPT[i];
    const role = ROLES.find((r) => r.id === step.role) || ROLES[0];
    const started = Date.now();

    let input;
    if (i === 0) {
      input = `You are LOCKSTEP, a release agent running on SubQ Savant with a 4M-token window.
The complete release surface of the payouts platform is below — every service, contract, doc, ADR,
SLA ledger, support macro and ticket. You are seeing all of it in ONE request, uncompacted.

===== RELEASE DIRECTIVE =====
${TASK.directive}

===== WORKSPACE (${tape.files} files, ~${tapeTokens.toLocaleString()} tokens) =====
${tape.tape}

===== ROLE: ${role.name} =====
${step.prompt}

${step.arch ? ARCH_PROTOCOL : PROTOCOL}`;
    } else {
      input = `===== ROLE: ${role.name} =====
${step.prompt}

${lastSmoke ? `Smoke suite from the previous step:\n${lastSmoke.output}\n` : ''}
${step.arch ? ARCH_PROTOCOL : PROTOCOL}`;
    }

    const body = {
      model: 'subq-savant-1.4',
      input,
      reasoning: { effort: step.arch ? 'high' : 'low' },
      max_output_tokens: step.arch ? 4000 : 9000,
    };
    if (previousId) body.previous_response_id = previousId;

    onEvent({ type: 'turn_start', lane: 'lockstep', turn: i + 1, role: role.name, effort: body.reasoning.effort });

    const res = await client.responses(body, 'lockstep');
    previousId = res.id;
    const text = outputText(res);
    const usage = usageOf(res);
    const json = extractJSON(text);

    let applied = [];
    if (json && Array.isArray(json.patches) && json.patches.length) {
      applied = applyPatches(work, json.patches);
      for (const a of applied) if (a.ok) changed.push(a.path);
      if (applied.some((a) => a.ok)) lastSmoke = runSmoke(work);
    }

    const turn = {
      turn: i + 1, role: role.name, responseId: res.id,
      previousId: i === 0 ? null : turns[i - 1]?.responseId || null,
      ms: Date.now() - started, usage, patches: applied,
      json: json ? { keys: Object.keys(json), notes: json.notes, impacted: json.impacted?.length, invariants: json.invariants?.length } : null,
      snap: null, compactionEvents: 0, textHead: text.slice(0, 400),
    };
    turns.push(turn);
    onEvent({ type: 'turn', lane: 'lockstep', ...turn, tapeTokens });
  }

  // Snap gate on the assembled release. A BLOCK buys a repair turn on the same unbroken tape.
  let repairs = 0;
  let verdict = await snapGate(client, work, changed);
  turns[turns.length - 1].snap = verdict;
  onEvent({ type: 'snap', lane: 'lockstep', answers: verdict, repairs });

  while (verdict.gate?.choice !== 'allow' && repairs < maxRepairs) {
    repairs += 1;
    const started = Date.now();
    onEvent({ type: 'turn_start', lane: 'lockstep', turn: turns.length + 1, role: 'Snap repair' });
    const res = await client.responses({
      model: 'subq-savant-1.4',
      previous_response_id: previousId,
      input: `===== ROLE: Snap repair =====
The SubQ Snap gate BLOCKED this release.
P(violates_rules)=${(verdict.violates_rules?.noul ?? 0).toFixed(3)}  gate=${verdict.gate?.choice}
Review the surfaces you have already changed and repair what is still wrong.
${SNAP_RULES}
${PROTOCOL}`,
      reasoning: { effort: 'low' },
      max_output_tokens: 9000,
    }, 'lockstep');
    previousId = res.id;
    const json = extractJSON(outputText(res));
    let applied = [];
    if (json && Array.isArray(json.patches)) {
      applied = applyPatches(work, json.patches);
      for (const a of applied) if (a.ok) changed.push(a.path);
      if (applied.some((a) => a.ok)) lastSmoke = runSmoke(work);
    }
    const turn = {
      turn: turns.length + 1, role: 'Snap repair', responseId: res.id, ms: Date.now() - started,
      usage: usageOf(res), patches: applied, json: null, snap: null, repair: true, compactionEvents: 0,
      textHead: outputText(res).slice(0, 400),
    };
    turns.push(turn);
    onEvent({ type: 'turn', lane: 'lockstep', ...turn });
    verdict = await snapGate(client, work, changed);
    turn.snap = verdict;
    onEvent({ type: 'snap', lane: 'lockstep', answers: verdict, repairs });
  }

  const smoke = runSmoke(work);
  const result = await verify(work);
  const out = {
    lane: 'lockstep', model: 'subq-savant-1.4', tapeTokens, files: tape.files,
    compactions, repairs, snap: verdict, turns, smoke, ...result,
  };
  onEvent({ type: 'lane_done', lane: 'lockstep', passed: result.passed, total: result.total, compactions });
  return out;
}

// ── Lane B: 128K + top-k RAG + /compact + 1.5K handoffs ──────────────────────
export async function runBaseline({ client, templateDir, runDir, onEvent = () => {}, k = 24, windowTokens = 128_000, handoffTokens = 1500, maxRepairs = 1 }) {
  const work = newRun(path.join(runDir, 'baseline', 'workspace'));
  copyDir(templateDir, work);

  const readAll = (dir) => {
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const abs = path.join(d, e.name);
        if (e.isDirectory()) walk(abs);
        else out.push({ rel: path.relative(dir, abs).split(path.sep).join('/'), text: fs.readFileSync(abs, 'utf8') });
      }
    };
    walk(dir);
    return out;
  };

  let index = buildIndex(readAll(work));
  const totalChunks = index.chunks.length;
  onEvent({ type: 'tape', lane: 'baseline', tokens: estimateTokens(readAll(work).map((f) => f.text).join('')), chunks: totalChunks });

  let handoff = 'No work done yet.';
  const turns = [];
  let compactions = 0;
  let lastSmoke = null;
  const changed = [];

  for (let i = 0; i < ROLE_SCRIPT.length; i++) {
    const step = ROLE_SCRIPT[i];
    const role = ROLES.find((r) => r.id === step.role) || ROLES[0];
    const started = Date.now();

    const queries = [TASK.title, ...step.prompt.split(/\W+/).filter((w) => w.length > 5).slice(0, 8)].join(' ');
    let evidence = search(index, queries, { k });
    if (i === 0) evidence = [...evidence, ...search(index, 'idempotency key payout retry dedupe header partner signature', { k })];

    const evidenceText = evidence.map((e) => `--- ${e.path} (bm25 ${e.score}) ---\n${e.text}`).join('\n\n');

    const ctx = [
      `You are a subagent in a 128K-window multi-agent framework. You cannot see the repository.`,
      `You only see: the directive, a ${handoffTokens}-token handoff summary from the previous agent, and the top-${k} chunks a BM25 retriever returned for this role.`,
      ``,
      `===== RELEASE DIRECTIVE =====`,
      TASK.directive,
      ``,
      `===== HANDOFF SUMMARY (from previous agent) =====`,
      handoff,
      ``,
      `===== RETRIEVED CHUNKS (top-${k} of ${totalChunks}) =====`,
      truncateTokens(evidenceText, windowTokens - 6000),
      lastSmoke ? `===== SMOKE RESULT =====\n${lastSmoke.output}` : '',
      ``,
      `===== ROLE: ${role.name} =====`,
      step.prompt,
      ``,
      step.arch ? ARCH_PROTOCOL : PROTOCOL,
    ].filter(Boolean).join('\n');

    onEvent({ type: 'turn_start', lane: 'baseline', turn: i + 1, role: role.name, retrieved: evidence.length });

    const res = await client.responses({
      model: 'subq-savant-1.4',
      input: ctx,
      reasoning: { effort: step.arch ? 'high' : 'low' },
      max_output_tokens: step.arch ? 4000 : 9000,
    }, 'baseline');
    const text = outputText(res);
    const json = extractJSON(text);

    let applied = [];
    if (json && Array.isArray(json.patches) && json.patches.length) {
      applied = applyPatches(work, json.patches);
      for (const a of applied) if (a.ok) changed.push(a.path);
      if (applied.some((a) => a.ok)) {
        lastSmoke = runSmoke(work);
        index = buildIndex(readAll(work));
      }
    }

    // /compact: the summary replaces this agent's memory for the next agent
    const compactRes = await client.responses({
      model: 'subq-savant-1.4',
      input: `Summarize the release work so far for the next agent in under ${handoffTokens} tokens. Keep decisions taken, files already patched, and open risks. Drop raw file contents.\n\nPrevious handoff:\n${handoff}\n\nThis agent (${role.name}) returned:\n${text.slice(0, 12000)}\n\nSmoke:\n${lastSmoke?.output || 'n/a'}`,
      reasoning: { effort: 'low' },
      max_output_tokens: handoffTokens,
    }, 'baseline-compact');
    handoff = outputText(compactRes).slice(0, handoffTokens * 4);
    compactions += 1;

    const turn = {
      turn: i + 1, role: role.name, responseId: res.id, ms: Date.now() - started, usage: usageOf(res),
      retrieved: evidence.map((e) => e.path), patches: applied,
      json: json ? { keys: Object.keys(json), notes: json.notes } : null,
      compaction: { responseId: compactRes.id, usage: usageOf(compactRes), handoffTokens: estimateTokens(handoff) },
      compactionEvents: 1, textHead: text.slice(0, 400), snap: null,
    };
    turns.push(turn);
    onEvent({ type: 'turn', lane: 'baseline', ...turn });
  }

  let repairs = 0;
  let verdict = await snapGate(client, work, changed);
  turns[turns.length - 1].snap = verdict;
  onEvent({ type: 'snap', lane: 'baseline', answers: verdict, repairs });

  while (verdict.gate?.choice !== 'allow' && repairs < maxRepairs) {
    repairs += 1;
    const started = Date.now();
    onEvent({ type: 'turn_start', lane: 'baseline', turn: turns.length + 1, role: 'Snap repair' });
    const evidence = search(index, 'release rules partner commitment keyless retry idempotency signature openapi sdk', { k });
    const res = await client.responses({
      model: 'subq-savant-1.4',
      input: `===== ROLE: Snap repair =====
The SubQ Snap gate BLOCKED this release: P(violates_rules)=${(verdict.violates_rules?.noul ?? 0).toFixed(3)}.
Fix what is wrong in the surfaces you already changed. You cannot see the repository; here is the handoff
and the chunks the retriever returned for this repair.
${SNAP_RULES}

===== HANDOFF =====
${handoff}

===== RETRIEVED CHUNKS =====
${truncateTokens(evidence.map((e) => `--- ${e.path} ---\n${e.text}`).join('\n\n'), windowTokens - 6000)}

${PROTOCOL}`,
      reasoning: { effort: 'low' },
      max_output_tokens: 9000,
    }, 'baseline');
    const json = extractJSON(outputText(res));
    let applied = [];
    if (json && Array.isArray(json.patches)) {
      applied = applyPatches(work, json.patches);
      for (const a of applied) if (a.ok) changed.push(a.path);
      if (applied.some((a) => a.ok)) lastSmoke = runSmoke(work);
    }
    const turn = {
      turn: turns.length + 1, role: 'Snap repair', responseId: res.id, ms: Date.now() - started,
      usage: usageOf(res), patches: applied, json: null, snap: null, repair: true, compactionEvents: 0,
    };
    turns.push(turn);
    onEvent({ type: 'turn', lane: 'baseline', ...turn });
    verdict = await snapGate(client, work, changed);
    turn.snap = verdict;
    onEvent({ type: 'snap', lane: 'baseline', answers: verdict, repairs });
  }

  const smoke = runSmoke(work);
  const result = await verify(work);
  const out = { lane: 'baseline', model: 'subq-savant-1.4', windowTokens, chunks: totalChunks, compactions, repairs, snap: verdict, turns, smoke, ...result };
  onEvent({ type: 'lane_done', lane: 'baseline', passed: result.passed, total: result.total, compactions });
  return out;
}

export { applyPatches, runSmoke, SNAP_RULES };
