// Serverless entry: Vercel routes every request here (see vercel.json).
// The Node http handler in src/app.mjs is reused unchanged.
import http from 'node:http';
import { handler } from '../src/app.mjs';

export default async function (req, res) {
  return handler(req, res);
}

// Kept for runtimes that expect a listening server object.
export const server = http.createServer(handler);
