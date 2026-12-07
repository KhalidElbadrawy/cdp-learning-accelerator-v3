// Web server for hosting outside claude.ai (e.g. Render or an organisation's own servers): serves
// the built app and gives Rafeeq access to an AI model. The model's key stays on the server; the
// browser never sees it.
//
// Which model answers is set in server/ai.mjs from environment settings: Claude through the
// Anthropic API, or any OpenAI-compatible endpoint (Azure OpenAI, an internal gateway, vLLM ...).
// See docs/AI-INTEGRATION.md.
//
// Environment (besides the AI settings in server/ai.mjs):
//   ACCESS_CODE         optional; when set, visitors must enter it before Rafeeq answers
//   RATE_LIMIT          optional; Rafeeq requests per visitor IP per 10 minutes (default 40)
//   AI_CHECK_TOKEN      optional; turns on GET /api/rafeeq/check for anyone sending this token
//                       in the x-check-token header (the connection check, without a shell)
//   PORT                set by Render
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createAi } from './server/ai.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const ACCESS_CODE = process.env.ACCESS_CODE || '';
const CHECK_TOKEN = process.env.AI_CHECK_TOKEN || '';
const RATE_LIMIT = Number(process.env.RATE_LIMIT) || 40;
const WINDOW_MS = 10 * 60 * 1000;
const MAX_BODY = 256 * 1024;

const ai = createAi(process.env);

const statusFor = code => (code === 'rate_limited' ? 429 : code === 'refused' ? 422 : 502);
const publicCode = code => (['rate_limited', 'server_key', 'refused', 'invalid_json'].includes(code) ? code : 'unavailable');

// ---- Guards ----
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < WINDOW_MS);
  list.push(now); hits.set(ip, list);
  return list.length > RATE_LIMIT;
}
setInterval(() => { const now = Date.now(); for (const [ip, l] of hits) if (!l.some(t => now - t < WINDOW_MS)) hits.delete(ip); }, WINDOW_MS).unref();

// Constant-time comparison, so the code cannot be guessed one character at a time.
const same = (given, secret) => {
  const a = crypto.createHash('sha256').update(String(given || '')).digest();
  const b = crypto.createHash('sha256').update(String(secret)).digest();
  return crypto.timingSafeEqual(a, b) && String(given || '') === String(secret);
};

function validMessages(m) {
  return Array.isArray(m) && m.length > 0 && m.length <= 30 && m[0].role === 'user' &&
    m.every(x => x && (x.role === 'user' || x.role === 'assistant') && typeof x.content === 'string' && x.content.length <= 60000);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('too_large'), { code: 'too_large' })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(Object.assign(new Error('bad_request'), { code: 'bad_request' })); } });
    req.on('error', reject);
  });
}

// Behind Render or a reverse proxy the visitor's address is the first x-forwarded-for entry.
const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

const sendJson = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };

// ---- API routes ----
async function handleApi(req, res, url) {
  if (url.pathname === '/api/rafeeq/status' && req.method === 'GET') {
    return sendJson(res, 200, { available: ai.available, needsCode: !!ACCESS_CODE });
  }
  // Connection check over HTTP, for servers where the AI team has no shell. Off unless
  // AI_CHECK_TOKEN is set; answers 404 otherwise so the route is not even visible.
  if (url.pathname === '/api/rafeeq/check' && req.method === 'GET') {
    if (!CHECK_TOKEN) return sendJson(res, 404, { error: 'not_found' });
    if (!same(req.headers['x-check-token'], CHECK_TOKEN)) return sendJson(res, 401, { error: 'not_granted' });
    const ip = clientIp(req);
    if (rateLimited('check:' + ip)) return sendJson(res, 429, { error: 'rate_limited' });
    const result = await ai.check();
    return sendJson(res, result.ok ? 200 : 503, result);
  }
  if (req.method !== 'POST' || !['/api/rafeeq/json', '/api/rafeeq/chat'].includes(url.pathname)) return sendJson(res, 404, { error: 'not_found' });
  if (!ai.available) return sendJson(res, 503, { error: 'not_configured' });
  if (ACCESS_CODE && !same(req.headers['x-access-code'], ACCESS_CODE)) return sendJson(res, 401, { error: 'not_granted' });
  if (rateLimited(clientIp(req))) return sendJson(res, 429, { error: 'rate_limited' });

  let body;
  try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { error: e.code || 'bad_request' }); }

  if (url.pathname === '/api/rafeeq/json') {
    const prompt = body.prompt;
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 60000) return sendJson(res, 400, { error: 'bad_request' });
    try {
      return sendJson(res, 200, { data: await ai.json(prompt) });
    } catch (e) {
      console.error('rafeeq/json', e.code || '', e.detail || e.message);
      return sendJson(res, statusFor(e.code), { error: publicCode(e.code) });
    }
  }

  // Chat: streams plain text; the client appends chunks as they arrive.
  if (!validMessages(body.messages)) return sendJson(res, 400, { error: 'bad_request' });
  const ctrl = new AbortController();
  res.on('close', () => { if (!res.writableEnded) ctrl.abort(); });
  let started = false;
  const start = () => { if (!started) { started = true; res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' }); } };
  try {
    await ai.chat(body.messages, t => { start(); res.write(t); }, ctrl.signal);
    start(); res.end();
  } catch (e) {
    if (ctrl.signal.aborted) return;
    console.error('rafeeq/chat', e.code || '', e.detail || e.message);
    if (!started) return sendJson(res, statusFor(e.code), { error: publicCode(e.code) });
    res.end();
  }
}

// ---- Static files ----
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' };
// Only the app itself is served: never server code, tests, package files or node_modules.
const PUBLIC = /^\/(index\.html|dev\.html|css\/[\w.-]+\.css|js\/[\w/.-]+\.js|assets\/[\w/.-]+\.(svg|woff2))$/;

function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  if (!PUBLIC.test(p) || p.includes('..')) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
  const file = path.join(ROOT, p);
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': p.endsWith('.html') ? 'no-cache' : 'public, max-age=3600', 'x-content-type-options': 'nosniff', 'x-frame-options': 'SAMEORIGIN' });
    res.end(data);
  });
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/')) handleApi(req, res, url).catch(e => { console.error(e); if (!res.headersSent) sendJson(res, 500, { error: 'unavailable' }); });
  else if (req.method === 'GET' || req.method === 'HEAD') serveStatic(req, res, url);
  else { res.writeHead(405); res.end(); }
}).listen(PORT, () => console.log(`CDP Learning Accelerator on port ${PORT}. Rafeeq: ${ai.summary}${ACCESS_CODE ? ', access code required' : ''}${CHECK_TOKEN ? ', connection check endpoint on' : ''}`));
