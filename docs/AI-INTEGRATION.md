# Rafeeq AI integration guide

For the AI or IT team that will run the CDP Learning Accelerator on organisation servers and connect
Rafeeq, its AI assistant, to the organisation's own model.

**In short:** set four environment variables, run `npm run ai:check`, and when all four steps pass,
Rafeeq is using your model. No code changes are needed.

---

## 1. What Rafeeq does, and what it does not

Rafeeq is an assistant inside the tool. It **only suggests**: every suggestion appears on a card and
changes nothing until a person clicks **Accept**. The tool's built-in rules work without it, so if the
model is down or switched off, the tool still works and the Rafeeq cards are simply hidden.

Rafeeq appears on seven cards across six screens:

| Screen | Card | What the model is asked for |
|---|---|---|
| 1 Business Needs | Sharpen the business needs | Clearer outcome wording and missing processes (JSON) |
| 2 Persona Selection | Which personas does this platform affect? | Persona suggestions from a fixed list (JSON) |
| 3 Proficiency Level | Recommended levels per persona | Essential / Proficient / Advanced per persona (JSON) |
| 9 Classify | Second opinion on unsure rows | Content type and level for activities (JSON) |
| 10 Map Personas | Match roles to personas | Role-to-persona matches (JSON) |
| 11 Learning Paths | Polish the wording | Reworded path text (JSON) |
| 11 Learning Paths | Design the lesson plan | A lesson plan per unit (JSON) |

There is also a chat for questions about the framework. It is switched off in the current release,
but the connector already supports it (streamed text).

Every JSON answer is **checked by the tool before it is shown**: unknown personas, invalid levels,
rows that do not exist and malformed answers are dropped. A weak or wrong model answer cannot change
the initiative; at worst the card shows fewer suggestions.

## 2. How it fits together

```
 Browser (the tool)                 Accelerator server (Node.js)            Your AI model
 ------------------                 ----------------------------            -------------
 Rafeeq card  ── POST /api/rafeeq/json ──►  server.mjs                      
 Rafeeq chat  ── POST /api/rafeeq/chat ──►    access code, rate limit,       
                                              size checks                   
                                            server/ai.mjs  ── HTTPS ──►  /chat/completions
                                              adapter: anthropic | openai    (OpenAI-compatible)
              ◄── checked suggestion ────   ◄── answer ───────────────────
```

- The **browser never sees the model's address or key**. It only talks to the Accelerator server.
- `server/ai.mjs` is the only file that knows about models. It has two adapters:
  - `anthropic`: Claude through the Anthropic API (used by the hosted copy on Render).
  - `openai`: any endpoint that speaks the **OpenAI Chat Completions API**, which covers Azure
    OpenAI, OpenAI, and most self-hosted servers and gateways (vLLM, Ollama, LM Studio, LiteLLM,
    Kong / Apigee / APIM-fronted gateways, and similar).
- The connector uses Node's built-in `fetch`. It adds **no new third-party packages**.

## 3. What your model endpoint must support

| Requirement | Detail |
|---|---|
| API | `POST {AI_BASE_URL}/chat/completions` with `model`, `messages` (system + user/assistant), and `max_tokens` or `max_completion_tokens` |
| Authentication | A key in a header: `Authorization: Bearer <key>` (default) or a custom header such as Azure's `api-key`. No key is also allowed, for a gateway that authenticates by network |
| Context window | 32k tokens or more recommended. The largest prompt is about 60,000 characters (~15k tokens), plus up to 16k tokens of answer |
| Output length | Up to 16,000 tokens for the lesson plan. Lower it with `AI_MAX_OUTPUT_TOKENS` if your model's limit is smaller |
| JSON | The model must reliably return a JSON object when asked. `response_format: json_object` is used only if you turn on `AI_JSON_MODE` |
| Streaming | Optional. Server-sent events (`stream: true`) are used for chat; if your gateway ignores streaming and returns one JSON answer, that works too |
| Language | Prompts and answers are in English (British spelling) |

Tools/function calling, embeddings, images and fine-tuning are **not** needed.

## 4. Settings

Set these as environment variables on the server (or in your secrets store). A template with every
setting is in [`.env.example`](../.env.example).

### Choosing the adapter

| Variable | Values | Default |
|---|---|---|
| `AI_PROVIDER` | `openai` or `anthropic` | `anthropic` if `ANTHROPIC_API_KEY` is set, otherwise `openai` if `AI_BASE_URL` is set, otherwise Rafeeq is off |
| `AI_MODEL` | Model name, or the deployment name on Azure | `claude-opus-5-5` for Anthropic; required for `openai` |

