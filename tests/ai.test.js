// Pluggable AI connector: settings, the OpenAI-compatible adapter against a fake model server,
// the connection check, and the app server's Rafeeq routes end to end.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readConfig, createAi, describe, parseJson } from '../server/ai.mjs';

// ---- A fake OpenAI-compatible model server ----
let fake, base, seen = [];
const MODE = { status: 200, refuse: false, noStream: false, badJson: false };

before(async () => {
  fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      seen.push({ url: req.url, headers: req.headers, body });
      if (!req.url.startsWith('/v1/chat/completions')) { res.writeHead(404); return res.end('{"error":"no route"}'); }
      const auth = req.headers.authorization === 'Bearer good-key' || req.headers['api-key'] === 'good-key';
      if (!auth) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"bad key"}}'); }
      if (MODE.status !== 200) { res.writeHead(MODE.status, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"nope"}}'); }
      const user = body.messages.filter(m => m.role === 'user').pop().content;
      const answer = MODE.badJson ? 'not json at all' : /JSON/.test(user) ? '{"ok": true, "assistant": "Rafeeq", "items": [1, 2, 3]}' : /READY/.test(user) ? 'READY' : 'one two three four';
      const finish = MODE.refuse ? 'content_filter' : 'stop';
      if (body.stream && !MODE.noStream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (!MODE.refuse) for (const w of answer.split(' ')) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: w + ' ' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: MODE.refuse ? '' : answer }, finish_reason: finish }] }));
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${fake.address().port}/v1`;
});
after(() => fake.close());
const reset = () => { Object.assign(MODE, { status: 200, refuse: false, noStream: false, badJson: false }); seen = []; };
const env = extra => ({ AI_PROVIDER: 'openai', AI_BASE_URL: base, AI_API_KEY: 'good-key', AI_MODEL: 'org-model', ...extra });

// ---- Settings ----
test('settings: Anthropic stays the default when only ANTHROPIC_API_KEY is set (current Render setup)', () => {
  const c = readConfig({ ANTHROPIC_API_KEY: 'x', RAFEEQ_MODEL: 'claude-opus-5-5' });
  assert.equal(c.provider, 'anthropic'); assert.equal(c.model, 'claude-opus-5-5'); assert.ok(c.configured);
});
test('settings: nothing set means Rafeeq is off, not broken', () => {
  const c = readConfig({});
  assert.equal(c.configured, false); assert.equal(describe(c), 'off (no AI settings)');
  assert.equal(createAi({}).available, false);
});
test('settings: OpenAI-compatible needs a base URL and a model, and names what is missing', () => {
  const c = readConfig({ AI_PROVIDER: 'openai' });
  assert.equal(c.configured, false);
  assert.match(c.problems.join(' '), /AI_BASE_URL/); assert.match(c.problems.join(' '), /AI_MODEL/);
  assert.equal(readConfig({ AI_PROVIDER: 'gemini' }).configured, false);
  assert.equal(readConfig({ AI_PROVIDER: 'openai', AI_BASE_URL: 'ftp://x', AI_MODEL: 'm' }).configured, false);
});
test('settings: a full /chat/completions URL is trimmed back to the base', () => {
  assert.equal(readConfig(env({ AI_BASE_URL: base + '/chat/completions/' })).baseUrl, base);
});
test('settings: the summary never contains the key', () => {
  const ai = createAi(env({ AI_API_KEY: 'super-secret-123' }));
  assert.ok(!ai.summary.includes('super-secret-123'));
  assert.ok(!JSON.stringify(ai.config).includes('super-secret-123'));
});
test('parseJson copes with code fences and surrounding prose', () => {
  assert.deepEqual(parseJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJson('Here you go: {"a":2} thanks'), { a: 2 });
  assert.throws(() => parseJson('nothing'), e => e.code === 'invalid_json');
});

// ---- OpenAI-compatible adapter ----
test('openai: structured answer, with the system prompt and model sent', async () => {
  reset();
  const data = await createAi(env()).json('Return JSON please');
  assert.deepEqual(data.items, [1, 2, 3]);
  const sent = seen[0].body;
  assert.equal(sent.model, 'org-model'); assert.equal(sent.messages[0].role, 'system');
  assert.equal(sent.max_tokens, 16000); assert.equal(sent.response_format, undefined);
});
test('openai: JSON mode, token field and output limit are configurable', async () => {
  reset();
  await createAi(env({ AI_JSON_MODE: 'on', AI_TOKENS_FIELD: 'max_completion_tokens', AI_MAX_OUTPUT_TOKENS: '3000' })).json('JSON');
  const sent = seen[0].body;
  assert.deepEqual(sent.response_format, { type: 'json_object' });
  assert.equal(sent.max_completion_tokens, 3000); assert.equal(sent.max_tokens, undefined);
});
test('openai: streamed chat arrives in pieces', async () => {
  reset();
  const parts = [];
  await createAi(env()).chat([{ role: 'user', content: 'hello' }], t => parts.push(t));
  assert.ok(parts.length > 1); assert.equal(parts.join('').trim(), 'one two three four');
});
test('openai: a gateway that ignores streaming still works', async () => {
  reset(); MODE.noStream = true;
  let text = '';
  await createAi(env()).chat([{ role: 'user', content: 'hello' }], t => { text += t; });
  assert.equal(text, 'one two three four');
});
test('openai: Azure-style api-key header and api-version query', async () => {
  reset();
  await createAi(env({ AI_AUTH_HEADER: 'api-key', AI_QUERY: 'api-version=2024-10-21' })).json('JSON');
  assert.equal(seen[0].headers['api-key'], 'good-key');
  assert.equal(seen[0].headers.authorization, undefined);
  assert.match(seen[0].url, /\?api-version=2024-10-21$/);
});
test('openai: errors map to the codes the browser understands', async () => {
  reset();
  await assert.rejects(createAi(env({ AI_API_KEY: 'wrong' })).json('JSON'), e => e.code === 'server_key');
  MODE.status = 429; await assert.rejects(createAi(env()).json('JSON'), e => e.code === 'rate_limited');
  MODE.status = 500; await assert.rejects(createAi(env()).json('JSON'), e => e.code === 'unavailable');
  reset(); MODE.refuse = true; await assert.rejects(createAi(env()).json('JSON'), e => e.code === 'refused');
  await assert.rejects(createAi(env()).chat([{ role: 'user', content: 'x' }], () => {}), e => e.code === 'refused');
  reset(); MODE.badJson = true; await assert.rejects(createAi(env()).json('JSON'), e => e.code === 'invalid_json');
  reset(); await assert.rejects(createAi(env({ AI_BASE_URL: 'http://127.0.0.1:1/v1' })).json('JSON'), e => e.code === 'unavailable');
  await assert.rejects(createAi(env({ AI_BASE_URL: base.replace('/v1', '/wrong') })).json('JSON'), e => e.code === 'unavailable' && /404/.test(e.detail));
});
test('openai: a slow model times out instead of hanging', async () => {
  const slow = http.createServer(() => { /* never answers */ });
  await new Promise(r => slow.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(createAi(env({ AI_BASE_URL: `http://127.0.0.1:${slow.address().port}/v1`, AI_TIMEOUT_MS: '300' })).json('JSON'),
      e => e.code === 'unavailable' && /300 ms/.test(e.detail));
  } finally { slow.closeAllConnections(); slow.close(); }
});

