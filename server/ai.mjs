// Pluggable AI connector for Rafeeq.
//
// The rest of the server only calls three things: ai.json(prompt), ai.chat(messages, onText, signal)
// and ai.check(). Which model answers is decided here, from environment settings, so an
// organisation can point Rafeeq at its own model without touching any other code.
//
// Two adapters:
//   anthropic  Claude through the Anthropic API (the hosted Render copy).
//   openai     Any server that speaks the OpenAI Chat Completions API: Azure OpenAI, OpenAI,
//              vLLM, Ollama, LM Studio, LiteLLM, an internal AI gateway, and so on.
//
// Settings (environment variables). Full guide: docs/AI-INTEGRATION.md
//   AI_PROVIDER           anthropic | openai. Default: anthropic when ANTHROPIC_API_KEY is set,
//                         otherwise openai when AI_BASE_URL is set, otherwise Rafeeq is off.
//   AI_MODEL              Model or deployment name. (RAFEEQ_MODEL is still read for older setups.)
//   AI_TIMEOUT_MS         Give up on one AI request after this long. Default 120000.
//   AI_MAX_OUTPUT_TOKENS  Upper limit for one answer. Default 16000 (structured), 4000 (chat).
//   anthropic only:
//     ANTHROPIC_API_KEY   The key.
//   openai only:
//     AI_BASE_URL         Base URL that ends before /chat/completions,
//                         e.g. https://ai.example.gov/v1
//     AI_API_KEY          The key or token. Leave empty for a gateway that needs none.
//     AI_AUTH_HEADER      Header that carries the key. Default Authorization (sent as "Bearer <key>").
//                         Azure OpenAI uses api-key (sent as the bare key).
//     AI_QUERY            Extra query string added to every call, e.g. api-version=2024-10-21
//     AI_JSON_MODE        on | off. Ask the model for strict JSON (response_format). Default off.
//     AI_TOKENS_FIELD     max_tokens | max_completion_tokens. Default max_tokens.
import Anthropic from '@anthropic-ai/sdk';

export const SYSTEM = 'You are Rafeeq, the learning design assistant in the CDP Learning Accelerator. Follow the instructions in each request exactly.';
export const JSON_SYSTEM = SYSTEM + ' When a request asks for JSON, reply with that JSON only: no prose and no code fences.';

// Error codes the browser already understands (js/services/rafiq.js). `detail` is for the
// connection check and the server log only; it never reaches the browser.
export function aiError(code, detail) {
  const e = new Error(detail || code);
  e.code = code; e.detail = detail || code;
  return e;
}

