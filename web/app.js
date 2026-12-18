// LOCKSTEP studio client. No framework, no build step.
const $ = (s) => document.querySelector(s);
const countFmt = new Intl.NumberFormat('en-US');
const moneyFmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 4, maximumFractionDigits: 4 });
const money = (n) => moneyFmt.format(n || 0);
const nfmt = (n) => countFmt.format(n || 0);
const TOTAL = 12;

let report = null;
let stream = null;

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function setStatus(text, live = false) {
  const el = $('#status');
  el.textContent = text;
  el.classList.toggle('live', live);
}

function stamp(line, detail, kind) {
  const el = $('#stamp');
  el.classList.remove('stamp-pass', 'stamp-miss');
  if (kind) el.classList.add(kind);
  $('#stamp-line').textContent = line;
  $('#stamp-detail').textContent = detail;
  // one orchestrated moment: the stamp lands when a verdict exists.
  // Added directly, because requestAnimationFrame is suspended in background tabs.
  if (!el.classList.contains('landed')) el.classList.add('landed');
}

function renderTelemetry(r) {
  const l = r.lanes?.lockstep;
  const b = r.lanes?.baseline;
  const usage = r.totals || {};
  // cached / input over every call in the run, including the compaction and gate calls
  const cacheRate = usage.input ? (usage.cached / usage.input) * 100 : 0;
  // The tape size is an estimate; the API's own input count for the largest turn is measured.
  const biggestRequest = Math.max(0, ...(l?.turns || []).map((t) => t.usage?.input || 0));

  // The label says "largest request", so it must be the measured count: the tape
  // estimate would be an estimate under a measured label.
  $('#t-tape').textContent = biggestRequest ? `${(biggestRequest / 1e6).toFixed(2)}M` : '—';
  $('#t-compact-u').textContent = l ? `${l.compactions}` : '—';
  $('#t-compact-r').textContent = b ? `${b.compactions}` : '—';
  $('#t-cache').textContent = cacheRate ? `${cacheRate.toFixed(1)}%` : '—';
  $('#t-cost').textContent = money(usage.cost);
  $('#t-inv').textContent = l ? `${l.passed}/${l.total}` : '—';

  $('#t-compact-u').className = (l?.compactions === 0) ? 'good' : '';
  $('#t-inv').className = l ? (l.error || !l.total ? 'bad' : l.passed === l.total ? 'good' : 'bad') : '';

  $('#score-lockstep').textContent = l ? `${l.passed}` : '—';
  $('#score-baseline').textContent = b ? `${b.passed}` : '—';

  // a legend for the two colours: green is the unbroken lane, red the retrieval lane
  for (const [id, lane] of [['score-baseline', b], ['score-lockstep', l]]) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.title = lane ? `${lane.passed} of ${lane.total} invariants kept` : '';
  }

  if (l) {
    // a crashed lane reports total 0: that is a failure, not a perfect score
    const crashed = l.error || !l.total;
    const missed = l.total - l.passed;
    stamp(
      crashed ? `lane failed: ${(l.error || 'no invariants').slice(0, 60)}` : missed === 0 ? `unbroken ${l.passed}/${l.total}` : `${missed} missed`,
      `retrieval lane ${b ? b.passed : '—'}/${TOTAL}`,
      crashed || missed > 0 ? 'stamp-miss' : 'stamp-pass',
    );
  }
}

function turnItem(t, lane) {
  const patches = (t.patches || []).filter((p) => p.ok).length;
  const ev = [];
  if (patches) ev.push(`<span class="ok">${patches} file${patches > 1 ? 's' : ''} changed</span>`);
  if (lane === 'baseline' && t.retrieved?.length) ev.push(`${t.retrieved.length} chunks read`);
  if (!patches && !t.snap) ev.push('<span class="warn">nothing changed</span>');
  const meta = `${((t.ms || 0) / 1000).toFixed(1)}s, ${nfmt(t.usage?.input)} in, ${nfmt(t.usage?.cached)} cached, ${money(t.usage?.cost)}${ev.length ? ', ' + ev.join(', ') : ''}`;

  const flags = [];
  if (lane === 'baseline' && t.compaction) {
    flags.push(`<div class="turn-flag"><span class="flag-label">compaction</span>memory replaced by a handoff of ${nfmt(t.compaction.handoffTokens)} tokens</div>`);
  }
  if (t.snap) {
    const p = t.snap.violates_rules?.noul ?? t.snap.violates_commitment?.noul ?? 0;
    const blocked = t.snap.gate?.choice !== 'allow';
    flags.push(`<div class="turn-flag ${blocked ? 'is-miss' : ''}"><span class="flag-label">snap gate</span>${escapeHtml(t.snap.gate?.choice || '?')} at p(violation) ${p.toFixed(2)}</div>`);
  }

  const li = document.createElement('li');
  li.className = 'turn';
  li.dataset.turn = t.turn;
  li.innerHTML = `
    <span class="turn-n">${String(t.turn).padStart(2, '0')}</span>
    <div class="turn-body">
      <span class="turn-role">${escapeHtml(t.role)}</span>
      <div class="turn-meta">${meta}</div>
      ${flags.join('')}
    </div>`;
  return li;
}

