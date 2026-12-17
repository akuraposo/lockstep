// Real BM25 retriever — the baseline lane's only way to see the workspace.
// Chunks by file, then by ~1800 characters on line boundaries.

const STOP = new Set(('a an and are as at be by for from has have if in into is it its of on or that the their then there these they this to was were will with you your').split(' '));

export function tokenize(text) {
  return (text.toLowerCase().match(/[a-z0-9_]{2,}/g) || []).filter((t) => !STOP.has(t));
}

export function chunkCorpus(files, { maxChars = 1800 } = {}) {
  const chunks = [];
  for (const f of files) {
    const lines = f.text.split('\n');
    let buf = [];
    let size = 0;
    for (const line of lines) {
      buf.push(line);
      size += line.length + 1;
      if (size >= maxChars) {
        chunks.push({ path: f.rel, text: buf.join('\n') });
        buf = [];
        size = 0;
      }
    }
    if (buf.length) chunks.push({ path: f.rel, text: buf.join('\n') });
  }
  return chunks;
}

export function buildIndex(files, opts) {
  const chunks = chunkCorpus(files, opts);
  const df = new Map();
  const tfs = [];
  let totalLen = 0;
  for (const c of chunks) {
    const toks = tokenize(c.text);
    totalLen += toks.length;
    const tf = new Map();
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
    tfs.push({ tf, len: toks.length });
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  }
  return { chunks, tfs, df, avgLen: totalLen / Math.max(1, chunks.length), n: chunks.length };
}

export function search(index, query, { k = 8 } = {}) {
  const q = [...new Set(tokenize(query))];
  const k1 = 1.5;
  const b = 0.75;
  const scored = index.chunks.map((c, i) => {
    const { tf, len } = index.tfs[i];
    let score = 0;
    for (const term of q) {
      const f = tf.get(term);
      if (!f) continue;
      const n = index.df.get(term) || 0;
      const idf = Math.log(1 + (index.n - n + 0.5) / (n + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * len) / index.avgLen)));
    }
    return { score, chunk: c };
  });
  scored.sort((x, y) => y.score - x.score);
  return scored.slice(0, k).filter((s) => s.score > 0).map((s) => ({ path: s.chunk.path, text: s.chunk.text, score: Number(s.score.toFixed(3)) }));
}

export function estimateTokens(text) {
  return Math.round(text.length / 3.85);
}

/** Hard truncation to a token budget, keeping the head and the tail. */
export function truncateTokens(text, maxTokens) {
  const budget = Math.max(400, Math.floor(maxTokens));
  const maxChars = Math.floor(budget * 3.85);
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.7);
  const tail = Math.max(0, maxChars - head - 40);
  return `${text.slice(0, head)}\n\n[... ${text.length - head - tail} chars elided by the 128K harness ...]\n\n${text.slice(-tail || 1)}`;
}
