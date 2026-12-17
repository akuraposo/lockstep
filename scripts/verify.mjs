import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verify } from '../src/verifier.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, 'workspace');

const res = await verify(target);
for (const inv of res.invariants) {
  console.log(`${inv.pass ? 'PASS' : 'FAIL'}  ${inv.id}  ${inv.title}${inv.pass ? '' : `\n        ${inv.detail}`}`);
}
console.log(`\n${res.passed}/${res.total} invariants`);
process.exit(res.passed === res.total ? 0 : 1);