// ---- Connection check ----
test('check: all four steps pass against a working model', async () => {
  reset();
  const r = await createAi(env()).check();
  assert.equal(r.ok, true);
  assert.deepEqual(r.steps.map(s => s.name), ['Settings', 'Plain answer', 'Structured answer (JSON)', 'Streaming answer']);
});
test('check: a wrong key fails at step 2 with a hint, and stops there', async () => {
  reset();
  const r = await createAi(env({ AI_API_KEY: 'wrong' })).check();
  assert.equal(r.ok, false); assert.equal(r.steps.length, 2);
  assert.match(r.steps[1].hint, /AI_API_KEY/);
});
test('check: missing settings fail at step 1', async () => {
  const r = await createAi({ AI_PROVIDER: 'openai' }).check();
  assert.equal(r.ok, false); assert.equal(r.steps.length, 1); assert.match(r.steps[0].note, /AI_BASE_URL/);
});

// ---- App server end to end ----
async function startApp(extra) {
  const port = 39000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ['server.mjs'], { env: { PATH: process.env.PATH, PORT: String(port), ...env(), ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { log += d; if (log.includes('port')) resolve(); });
    child.stderr.on('data', d => { log += d; });
    child.on('exit', c => reject(new Error('server exited ' + c + ': ' + log)));
  });
  return { url: `http://127.0.0.1:${port}`, log: () => log, stop: () => child.kill() };
}

test('app server: Rafeeq works through an OpenAI-compatible model, and the check endpoint is protected', async () => {
  reset();
  const app = await startApp({ AI_CHECK_TOKEN: 'check-me', AI_API_KEY: 'good-key' });
  try {
    assert.match(app.log(), /OpenAI-compatible at 127\.0\.0\.1/);
    assert.ok(!app.log().includes('good-key'), 'the key never appears in the log');
    const st = await (await fetch(app.url + '/api/rafeeq/status')).json();
    assert.deepEqual(st, { available: true, needsCode: false });

    const j = await fetch(app.url + '/api/rafeeq/json', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'Return JSON' }) });
    assert.equal(j.status, 200); assert.deepEqual((await j.json()).data.items, [1, 2, 3]);

    const c = await fetch(app.url + '/api/rafeeq/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(c.status, 200); assert.equal((await c.text()).trim(), 'one two three four');

    assert.equal((await fetch(app.url + '/api/rafeeq/check')).status, 401);
    assert.equal((await fetch(app.url + '/api/rafeeq/check', { headers: { 'x-check-token': 'nope' } })).status, 401);
    const ok = await fetch(app.url + '/api/rafeeq/check', { headers: { 'x-check-token': 'check-me' } });
    assert.equal(ok.status, 200); assert.equal((await ok.json()).ok, true);

    // Server code and settings are never served as files.
    for (const p of ['/server/ai.mjs', '/server.mjs', '/package.json', '/.env']) assert.equal((await fetch(app.url + p)).status, 404, p);
  } finally { app.stop(); }
});

test('app server: model errors reach the browser as safe codes, without internal detail', async () => {
  reset();
  const app = await startApp({ AI_API_KEY: 'wrong' });
  try {
    const r = await fetch(app.url + '/api/rafeeq/json', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'Return JSON' }) });
    assert.equal(r.status, 502);
    assert.deepEqual(await r.json(), { error: 'server_key' });
    // Without AI_CHECK_TOKEN the check route does not exist.
    assert.equal((await fetch(app.url + '/api/rafeeq/check')).status, 404);
  } finally { app.stop(); }
});