### OpenAI-compatible (`AI_PROVIDER=openai`)

| Variable | Required | Meaning |
|---|---|---|
| `AI_BASE_URL` | yes | Base URL **ending before** `/chat/completions`, e.g. `https://ai-gateway.example.gov/v1`. If you paste the full URL, the suffix is removed |
| `AI_API_KEY` | usually | The key or token. Leave empty if your gateway needs none |
| `AI_AUTH_HEADER` | no | Header that carries the key. `Authorization` (default) sends `Bearer <key>`; any other name (e.g. `api-key`) sends the bare key |
| `AI_QUERY` | no | Query string added to every call, e.g. `api-version=2024-10-21` for Azure |
| `AI_JSON_MODE` | no | `on` to send `response_format: {type: "json_object"}`. Default `off` |
| `AI_TOKENS_FIELD` | no | `max_tokens` (default) or `max_completion_tokens` (needed by some newer OpenAI models) |

### Anthropic (`AI_PROVIDER=anthropic`)

| Variable | Required | Meaning |
|---|---|---|
| `ANTHROPIC_API_KEY` | yes | Anthropic API key |

### Common

| Variable | Default | Meaning |
|---|---|---|
| `AI_TIMEOUT_MS` | `120000` | Give up on one model request after this many milliseconds |
| `AI_MAX_OUTPUT_TOKENS` | `16000` | Upper limit for one answer (chat is capped at 4,000) |
| `ACCESS_CODE` | none | If set, users must enter this code before Rafeeq answers |
| `RATE_LIMIT` | `40` | Rafeeq requests per user IP address per 10 minutes |
| `AI_CHECK_TOKEN` | none | Turns on the connection check over HTTP (section 6). Off when not set |
| `NODE_EXTRA_CA_CERTS` | none | Path to your organisation's CA bundle, if the model endpoint uses an internal certificate (a Node.js setting) |

## 5. Recipes

**Azure OpenAI**
```
AI_PROVIDER=openai
AI_BASE_URL=https://<resource>.openai.azure.com/openai/deployments/<deployment-name>
AI_QUERY=api-version=2024-10-21
AI_AUTH_HEADER=api-key
AI_API_KEY=<key>
AI_MODEL=<deployment-name>
AI_JSON_MODE=on
```
For the newer Azure "v1" endpoint, use `AI_BASE_URL=https://<resource>.openai.azure.com/openai/v1`,
drop `AI_QUERY`, and keep `AI_AUTH_HEADER=api-key`.

**An internal AI gateway (LiteLLM, APIM, Kong ...)**
```
AI_PROVIDER=openai
AI_BASE_URL=https://ai-gateway.example.gov/v1
AI_API_KEY=<token issued by the gateway>
AI_MODEL=<model name as the gateway exposes it>
```

**Self-hosted vLLM**
```
AI_PROVIDER=openai
AI_BASE_URL=http://vllm.internal:8000/v1
AI_MODEL=<model you served, e.g. the Hugging Face id>
AI_API_KEY=<value of vLLM's --api-key, if set>
```

**Ollama (for testing on a laptop)**
```
AI_PROVIDER=openai
AI_BASE_URL=http://localhost:11434/v1
AI_MODEL=<model you pulled>
AI_MAX_OUTPUT_TOKENS=8000
```

**OpenAI**
```
AI_PROVIDER=openai
AI_BASE_URL=https://api.openai.com/v1
AI_API_KEY=<key>
AI_MODEL=<model>
AI_TOKENS_FIELD=max_completion_tokens
AI_JSON_MODE=on
```

## 6. The connection check

The check sends four small test requests through exactly the same code the app uses, and reports
each step with its time and, on failure, what to fix.

| Step | Proves |
|---|---|
| 1 Settings | The settings are complete and valid |
| 2 Plain answer | The server can reach the model, the key is accepted, and the model replies |
| 3 Structured answer (JSON) | The model returns valid JSON with the expected fields (what the Rafeeq cards need) |
| 4 Streaming answer | Streamed text works (for the chat) |

**From the server's shell**, with the same environment as the app:
```
npm run ai:check
```
Example output:
```
Rafeeq AI connection check
Settings: on: OpenAI-compatible at ai-gateway.example.gov, model org-model

PASS  Settings
      OpenAI-compatible at ai-gateway.example.gov, model org-model
PASS  Plain answer  (812 ms)
      Model replied: "READY"
PASS  Structured answer (JSON)  (1904 ms)
      Valid JSON with the expected fields
PASS  Streaming answer  (1033 ms)
      14 chunks received

Ready: Rafeeq can use this model.
```
It exits with code `0` when ready and `1` otherwise, so it can run in a deployment pipeline.

