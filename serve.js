#!/usr/bin/env node
/*
 * Optional. Run splitpro-matrix.html on your own computer when you can't host
 * it on your SplitPro domain.
 *
 * SplitPro's API sends no CORS headers, so a page on another origin cannot
 * read it. This serves the page and forwards /api/v1/ to SplitPro, so both
 * share one origin (http://localhost:8787).
 *
 * Usage:
 *   node serve.js https://split.example.com [port]
 *
 * Needs Node 18 or newer. No packages. Listens on 127.0.0.1 only.
 *
 * Read-only: only GET requests to the four read endpoints the page uses are
 * forwarded. SplitPro runs writes (tRPC mutations) only for POST requests,
 * so nothing sent through this proxy can change data. Every other method
 * gets 405 and every other /api/ path gets 403, and neither reaches SplitPro.
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PAGE = path.join(__dirname, 'splitpro-matrix.html');
const READ_ONLY_PATHS = new Set(
  ['user.me', 'group.getAllGroups', 'group.getGroupDetails', 'expense.getGroupExpenses'].map((p) => `/api/v1/${p}`),
);
const FORWARD_HEADERS = ['authorization', 'x-api-key', 'accept'];

let target = process.argv[2];
if (!target) {
  console.log('Usage: node serve.js https://your-splitpro-host [port]');
  process.exit(1);
}
target = target.replace(/\/+$/, '');
if (!/^https?:\/\//.test(target)) target = `https://${target}`;
const port = Number(process.argv[3]) || 8787;

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

/* ---------- Logging ----------
 * One line per request, written when the response is finished:
 *   2026-12-21 14:03:07.412  GET  /api/v1/group.getGroupDetails  {"groupId":11}  ->  200 PROXIED  84 ms  3.1 KB
 * Headers are never logged, because the API key travels in them. The
 * query input (group id, page cursor) holds no secrets and is logged.
 */
const pad = (n, w = 2) => String(n).padStart(w, '0');
function stamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}
function size(n) {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}
function inputOf(search) {
  const raw = new URLSearchParams(search).get('input');
  if (raw) return raw.length > 120 ? `${raw.slice(0, 117)}...` : raw;
  return search ? (search.length > 120 ? `${search.slice(0, 117)}...` : search) : '';
}
const log = (...parts) => console.log([stamp(), ...parts].filter(Boolean).join('  '));

const server = http.createServer(async (req, res) => {
  const started = process.hrtime.bigint();
  const { pathname, search } = new URL(req.url, 'http://localhost');
  // Filled in below, then written once the response is finished.
  const entry = { outcome: '', bytes: 0, detail: '' };
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    log(
      req.method.padEnd(6),
      pathname,
      inputOf(search),
      `->  ${res.statusCode} ${entry.outcome}`,
      `${ms.toFixed(0)} ms`,
      size(entry.bytes),
      entry.detail,
    );
  });
  const reply = (outcome, status, body, type, detail = '') => {
    Object.assign(entry, { outcome, bytes: Buffer.byteLength(body), detail });
    send(res, status, body, type);
  };
  const block = (outcome, status, message) => reply(outcome, status, JSON.stringify({ error: { message } }), 'application/json', message);

  if (req.method !== 'GET') return block('BLOCKED', 405, 'Blocked by read-only proxy: only GET is allowed.');

  if (pathname === '/' || pathname === '/index.html' || pathname === '/splitpro-matrix.html') {
    return fs.readFile(PAGE, (err, data) => (err
      ? reply('ERROR', 500, 'Cannot read page', 'text/plain', err.message)
      : reply('PAGE', 200, data, 'text/html; charset=utf-8')));
  }
  if (!READ_ONLY_PATHS.has(pathname)) {
    return pathname.startsWith('/api/')
      ? block('BLOCKED', 403, `Blocked by read-only proxy: ${pathname} is not a read endpoint this page uses.`)
      : reply('NOT FOUND', 404, 'Not found', 'text/plain');
  }

  const headers = { 'User-Agent': 'splitpro-matrix-proxy' };
  for (const h of FORWARD_HEADERS) if (req.headers[h]) headers[h] = req.headers[h];
  try {
    // GET only, no body; redirects are not followed so a request can't be bounced elsewhere.
    // Forward the normalised path that was checked above, not the raw request line.
    const r = await fetch(target + pathname + search, { method: 'GET', headers, redirect: 'manual' });
    const body = Buffer.from(await r.arrayBuffer());
    let detail = '';
    if (!r.ok) {
      // Show SplitPro's own error message, e.g. an expired key or a missing group.
      try { detail = `SplitPro says: ${JSON.parse(body).error?.message ?? ''}`; } catch { detail = `SplitPro answered ${r.status} ${r.statusText}`; }
      if (r.status >= 300 && r.status < 400) detail = `Redirect to ${r.headers.get('location')} not followed`;
    }
    reply('PROXIED', r.status, body, r.headers.get('content-type') || 'application/json', detail);
  } catch (e) {
    const message = `Proxy could not reach ${target}: ${e.cause?.message || e.message}`;
    block('UPSTREAM ERROR', 502, message);
  }
});

server.listen(port, '127.0.0.1', () => {
  log(`Started. Open http://localhost:${port}  (forwarding read-only API calls to ${target})`);
});
server.on('error', (e) => {
  log(`Could not start on port ${port}: ${e.message}`);
  process.exit(1);
});