function renderTurns(lane, turns) {
  const ol = $(`#tl-${lane}`);
  ol.innerHTML = '';
  for (const t of turns || []) ol.appendChild(turnItem(t, lane));
}

// The two lanes are read side by side, so row n of one should sit level with row n
// of the other. Heads first (their specs wrap to different heights), then each pair
// of turns. Once the lanes stack on a narrow screen there is nothing to align.
function alignLanes() {
  const lanes = [...document.querySelectorAll('.lanes .lane')];
  const heads = lanes.map((l) => l.querySelector('.lane-head')).filter(Boolean);
  const a = [...document.querySelectorAll('#tl-baseline .turn')];
  const b = [...document.querySelectorAll('#tl-lockstep .turn')];
  for (const el of [...heads, ...a, ...b]) el.style.minHeight = '';
  if (lanes.length < 2) return;
  const [x, y] = lanes.map((l) => l.getBoundingClientRect());
  if (Math.abs(x.top - y.top) > 1) return; // stacked: each lane has its own row
  const level = (els) => {
    const h = Math.ceil(Math.max(...els.map((el) => el.getBoundingClientRect().height)));
    for (const el of els) el.style.minHeight = `${h}px`;
  };
  level(heads);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const pair = [a[i], b[i]].filter(Boolean);
    if (pair.length === 2) level(pair);
  }
}

function renderMatrix(r) {
  const b = r?.lanes?.baseline;
  const l = r?.lanes?.lockstep;
  const rows = (l?.invariants || b?.invariants || []);
  const tbody = $('#matrix tbody');
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="matrix-empty">Run the audit to fill this table.</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map((inv) => {
    const bv = b?.invariants?.find((x) => x.id === inv.id);
    const lv = l?.invariants?.find((x) => x.id === inv.id);
    const cell = (v, label) => {
      if (!v) return `<td class="verdict" data-label="${label}"></td>`;
      return `<td class="verdict ${v.pass ? 'pass' : 'fail'}" data-label="${label}" title="${escapeHtml(v.detail || '')}">${v.pass ? 'kept' : 'missed'}</td>`;
    };
    // the reason a check failed is the evidence; put it in the row, not in a tooltip
    // (the verdict column already says which lane missed, so the note carries only the why)
    const reasons = [['retrieval', bv], ['unbroken', lv]]
      .filter(([, v]) => v && !v.pass && v.detail)
      .map(([label, v]) => `<div class="row-why" data-lane="${label}"><span class="why-lane">why</span>${escapeHtml(v.detail)}</div>`)
      .join('');
    return `<tr>
      <td>${inv.id}</td>
      <td>${escapeHtml(inv.title)}${reasons}</td>
      <td class="kind">${escapeHtml(inv.kind)}</td>
      ${cell(bv, 'retrieval')}${cell(lv, 'unbroken')}
    </tr>`;
  }).join('');
}

function renderReceipts(r) {
  const lines = [];
  for (const [lane, data] of Object.entries(r.lanes || {})) {
    lines.push(`${lane.toUpperCase()}  ${data.usage?.calls ?? 0} calls, ${nfmt(data.usage?.input)} in, ${nfmt(data.usage?.cached)} cached, ${money(data.usage?.cost)}`);
    for (const t of data.turns || []) {
      lines.push(`  ${String(t.turn).padStart(2, '0')}  ${String(t.role).padEnd(30)} ${t.responseId}`);
      if (t.compaction?.responseId) lines.push(`      compaction ${t.compaction.responseId}`);
    }
    lines.push('');
  }
  $('#receipts').textContent = lines.join('\n') || 'no run loaded';
}