export function parseJson(text) {
  const t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(t); } catch (e) { /* fall through */ }
  const start = t.search(/[{[]/), end = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
  if (start >= 0 && end > start) { try { return JSON.parse(t.slice(start, end + 1)); } catch (e) { /* fall through */ } }
  throw aiError('invalid_json', 'The model did not return valid JSON.');
}

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
const on = v => /^(1|true|yes|on)$/i.test(String(v || '').trim());

// Reads the settings. Never returns the key itself, only whether one is set.
export function readConfig(env = process.env) {
  const explicit = String(env.AI_PROVIDER || '').trim().toLowerCase();
  const provider = explicit || (env.ANTHROPIC_API_KEY ? 'anthropic' : env.AI_BASE_URL ? 'openai' : '');
  const maxOut = num(env.AI_MAX_OUTPUT_TOKENS, 0);
  const cfg = {
    provider,
    model: String(env.AI_MODEL || env.RAFEEQ_MODEL || (provider === 'anthropic' ? 'claude-opus-5-5' : '')).trim(),
    timeoutMs: num(env.AI_TIMEOUT_MS, 120000),
    maxJson: maxOut || 16000,
    maxChat: maxOut ? Math.min(maxOut, 4000) : 4000,
    problems: []
  };
  if (provider === 'anthropic') {
    cfg.hasKey = !!env.ANTHROPIC_API_KEY;
    if (!cfg.hasKey) cfg.problems.push('ANTHROPIC_API_KEY is not set.');
  } else if (provider === 'openai') {
    cfg.baseUrl = String(env.AI_BASE_URL || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
    cfg.hasKey = !!env.AI_API_KEY;
    cfg.authHeader = String(env.AI_AUTH_HEADER || 'Authorization').trim();
    cfg.query = String(env.AI_QUERY || '').trim().replace(/^\?/, '');
    cfg.jsonMode = on(env.AI_JSON_MODE);
    cfg.tokensField = env.AI_TOKENS_FIELD === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens';
    if (!cfg.baseUrl) cfg.problems.push('AI_BASE_URL is not set.');
    else if (!/^https?:\/\//i.test(cfg.baseUrl)) cfg.problems.push('AI_BASE_URL must start with https:// (or http:// on an internal network).');
    if (!cfg.model) cfg.problems.push('AI_MODEL is not set.');
    if (!/^[A-Za-z0-9-]+$/.test(cfg.authHeader)) cfg.problems.push('AI_AUTH_HEADER is not a valid header name.');
  } else if (provider) {
    cfg.problems.push(`AI_PROVIDER "${provider}" is not supported. Use anthropic or openai.`);
  }
  cfg.configured = !!provider && cfg.problems.length === 0;
  return cfg;
}

// A short, key-free description for logs and the connection check.
export function describe(cfg) {
  if (!cfg.provider) return 'off (no AI settings)';
  if (!cfg.configured) return `off (${cfg.problems.join(' ')})`;
  if (cfg.provider === 'anthropic') return `on: Anthropic, model ${cfg.model}`;
  let host = cfg.baseUrl; try { host = new URL(cfg.baseUrl).host; } catch (e) { /* keep as is */ }
  return `on: OpenAI-compatible at ${host}, model ${cfg.model}`;
}

// Combines the caller's abort (browser closed the page) with our own timeout.
function withTimeout(signal, ms) {
  const t = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, t]) : t;
}

// ---------------------------------------------------------------- Anthropic adapter
function anthropicAdapter(cfg) {
  const client = new Anthropic({ timeout: cfg.timeoutMs, maxRetries: 1 });

  const stream = (messages, system, maxTokens) => client.beta.messages.stream({
    model: cfg.model,
    max_tokens: maxTokens,
    system,
    messages,
    output_config: { effort: 'medium' },
    // If Claude declines on a safety-classifier false positive, the API retries on a fallback model.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default'
  });
  const textOf = msg => msg.content.filter(b => b.type === 'text').map(b => b.text).join('');
  const mapError = e => {
    if (e && e.detail) return e; // already one of ours
    const s = e && e.status;
    if (s === 401 || s === 403) return aiError('server_key', `The model service rejected the key (HTTP ${s}).`);
    if (s === 429 || s === 529) return aiError('rate_limited', `The model service is busy or rate limited (HTTP ${s}).`);
    if (s === 404) return aiError('unavailable', `Model "${cfg.model}" was not found (HTTP 404).`);
    if (s === 400) return aiError('unavailable', `The model service refused the request (HTTP 400): ${e.message}`);
    if (e instanceof Anthropic.APIConnectionTimeoutError) return aiError('unavailable', 'The model service did not answer in time.');
    if (e instanceof Anthropic.APIConnectionError) return aiError('unavailable', `Could not reach the model service: ${e.message}`);
    return aiError('unavailable', (e && e.message) || 'Unknown error');
  };

  return {
    async json(prompt) {
      try {
        const msg = await stream([{ role: 'user', content: prompt }], JSON_SYSTEM, cfg.maxJson).finalMessage();
        if (msg.stop_reason === 'refusal') throw aiError('refused', 'The model declined the request.');
        return parseJson(textOf(msg));
      } catch (e) { throw mapError(e); }
    },
    async chat(messages, onText, signal) {
      const s = stream(messages, SYSTEM, cfg.maxChat);
      const abort = () => s.abort();
      if (signal) { if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true }); }
      let sent = false;
      s.on('text', t => { sent = true; onText(t); });
      try {
        const msg = await s.finalMessage();
        if (msg.stop_reason === 'refusal' && !sent) throw aiError('refused', 'The model declined the request.');
      } catch (e) {
        if (signal && signal.aborted) throw aiError('aborted', 'Request cancelled.');
        throw mapError(e);
      } finally { if (signal) signal.removeEventListener('abort', abort); }
    }
  };
}

