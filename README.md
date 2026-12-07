# CDP Learning Accelerator V3

A browser-only app that walks a platform initiative through the CDP Learning Framework:
Define → Design → Assess, ending with an Initiative Design Document for the vendor.

## Structure
- `js/`, `css/`, `assets/`: source modules
- `dev.html`: loads the modules directly (serve over HTTP)
- `index.html`: single self-contained build (`node tools/build.mjs`)
- `tests/`: unit tests (`node --test tests/`) and an end-to-end run (`node tests/e2e.cjs`, needs Playwright)

## Run locally
```
npm install
ANTHROPIC_API_KEY=sk-ant-... npm start      # http://localhost:3000 (or the AI_* settings, see below)
```

## Rafeeq (AI assistant): pluggable AI connector
`server.mjs` serves the app; `server/ai.mjs` connects Rafeeq to an AI model. The key stays on the
server; the browser only talks to `/api/rafeeq/*`. Which model answers is set by environment settings:
- **Claude** (the hosted Render copy): `ANTHROPIC_API_KEY`, optional `AI_MODEL` (default `claude-opus-5-5`).
- **Your organisation's model**: any OpenAI-compatible endpoint (Azure OpenAI, an AI gateway, vLLM,
  Ollama ...): `AI_PROVIDER=openai`, `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`.
- Without either, the app works and Rafeeq is hidden.

Prove the model works with the connection check: `npm run ai:check` on the server, or
`GET /api/rafeeq/check` with the `x-check-token` header when `AI_CHECK_TOKEN` is set.

Other settings: `ACCESS_CODE` (visitors enter it before Rafeeq answers), `RATE_LIMIT` (requests per
visitor IP per 10 minutes, default 40). Every setting is listed in `.env.example`; the integration
guide for AI teams is `docs/AI-INTEGRATION.md`.

Opened inside claude.ai as an artifact (no server), Rafeeq falls back to the claude.ai permission.

## Deploy on Render
In Render: **New → Blueprint**, pick this repo, enter `ANTHROPIC_API_KEY`, and apply.
`render.yaml` builds the page and starts `server.mjs` as a free web service.
Every push to `main` redeploys automatically; the tests run first, and a failing build leaves the live version untouched.

## Hosting notes
Initiatives are saved in each visitor's own browser (localStorage), not shared between people.
