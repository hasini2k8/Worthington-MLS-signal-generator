#!/usr/bin/env node
// Serves output/video (the explainer page) and saves the encoded video the page POSTs back.
//   node scripts/video-server.js [port=4180]   then open http://localhost:4180
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join, extname, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(project, 'video');                 // the explainer page (source)
const root = join(project, 'output', 'video');      // data.json and rendered videos
const port = Number(process.argv[2] ?? 4180);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.mp4': 'video/mp4', '.webm': 'video/webm' };

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST' && url.pathname.startsWith('/save/')) {
    const name = url.pathname.slice(6).replace(/[^\w.-]/g, '');
    if (!/\.(mp4|webm)$/.test(name)) { res.writeHead(400).end('bad name'); return; }
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 300e6) { res.writeHead(413).end(); return; } chunks.push(c); }
    await writeFile(join(root, name), Buffer.concat(chunks));
    console.log(`saved ${name} (${(size / 1e6).toFixed(1)} MB)`);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ saved: name, bytes: size }));
    return;
  }
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  const candidates = [join(src, rel), join(root, rel)].filter((f) => f.startsWith(src) || f.startsWith(root));
  if (!candidates.length) { res.writeHead(403).end(); return; }
  try {
    let body; let file;
    for (const f of candidates) { try { body = await readFile(f); file = f; break; } catch { /* next */ } }
    if (!body) throw new Error('missing');
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' }).end(body);
  } catch { res.writeHead(404).end('not found'); }
}).listen(port, () => console.log(`video page on http://localhost:${port}`));
