import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWorkspace, workspaceStats, buildTape } from '../src/corpus.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dest = path.join(ROOT, 'workspace');

const t0 = Date.now();
const info = buildWorkspace(dest, { targetChars: Number(process.env.CORPUS_CHARS || 4_550_000) });
const stats = workspaceStats(dest);
const tape = buildTape(dest);

console.log(JSON.stringify({
  workspace: dest,
  files: info.files,
  services: info.services.length,
  chars: info.chars,
  tapeChars: tape.chars,
  estTokens: stats.estTokens,
  genMs: Date.now() - t0,
}, null, 2));