**Over HTTP**, when there is no shell (for example on a managed platform): set `AI_CHECK_TOKEN` to a
long random value, then:
```
curl -H "x-check-token: <your token>" https://<accelerator-host>/api/rafeeq/check
```
It returns the same steps as JSON, with HTTP `200` when ready and `503` when not. Without the token
the route answers `401`; when `AI_CHECK_TOKEN` is not set the route does not exist (`404`). Each call
costs four small model requests, and it is rate limited.

The check never prints or returns the key.

## 7. Data and security

- **What is sent to the model:** the initiative's own content for the card being used: platform
  name, business outcomes and processes, chosen personas and levels, uploaded activity names and
  descriptions, and learning path text. **No learner names or personal data** are collected by the
  tool today. Treat the activity file as the main thing to review: it comes from the platform vendor.
- **What is stored:** nothing. The server does not keep prompts or answers, and Rafeeq's results are
  never saved in the initiative until a person accepts a suggestion.
- **What is logged:** only errors, as an error code and a short reason (for example "HTTP 401"). Prompt
  and answer text are not logged. The key is never logged.
- **What reaches the browser:** a short error code only (`server_key`, `rate_limited`, `refused`,
  `invalid_json`, `unavailable`), never the model's address, key or raw error text.
- **Protection on the Rafeeq routes:** optional access code (compared in constant time), per-IP rate
  limit, 256 KB request limit, 60,000-character prompt limit, 30-message chat limit, request timeout,
  and redirects from an OpenAI-compatible endpoint are refused.
- **Files served:** only the app itself (`index.html`, its CSS, JS and assets). Server code,
  settings, `package.json` and tests are never served.

## 8. Troubleshooting

| The check says | Usually means | Fix |
|---|---|---|
| `AI_BASE_URL is not set` / `AI_MODEL is not set` | Missing setting | Set it, restart, run the check again |
| `rejected the key (HTTP 401/403)` | Wrong key, or the key is sent in the wrong header | Check `AI_API_KEY`. Azure needs `AI_AUTH_HEADER=api-key` |
| `Not found (HTTP 404)` | Wrong URL, model or API version | `AI_BASE_URL` must end before `/chat/completions`; check `AI_MODEL` (deployment name on Azure) and `AI_QUERY` |
| `HTTP 400` mentioning `max_tokens` | The model wants the other field, or a smaller limit | `AI_TOKENS_FIELD=max_completion_tokens`, or lower `AI_MAX_OUTPUT_TOKENS` |
| `ENOTFOUND` | The host name does not resolve from this server | Check the URL and DNS |
| `ECONNREFUSED` / `did not answer` | Firewall, proxy or wrong port | Open the route from the Accelerator server to the model |
| `certificate` / `self-signed` | Internal TLS certificate not trusted | Start the server with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` |
| `did not return valid JSON` | The model added prose or is too weak for structured output | Try `AI_JSON_MODE=on`, or a stronger model |
| `content filter blocked` | A safety filter flagged a harmless test | Review the deployment's filter settings |
| `rate limiting (HTTP 429)` | Quota reached | Raise the quota, or try again later |

If outbound traffic must go through an HTTP proxy: recent Node.js versions honour `HTTPS_PROXY` when
started with `NODE_USE_ENV_PROXY=1`. Otherwise, allow a direct route to the model endpoint.

## 9. For developers: adding another kind of model

All model code is in `server/ai.mjs`. An adapter is an object with two functions:

- `json(prompt)`: returns the parsed JSON answer.
- `chat(messages, onText, signal)`: calls `onText(piece)` as text arrives; stops when `signal` aborts.

Errors are thrown with `aiError(code, detail)`, using the codes listed in section 7. Register the
adapter in `createAi`, add its settings to `readConfig`, and add tests next to the ones in
`tests/ai.test.js` (they run against a fake model server, so no real key is needed).

## 10. Planned later

These are on the roadmap and the connector was built so they do not require changing it:

- **Database:** initiatives move from each person's browser to a shared database.
- **Sign-in:** user accounts through the organisation's identity system (Entra ID, ADFS or other).
- **Admin panel:** admin responsibilities, and sign-off rights for the account manager.
- **Architecture document:** confirming the identity system and IT's preferred technology
  (Node.js as now, .NET or Java).
- **Security review:** the code and build checked against OWASP standards.

With sign-in in place, the access code can be replaced by the user's session, and the rate limit can
be applied per user instead of per IP address.