// ---------------------------------------------------------------- OpenAI-compatible adapter
function openaiAdapter(cfg, env) {
  const url = cfg.baseUrl + '/chat/completions' + (cfg.query ? '?' + cfg.query : '');
  const key = env.AI_API_KEY || '';
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (key) headers[cfg.authHeader] = cfg.authHeader.toLowerCase() === 'authorization' ? `Bearer ${key}` : key;

  const body = (messages, system, maxTokens, extra) => JSON.stringify({
    model: cfg.model,
    messages: [{ role: 'system', content: system }, ...messages],
    [cfg.tokensField]: maxTokens,
    ...extra
  });

  async function call(payload, signal) {
    let res;
    try {
      res = await fetch(url, { method: 'POST', headers, body: payload, signal: withTimeout(signal, cfg.timeoutMs), redirect: 'error' });
    } catch (e) {
      if (signal && signal.aborted) throw aiError('aborted', 'Request cancelled.');
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw aiError('unavailable', `The model service did not answer within ${cfg.timeoutMs} ms.`);
      const why = (e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || 'network error';
      throw aiError('unavailable', `Could not reach ${new URL(url).host}: ${why}`);
    }
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 300).replace(/\s+/g, ' ');
      const s = res.status;
      if (s === 401 || s === 403) throw aiError('server_key', `The model service rejected the key (HTTP ${s}). ${text}`);
      if (s === 429) throw aiError('rate_limited', `The model service is rate limiting requests (HTTP 429). ${text}`);
      if (s === 404) throw aiError('unavailable', `Not found (HTTP 404): check AI_BASE_URL, AI_MODEL and AI_QUERY. ${text}`);
      if (s === 400 && /content.?filter|content_policy|responsible ?ai/i.test(text)) throw aiError('refused', `The model's content filter blocked the request. ${text}`);
      throw aiError('unavailable', `The model service answered HTTP ${s}. ${text}`);
    }
    return res;
  }

  const refusedBy = reason => reason === 'content_filter';

  return {
    async json(prompt) {
      const res = await call(body([{ role: 'user', content: prompt }], JSON_SYSTEM, cfg.maxJson,
        cfg.jsonMode ? { response_format: { type: 'json_object' } } : {}));
      const data = await res.json().catch(() => { throw aiError('unavailable', 'The model service did not return JSON.'); });
      const choice = data && data.choices && data.choices[0];
      if (!choice) throw aiError('unavailable', 'The model service returned no choices.');
      if (refusedBy(choice.finish_reason) || (choice.message && choice.message.refusal)) throw aiError('refused', 'The model declined the request.');
      return parseJson(choice.message && choice.message.content);
    },
    async chat(messages, onText, signal) {
      const res = await call(body(messages, SYSTEM, cfg.maxChat, { stream: true }), signal);
      const type = res.headers.get('content-type') || '';
      // Some gateways ignore stream:true and send one JSON answer: accept that too.
      if (!type.includes('text/event-stream')) {
        const data = await res.json().catch(() => null);
        const choice = data && data.choices && data.choices[0];
        if (!choice) throw aiError('unavailable', 'The model service returned no choices.');
        if (refusedBy(choice.finish_reason)) throw aiError('refused', 'The model declined the request.');
        if (choice.message && choice.message.content) onText(choice.message.content);
        return;
      }
      const reader = res.body.getReader(), dec = new TextDecoder();
      let buf = '', sent = false, refused = false;
      const line = l => {
        if (!l.startsWith('data:')) return;
        const d = l.slice(5).trim();
        if (!d || d === '[DONE]') return;
        let j; try { j = JSON.parse(d); } catch (e) { return; }
        const c = j.choices && j.choices[0];
        if (!c) return;
        if (refusedBy(c.finish_reason)) refused = true;
        const t = c.delta && c.delta.content;
        if (t) { sent = true; onText(t); }
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) { line(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
        }
        if (buf) line(buf.trim());
      } catch (e) {
        if (signal && signal.aborted) throw aiError('aborted', 'Request cancelled.');
        throw aiError('unavailable', `The answer stream broke off: ${e.message}`);
      }
      if (refused && !sent) throw aiError('refused', 'The model declined the request.');
    }
  };
}

// ---------------------------------------------------------------- The connector
export function createAi(env = process.env) {
  const cfg = readConfig(env);
  const adapter = !cfg.configured ? null : cfg.provider === 'anthropic' ? anthropicAdapter(cfg) : openaiAdapter(cfg, env);
  const off = () => { throw aiError('not_configured', describe(cfg)); };

  const ai = {
    config: cfg,
    available: !!adapter,
    summary: describe(cfg),
    json: prompt => (adapter ? adapter.json(prompt) : off()),
    chat: (messages, onText, signal) => (adapter ? adapter.chat(messages, onText, signal) : off()),
    check: () => runCheck(ai)
  };
  return ai;
}

