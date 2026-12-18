// LOCKSTEP studio client. No framework, no build step.
const $ = (s) => document.querySelector(s);
const money = (n) => '$' + (n || 0).toFixed(4);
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
  const cacheRate = usage.input ? (usage.cached / usage.input) * 100 : 0;

  $('#t-tape').textContent = l?.tapeTokens ? `${(l.tapeTokens / 1e6).toFixed(2)}M` : '—';
  $('#t-compact').textContent = `${l?.compactions ?? '—'} / ${b?.compactions ?? '—'}`;
  $('#t-cache').textContent = cacheRate ? `${cacheRate.toFixed(1)}%` : '—';
  $('#t-cost').textContent = money(usage.cost);
  $('#t-inv').textContent = l ? `${l.passed}/${l.total}` : '—';

  $('#t-compact').className = (l?.compactions === 0) ? 'good' : '';
  $('#t-inv').className = l && l.passed === l.total ? 'good' : (l ? 'bad' : '');

  $('#score-lockstep').textContent = l ? `${l.passed}` : '—';
  $('#score-baseline').textContent = b ? `${b.passed}` : '—';

  if (l) {
    const missed = l.total - l.passed;
    stamp(
      missed === 0 ? 'all kept' : `${missed} missed`,
      `unbroken lane ${l.passed}/${l.total}, retrieval lane ${b ? b.passed : '—'}/${TOTAL}`,
      missed === 0 ? 'stamp-pass' : 'stamp-miss',
    );
  }
}

function turnItem(t, lane) {
  const patches = (t.patches || []).filter((p) => p.ok).length;
  const ev = [];
  if (patches) ev.push(`<span class="ok">${patches} file${patches > 1 ? 's' : ''} changed</span>`);
  if (lane === 'baseline' && t.retrieved?.length) ev.push(`${t.retrieved.length} chunks read`);
  if (t.snap) {
    const blocked = t.snap.gate?.choice !== 'allow';
    ev.push(`<span class="${blocked ? 'bad' : 'ok'}">snap ${escapeHtml(t.snap.gate?.choice || '?')}</span>`);
  }
  if (!patches && !t.snap) ev.push('<span class="warn">nothing changed</span>');

  const meta = `${((t.ms || 0) / 1000).toFixed(1)}s, ${(t.usage?.input || 0).toLocaleString()} in, ${(t.usage?.cached || 0).toLocaleString()} cached, ${money(t.usage?.cost)}, ${ev.join(', ')}`;

  const flags = [];
  if (lane === 'baseline' && t.compaction) {
    flags.push(`<div class="turn-flag">/compact replaced this agent's memory with a ${t.compaction.handoffTokens || 0} token handoff</div>`);
  }
  if (t.snap) {
    const p = t.snap.violates_rules?.noul ?? t.snap.violates_commitment?.noul ?? 0;
    const blocked = t.snap.gate?.choice !== 'allow';
    flags.push(`<div class="turn-flag ${blocked ? 'is-miss' : ''}">snap gate returned ${escapeHtml(t.snap.gate?.choice || '?')} at p(violation) ${p.toFixed(2)}</div>`);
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

function renderMatrix(r) {
  const b = r?.lanes?.baseline;
  const l = r?.lanes?.lockstep;
  const rows = (l?.invariants || b?.invariants || []);
  const tbody = $('#matrix tbody');
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="5" style="color:var(--ink-faint);font-family:var(--serif)">Run the audit to fill this table.</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map((inv) => {
    const bv = b?.invariants?.find((x) => x.id === inv.id);
    const lv = l?.invariants?.find((x) => x.id === inv.id);
    const cell = (v, label) => (v
      ? `<td class="verdict ${v.pass ? 'pass' : 'fail'}" data-label="${label}" title="${escapeHtml(v.detail || '')}">${v.pass ? 'kept' : 'missed'}</td>`
      : `<td class="verdict" data-label="${label}"></td>`);
    return `<tr>
      <td>${inv.id}</td>
      <td>${escapeHtml(inv.title)}</td>
      <td class="kind">${escapeHtml(inv.kind)}</td>
      ${cell(bv, 'retrieval')}${cell(lv, 'unbroken')}
    </tr>`;
  }).join('');
}

function renderReceipts(r) {
  const lines = [];
  for (const [lane, data] of Object.entries(r.lanes || {})) {
    lines.push(`${lane.toUpperCase()}  ${data.usage?.calls ?? 0} calls, ${(data.usage?.input || 0).toLocaleString()} in, ${(data.usage?.cached || 0).toLocaleString()} cached, ${money(data.usage?.cost)}`);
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
    if (res.ok) renderBundle(await res.json());
  } catch { /* the bundle is optional */ }
}

async function loadReplay() {
  setStatus('reading the last verified run');
  try {
    const res = await fetch('/api/report');
    if (!res.ok) { setStatus('no verified run on disk yet'); return; }
    render(await res.json());
    setStatus(`verified run, ${report.runId}`);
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
  if (health && !health.hasKey) setStatus('SUBQ_API_KEY is missing from the server environment');
  await loadReplay().catch(() => {});
  await loadBundle();
})();
