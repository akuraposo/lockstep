// LOCALHOST entry: binds the app (src/app.mjs) to a port.
// The same app is exported to a serverless function by api/index.mjs.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handler } from './src/app.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4317);

const server = http.createServer(handler);

server.listen(PORT, '127.0.0.1', () => {
  console.log(`LOCKSTEP local → http://localhost:${PORT}`);
  console.log(`  workspace : ${fs.existsSync(path.join(ROOT, 'workspace')) ? 'ready' : 'missing (auto-generated on first run)'}`);
  console.log(`  artifact  : ${fs.existsSync(path.join(ROOT, 'artifacts', 'ablation-report.json')) ? 'verified run on disk' : 'none yet'}`);
  console.log(`  api key   : ${process.env.SUBQ_API_KEY ? 'present' : 'MISSING — export SUBQ_API_KEY first'}`);
});