function showLaneError(lane, error) {
  const head = document.querySelector(`#lane-${lane} .lane-head`);
  if (!head) return;
  const old = head.querySelector('.lane-error');
  if (old) old.remove();
  if (!error) return;
  const p = document.createElement('p');
  p.className = 'lane-error';
  p.textContent = `this lane failed: ${error}`;
  head.appendChild(p);
}

function render(r) {
  report = r;
  renderTurns('baseline', r.lanes?.baseline?.turns || []);
  renderTurns('lockstep', r.lanes?.lockstep?.turns || []);
  showLaneError('baseline', r.lanes?.baseline?.error);
  showLaneError('lockstep', r.lanes?.lockstep?.error);
  alignLanes();
  renderTelemetry(r);
  renderMatrix(r);
  renderReceipts(r);
}


function renderBundle(bundle) {
  const NL = String.fromCharCode(10);
  for (const lane of ['lockstep', 'baseline']) {
    const host = $(`#bundle-${lane}`);
    const count = $(`#bundle-count-${lane}`);
    const data = bundle && bundle.lanes ? bundle.lanes[lane] : null;
    if (!data) { host.innerHTML = ''; if (count) count.textContent = ''; continue; }
    if (count) count.textContent = `${data.filesChanged} files, +${data.added} -${data.removed}`;
    host.innerHTML = data.files.map((f, i) => {
      const lines = f.diff.split(NL).map((line) => {
        const sign = line.charAt(0);
        const cls = sign === '+' ? 'add' : sign === '-' ? 'del' : 'ctx';
        return `<span class="${cls}">${escapeHtml(line)}</span>`;
      }).join(NL);
      return `<details class="file"${i === 0 ? ' open' : ''}>
        <summary><span>${escapeHtml(f.path)}</span><span class="counts"><span class="add">+${f.added}</span> <span class="del">-${f.removed}</span></span></summary>
        <pre>${lines}</pre>
      </details>`;
    }).join('');
  }
}

async function loadBundle() {
  try {
    const res = await fetch('/api/bundle');
    if (!res.ok) return;
    const bundle = await res.json();
    renderBundle(bundle);
    // an empty bundle is a fact worth stating, not a blank panel
    for (const lane of ['lockstep', 'baseline']) {
      const host = $(`#bundle-${lane}`);
      const data = bundle?.lanes?.[lane];
      if (host && (!data || !data.files?.length)) {
        host.innerHTML = '<p class="empty">No files changed in this lane.</p>';
      }
    }
  } catch { /* the bundle is optional */ }
}

async function loadVariance() {
  try {
    const res = await fetch('/api/variance');
    if (!res.ok) return;
    const v = await res.json();
    const s = v.summary || {};
    const runs = v.runs || [];
    // "11..12" is programmer shorthand; an en dash reads as a range in prose
    const span = (text) => String(text ?? '').replace('..', '–');
    const fill = (key, lane) => {
      const d = s[lane];
      if (!d) return;
      $(`#v-range-${key}`).textContent = span(d.checks);
      $(`#v-mean-${key}`).textContent = d.meanChecks.toFixed(1);
      $(`#v-comp-${key}`).textContent = span(d.compactions);
      $(`#v-cost-${key}`).textContent = money(d.meanCostUsd);
      $(`#v-time-${key}`).textContent = `${d.meanSeconds}s`;
      // the rows are columns, not one string that happens to line up
      const body = runs.map((r) => {
        const row = r[lane] || {};
        const drift = row.note ? '<span class="run-drift" title="corpus drift: the corpus changed between runs">drift</span>' : '';
        return `<div class="run-row">
          <span class="run-id">${escapeHtml(String(r.run).slice(11, 19))}</span>
          <span class="run-score">${row.passed}/${row.total}</span>
          <span class="run-comp">${row.compactions ? `${row.compactions} comp.` : '–'}</span>
          <span class="run-cost">${money(row.cost)}</span>
          <span class="run-secs">${row.seconds}s</span>
          ${drift}
        </div>`;
      }).join('');
      $(`#v-runs-${key}`).innerHTML = `<div class="run-row run-head"><span>run</span><span>kept</span><span>comp.</span><span>cost</span><span>time</span><span></span></div>${body}`;
    };
    fill('l', 'lockstep');
    fill('b', 'baseline');

    const caveat = $('#v-caveat');
    if (caveat) {
      const drifted = runs.filter((r) => r.lockstep?.note || r.baseline?.note).length;
      const parts = [];
      if (s.lockstep && s.baseline) {
        const ratio = s.lockstep.meanCostUsd / s.baseline.meanCostUsd;
        parts.push(`The unbroken lane costs about ${ratio.toFixed(1)}× the retrieval lane per run (${money(s.lockstep.meanCostUsd)} against ${money(s.baseline.meanCostUsd)}) while taking the same time (${s.lockstep.meanSeconds}s against ${s.baseline.meanSeconds}s): the price is context, not waiting.`);
      }
      if (drifted) parts.push(`${drifted} of ${runs.length} runs are marked "drift": the corpus changed between them, so the spread bounds the result rather than pinning it.`);
      parts.push('Seven runs is a spread, not a guarantee: the retrieval lane once kept 11 of 12.');
      caveat.textContent = parts.join(' ');
    }
  } catch { /* the spread is optional */ }
}

