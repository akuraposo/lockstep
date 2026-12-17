// SubQ API client — Savant (/v1/responses) + Snap (/v1/systemone)
// Verified measurement on this host: 1.43M-token single request OK; cached_input $0.01/1M;
// no x-ratelimit-* headers, so pacing is the client's job.

const BASE = process.env.SUBQ_BASE_URL || 'https://api.subq.ai/v1';

export const PRICE = { input: 0.10, cached: 0.01, output: 0.50 }; // USD per 1M tokens

export class SubQError extends Error {
  constructor(status, payload, label) {
    super(`${label} failed: HTTP ${status} ${payload?.error?.message || payload?.detail?.message || ''}`);
    this.status = status;
    this.payload = payload;
  }
}

export class SubQ {
  constructor({ apiKey = process.env.SUBQ_API_KEY, base = BASE, minIntervalMs = 900, maxRetries = 4, timeoutMs = 600_000, maxBodyChars = 40_000_000, hardDeadlineMs = 900_000 } = {}) {
    if (!apiKey) throw new Error('SUBQ_API_KEY is not set');
    this.apiKey = apiKey;
    this.base = base;
    this.minIntervalMs = minIntervalMs;
    this.maxRetries = maxRetries;
    this.timeoutMs = timeoutMs;
    this.maxBodyChars = maxBodyChars;
    this.hardDeadlineMs = hardDeadlineMs;
    this._lastCall = 0;
    this._chain = Promise.resolve();
    this.usage = { calls: 0, input: 0, cached: 0, output: 0, cost: 0, byLane: {} };
  }

  // serialize + pace every request so we never trip the 5M input TPM / 10 concurrent ceiling
  _pace() {
    const run = this._chain.then(async () => {
      const wait = this.minIntervalMs - (Date.now() - this._lastCall);
      if (wait > 0) await sleep(wait);
      this._lastCall = Date.now();
    });
    this._chain = run.catch(() => {});
    return run;
  }

  async _post(path, body, label) {
    await this._pace();
    let attempt = 0;
    const deadline = Date.now() + this.hardDeadlineMs;
    for (;;) {
      let res;
      let text;
      try {
        // the abort signal covers the body read too, so both calls sit inside the try:
        // a timeout mid-stream is a transport failure and must be retried, not fatal
        res = await fetch(this.base + path, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        text = await res.text();
      } catch (err) {
        if (attempt >= this.maxRetries || Date.now() > deadline) throw new SubQError(0, { error: { message: err.message } }, label);
        attempt += 1;
        await sleep(this._backoff(attempt));
        this._lastCall = Date.now();
        continue;
      }

      if (text.length > this.maxBodyChars) {
        throw new SubQError(413, { error: { message: `response body over ${this.maxBodyChars} chars` } }, label);
      }
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 2000) }; }
      if (res.ok) {
        this._account(json, label);
        return json;
      }
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= this.maxRetries) throw new SubQError(res.status, json, label);
      attempt += 1;
      await sleep(this._backoff(attempt));
      this._lastCall = Date.now();
    }
  }

  _backoff(attempt) {
    return Math.min(30000, 1500 * 2 ** attempt) + Math.floor(Math.random() * 500);
  }

  _account(json, label) {
    const u = json?.usage || {};
    const input = u.input_tokens ?? u.prompt_tokens ?? 0;
    const cached = u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0;
    const output = u.output_tokens ?? u.completion_tokens ?? 0;
    const cost = Math.max(0, ((input - cached) / 1e6) * PRICE.input + (cached / 1e6) * PRICE.cached + (output / 1e6) * PRICE.output);
    this.usage.calls += 1;
    this.usage.input += input;
    this.usage.cached += cached;
    this.usage.output += output;
    this.usage.cost += cost;
    const lane = label || 'other';
    const b = (this.usage.byLane[lane] ||= { calls: 0, input: 0, cached: 0, output: 0, cost: 0 });
    b.calls += 1; b.input += input; b.cached += cached; b.output += output; b.cost += cost;
  }

  /** Savant: one call on the /v1/responses surface. */
  async responses(body, label) {
    return this._post('/responses', { model: body.model || 'subq-savant-1.4', ...body }, label);
  }

  /** Snap: typed decision model. */
  async decide({ state, questions, model = 'subq-snap-1.3' }) {
    return this._post('/systemone', { model, state, questions }, 'snap');
  }
}

export function outputText(response) {
  if (!response) return '';
  if (typeof response.output_text === 'string') return response.output_text;
  const parts = [];
  for (const item of response.output || []) {
    if (item.type !== 'message') continue;
    for (const c of item.content || []) if (c.type === 'output_text' && typeof c.text === 'string') parts.push(c.text);
  }
  return parts.join('');
}

export function usageOf(response) {
  const u = response?.usage || {};
  const input = u.input_tokens ?? 0;
  const cached = u.input_tokens_details?.cached_tokens ?? 0;
  const output = u.output_tokens ?? 0;
  return {
    input, cached, output,
    reasoning: u.output_tokens_details?.reasoning_tokens ?? 0,
    cost: ((input - cached) / 1e6) * PRICE.input + (cached / 1e6) * PRICE.cached + (output / 1e6) * PRICE.output,
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Extract a fenced JSON block from model prose; falls back to the outermost {...}. */
export function extractJSON(text) {
  if (!text) return null;
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [];
  if (fence) candidates.push(fence[1]);
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const c of candidates) {
    try { return JSON.parse(c.trim()); } catch { /* next */ }
  }
  return null;
}