// Connection check: proves the configured model can do everything Rafeeq needs.
// Each step reports pass or fail, how long it took, and what to fix.
export async function runCheck(ai) {
  const cfg = ai.config;
  const steps = [];
  const step = async (name, fn) => {
    const t0 = Date.now();
    try { const note = await fn(); steps.push({ name, ok: true, ms: Date.now() - t0, note: note || '' }); return true; } catch (e) { steps.push({ name, ok: false, ms: Date.now() - t0, note: (e && e.detail) || (e && e.message) || String(e), hint: hintFor(e, cfg) }); return false; }
  };

  const configured = await step('Settings', async () => {
    if (!cfg.provider) throw aiError('not_configured', 'No AI settings found. Set AI_PROVIDER and its settings.');
    if (!cfg.configured) throw aiError('not_configured', cfg.problems.join(' '));
    return describe(cfg).replace(/^on: /, '');
  });
  if (configured) {
    const reached = await step('Plain answer', async () => {
      let text = '';
      await ai.chat([{ role: 'user', content: 'Connection test. Reply with the single word READY.' }], t => { text += t; });
      if (!text.trim()) throw aiError('unavailable', 'The model answered with no text.');
      return `Model replied: "${text.trim().slice(0, 60)}"`;
    });
    if (reached) {
      await step('Structured answer (JSON)', async () => {
        const data = await ai.json('Connection test. Return this JSON object exactly: {"ok": true, "assistant": "Rafeeq", "items": [1, 2, 3]}');
        if (!data || data.ok !== true || !Array.isArray(data.items)) throw aiError('invalid_json', `JSON came back but with the wrong content: ${JSON.stringify(data).slice(0, 120)}`);
        return 'Valid JSON with the expected fields';
      });
      await step('Streaming answer', async () => {
        let chunks = 0, text = '';
        await ai.chat([{ role: 'user', content: 'Connection test. Count from 1 to 20, separated by spaces.' }], t => { chunks++; text += t; });
        if (!text.trim()) throw aiError('unavailable', 'The streamed answer was empty.');
        return chunks > 1 ? `${chunks} chunks received` : 'Answer arrived in one piece (works, but text will not appear word by word)';
      });
    }
  }
  return { ok: steps.length === 4 && steps.every(s => s.ok), provider: cfg.provider || 'none', summary: describe(cfg), steps };
}

function hintFor(e, cfg) {
  const code = e && e.code, d = String((e && e.detail) || '');
  if (code === 'not_configured') return 'See docs/AI-INTEGRATION.md, section "Settings".';
  if (code === 'server_key') return cfg.provider === 'openai' ? 'Check AI_API_KEY, and AI_AUTH_HEADER (Azure OpenAI needs api-key).' : 'Check ANTHROPIC_API_KEY.';
  if (code === 'rate_limited') return 'The model is reachable but busy or over quota. Try again, or raise the quota.';
  if (code === 'invalid_json') return 'The model is reachable but did not return clean JSON. Try AI_JSON_MODE=on, or a stronger model.';
  if (code === 'refused') return 'A content filter or safety setting blocked a harmless test prompt. Review the filter settings for this deployment.';
  if (/404/.test(d)) return 'Check AI_BASE_URL (it should end before /chat/completions), AI_MODEL and, for Azure, AI_QUERY=api-version=...';
  if (/ENOTFOUND|EAI_AGAIN/.test(d)) return 'The host name does not resolve from this server. Check AI_BASE_URL and DNS.';
  if (/ECONNREFUSED|ECONNRESET|did not answer/.test(d)) return 'The host is not accepting connections from this server. Check the firewall, proxy and port.';
  if (/certificate|CERT|self.signed/i.test(d)) return 'TLS certificate not trusted. Start the server with NODE_EXTRA_CA_CERTS pointing to your organisation\'s CA bundle.';
  if (/HTTP 400/.test(d)) return 'The model rejected the request format. If it complains about max_tokens, set AI_TOKENS_FIELD=max_completion_tokens or lower AI_MAX_OUTPUT_TOKENS.';
  return 'See docs/AI-INTEGRATION.md, section "Troubleshooting".';
}