async function loadReplay() {
  setStatus('reading the last verified run');
  try {
    const res = await fetch('/api/report');
    if (!res.ok) { setStatus('no verified run on disk yet'); return; }
    render(await res.json());
    const when = report.generatedAt;
    const readable = when ? new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(when)) : report.runId;
    setStatus(`verified run, ${readable}`);
  } catch {
    setStatus('could not read the run');
  }
}

function startLive() {
  if (stream) stream.close();
  for (const lane of ['baseline', 'lockstep']) $(`#tl-${lane}`).innerHTML = '';
  setStatus('running', true);
  $('#btn-live').disabled = true;
  stamp('running', 'waiting for the first turn', null);

  const pending = { baseline: new Map(), lockstep: new Map() };
  stream = new EventSource('/api/run?lane=both');

  stream.onmessage = (msg) => {
    let e;
    try { e = JSON.parse(msg.data); } catch { return; }

    if (e.type === 'run_start') setStatus(`run ${e.runId}`, true);
    if (e.type === 'error') {
      setStatus(`stopped: ${e.message}`);
      $('#btn-live').disabled = false;
      if (stream) { stream.close(); stream = null; }
      return;
    }
    if (e.type === 'tape' && e.lane === 'lockstep') {
      $('#t-tape').textContent = `${(e.tokens / 1e6).toFixed(2)}M`;
    }
    if (e.type === 'turn_start') {
      const li = document.createElement('li');
      li.className = 'turn';
      li.dataset.turn = e.turn;
      li.innerHTML = `<span class="turn-n">${String(e.turn).padStart(2, '0')}</span>
        <div class="turn-body"><span class="turn-role">${escapeHtml(e.role)}</span>
        <div class="turn-meta">working</div></div>`;
      $(`#tl-${e.lane}`).appendChild(li);
      pending[e.lane].set(String(e.turn), li);
    }
    if (e.type === 'turn') {
      const fresh = turnItem(e, e.lane);
      const old = pending[e.lane].get(String(e.turn));
      if (old) old.replaceWith(fresh); else $(`#tl-${e.lane}`).appendChild(fresh);
      setStatus(`running, ${e.lane} turn ${e.turn}, ${money(e.usage?.cost)}`, true);
    }
    if (e.type === 'report') {
      render(e.report);
      setStatus(`finished, ${report.runId}`);
      $('#btn-live').disabled = false;
      if (stream) { stream.close(); stream = null; }
    }
  };

  stream.onerror = () => {
    setStatus('stream closed');
    $('#btn-live').disabled = false;
    if (stream) { stream.close(); stream = null; }
  };
}

$('#btn-live').addEventListener('click', startLive);
$('#btn-replay').addEventListener('click', loadReplay);

(async () => {
  stamp('not run', 'press run to produce a verdict', null);
  renderMatrix(null);
  const health = await fetch('/api/health').then((r) => r.json()).catch(() => null);
  if (health && !health.hasKey) {
    // fail closed and say why, instead of letting the stream error mid-run
    const btn = $('#btn-live');
    btn.disabled = true;
    btn.textContent = 'Run needs SUBQ_API_KEY';
    btn.title = 'This server has no SUBQ_API_KEY in its environment, so a live run cannot start. The last verified run is still readable.';
    setStatus('no api key on this server — replay is available');
  }
  await loadReplay().catch(() => {});
  await loadVariance();
  await loadBundle();
})();

// the alignment depends on the column width, so redo it when the layout changes
let pairTimer = 0;
addEventListener('resize', () => {
  clearTimeout(pairTimer);
  pairTimer = setTimeout(alignLanes, 120);
});
