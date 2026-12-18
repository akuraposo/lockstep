// The HTTP app: static UI + JSON endpoints + the SSE run stream.
// server.mjs binds it to localhost; api/index.mjs exports it for serverless.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SubQ } from './subq.mjs';
import { runLockstep, runBaseline } from './harness.mjs';
import { buildWorkspace } from './corpus.mjs';
import { INVARIANTS } from './verifier.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const ARTIFACT = path.join(ROOT, 'artifacts', 'ablation-report.json');
const TEMPLATE = path.join(ROOT, 'workspace');
const PORT = Number(process.env.PORT || 4317);

// Serverless filesystems are read-only outside /tmp: the run writes there instead.
const WRITABLE = (() => {
  try {
    fs.accessSync(ROOT, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
})();
const RUNS_DIR = WRITABLE ? path.join(ROOT, 'runs') : path.join('/tmp', 'runs');
const RUN_TOKEN = process.env.RUN_TOKEN || '';
// A run writes to /tmp when the deployment is read-only, but reading must fall back to
// the artifact that shipped with the code: otherwise a deployed sheet reports "no run yet".
const REPORT_PATH = WRITABLE ? ARTIFACT : path.join('/tmp', 'ablation-report.json');
const readArtifact = (p) => {
  for (const candidate of p === REPORT_PATH ? [REPORT_PATH, ARTIFACT] : [p]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
};

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

/** One paid run at a time on this server; SSE streams are expensive and mutate shared output. */
let running = false;

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function serveStatic(res, rel) {
  const abs = path.join(WEB, rel === '/' ? 'index.html' : rel);
  const inside = path.relative(WEB, abs);
  if (inside.startsWith('..') || path.isAbsolute(inside)) return false;
  let body = null;
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return false;
    // small files, read them whole: piping a stream lets an open error fire after the
    // headers are already on the wire, which truncates the response to nothing
    body = fs.readFileSync(abs);
  } catch {
    return false;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(abs)] || 'application/octet-stream',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
  return true;
}

export async function handler(req, res) {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname === '/api/health') {
    return sendJSON(res, 200, {
      ok: true, port: PORT,
      hasKey: Boolean(process.env.SUBQ_API_KEY),
      workspace: fs.existsSync(TEMPLATE),
      artifact: Boolean(readArtifact(REPORT_PATH)),
      writable: WRITABLE,
      invariants: INVARIANTS.map((i) => ({ id: i.id, title: i.title, kind: i.kind })),
    });
  }

  if (url.pathname === '/api/report') {
    const reportPath = readArtifact(REPORT_PATH);
    if (!reportPath) return sendJSON(res, 404, { error: 'no verified run yet — hit /api/run' });
    try {
      return sendJSON(res, 200, JSON.parse(fs.readFileSync(reportPath, 'utf8')));
    } catch (err) {
      return sendJSON(res, 500, { error: `artifact unreadable: ${err.message}` });
    }
  }

  if (url.pathname === '/api/bundle') {
    const bundlePath = path.join(ROOT, 'artifacts', 'release-bundle.json');
    if (!fs.existsSync(bundlePath)) return sendJSON(res, 404, { error: 'no bundle on disk — run node scripts/bundle.mjs' });
    try {
      return sendJSON(res, 200, JSON.parse(fs.readFileSync(bundlePath, 'utf8')));
    } catch (err) {
      return sendJSON(res, 500, { error: `bundle unreadable: ${err.message}` });
    }
  }

  if (url.pathname === '/api/variance') {
    const variancePath = path.join(ROOT, 'artifacts', 'variance.json');
    if (!fs.existsSync(variancePath)) return sendJSON(res, 404, { error: 'no variance record on disk — run node scripts/variance.mjs' });
    try {
      return sendJSON(res, 200, JSON.parse(fs.readFileSync(variancePath, 'utf8')));
    } catch (err) {
      return sendJSON(res, 500, { error: `variance unreadable: ${err.message}` });
    }
  }

  if (url.pathname === '/api/run') {
    const lane = (url.searchParams.get('lane') || 'both').toLowerCase();
    if (!['both', 'lockstep', 'baseline'].includes(lane)) {
      return sendJSON(res, 400, { error: `unknown lane "${lane}" — use both, lockstep or baseline` });
    }
    // A run spends the operator's API key: only the page itself may start one, not a
    // prefetcher, a link scanner or another origin. RUN_TOKEN lets a headless client in.
    const origin = req.headers?.origin;
    const host = req.headers?.host;
    const fromThisPage = !origin || (host && origin.replace(/^https?:\/\//, '') === host);
    const tokenOk = RUN_TOKEN && url.searchParams.get('token') === RUN_TOKEN;
    if (!fromThisPage && !tokenOk) {
      return sendJSON(res, 403, { error: 'cross-origin run refused: open the sheet on this host, or pass the run token' });
    }
    if (running) {
      return sendJSON(res, 409, { error: 'a run is already in flight on this server; wait for it to finish' });
    }
    running = true;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let clientGone = false;
    req.on('close', () => { clientGone = true; });
    const send = (obj) => {
      if (clientGone) throw new Error('client disconnected — run cancelled');
      try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { throw new Error('client disconnected — run cancelled'); }
    };

    if (!process.env.SUBQ_API_KEY) {
      send({ type: 'error', message: 'SUBQ_API_KEY is not set for this server process' });
      running = false;
      return res.end();
    }

    try {
      if (!fs.existsSync(TEMPLATE)) {
        // a read-only deployment cannot materialise the corpus: say so instead of crashing mid-run
        if (!WRITABLE) throw new Error(`workspace corpus is missing at ${TEMPLATE} and this deployment is read-only; run \`npm run corpus\` before deploying`);
        send({ type: 'log', message: 'generating workspace corpus…' });
        buildWorkspace(TEMPLATE);
      }
      const runId = new Date().toISOString().replace(/[:.]/g, '-');
      const runDir = path.join(RUNS_DIR, runId);
      const clients = { lockstep: new SubQ({ minIntervalMs: 1500 }), baseline: new SubQ({ minIntervalMs: 400 }) };
      const results = {};
      send({ type: 'run_start', runId, lane });

      const attempt = async (name, fn) => {
        try { return await fn(); }
        catch (err) {
          send({ type: 'lane_failed', lane: name, message: err.message });
          return { lane: name, error: err.message, invariants: [], passed: 0, total: 0, turns: [], compactions: 0, smoke: { ok: false, output: err.message } };
        }
      };
      if (lane === 'lockstep' || lane === 'both') {
        results.lockstep = await attempt('lockstep', () => runLockstep({ client: clients.lockstep, templateDir: TEMPLATE, runDir, onEvent: send }));
      }
      if (lane === 'baseline' || lane === 'both') {
        results.baseline = await attempt('baseline', () => runBaseline({ client: clients.baseline, templateDir: TEMPLATE, runDir, onEvent: send }));
      }

      const report = buildReport(runId, results, clients);
      if (Object.keys(results).length > 0) {
        fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
        fs.mkdirSync(runDir, { recursive: true });
        fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2));
        fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
      }
      send({ type: 'report', report });
      running = false;
      res.end();
    } catch (err) {
      running = false;
      try { send({ type: 'error', message: err.message, stack: (err.stack || '').split('\n').slice(0, 4) }); } catch { /* client gone */ }
      res.end();
    }
    return;
  }

  // Serverless entry receives every path through one function: route on the original path.
  // The rewrite hands over the request path verbatim (`route=api/report`, `route=style.css`,
  // `route=` for `/`), so restore it as given instead of assuming an /api prefix.
  const route = url.searchParams.get('route');
  if (url.pathname === '/api/index' && route !== null) {
    const tail = Array.isArray(route) ? route[0] : route;
    url.pathname = '/' + tail;
    req.url = `${url.pathname}${url.search.replace(/[?&]route=[^&]*/, '')}`;
    return handler(req, res);
  }

  if (serveStatic(res, url.pathname)) return;
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('not found');
}

function buildReport(runId, results, clients) {
  return {
    runId, generatedAt: new Date().toISOString(), task: 'payouts-idempotency',
    model: 'subq-savant-1.4', snapModel: 'subq-snap-1.3',
    lanes: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, {
      passed: v.passed, total: v.total, error: v.error || null, compactions: v.compactions, tapeTokens: v.tapeTokens || null,
      smoke: v.smoke, usage: clients[k]?.usage, invariants: v.invariants,
      turns: v.turns.map((t) => ({ turn: t.turn, role: t.role, responseId: t.responseId, ms: t.ms, usage: t.usage, patches: t.patches, snap: t.snap || null, compaction: t.compaction || null })),
    }])),
    totals: {
      cost: Object.values(clients).reduce((a, c) => a + c.usage.cost, 0),
      input: Object.values(clients).reduce((a, c) => a + c.usage.input, 0),
      cached: Object.values(clients).reduce((a, c) => a + c.usage.cached, 0),
      calls: Object.values(clients).reduce((a, c) => a + c.usage.calls, 0),
    },
  };
}
