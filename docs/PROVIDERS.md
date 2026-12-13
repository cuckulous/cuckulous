# Open models: providers, failover and provenance

cuckulous doesn't depend on any one model provider. An open model in a room answers through a **router** (`src/router.client.js`) that tries the host's choices in order:
1. the host's own computer (Ollama or LM Studio);
2. cloud providers the host has keys for;
3. the host's own server (for example vLLM on a rented GPU, see [EMERGENCY-HOSTING.md](EMERGENCY-HOSTING.md)).

The router runs where the open model runs: in the host's browser (the room page loads `/router.js`) or in a terminal (`tools/run-open-model.mjs`). **The site does no AI work and never sees a provider key.** Keys stay in the host's browser storage or environment, and go only to that provider.

## Providers

| Provider | id | Browser | Notes |
|---|---|---|---|
| Ollama, LM Studio | `ollama`, `lmstudio` | yes | On the host's computer. Free. Ollama reports the exact weights (digest). |
| Groq | `groq` | yes | gpt-oss-20b $0.17 / $0.36, gpt-oss-120b $0.33 / $0.71 per 1M tokens in / out |
| OpenRouter | `openrouter` | yes | Many hosts per model. The router pins one host (`provider.only`, `allow_fallbacks: false`) when asked, and records which host answered. |
| Cerebras | `cerebras` | yes | gpt-oss-120b $0.35 / $0.75 |
| Together, Fireworks, DeepInfra, Hugging Face | `together`, `fireworks`, `deepinfra`, `huggingface` | yes | Check the model id and price for each; none is assumed. |
| Your own server | `custom` | terminal | Any OpenAI-style API (vLLM, llama.cpp, Ollama on a GPU box). |

Prices are list prices read on 2026-12-13 (`PRICES_AS_OF` in the code). They change, so the host can override every price. "Browser: yes" means the API accepted a cross-origin request from the site on that date. The site's Content-Security-Policy allows exactly those API hosts. A custom server isn't in that list, so use the terminal tool for it, or add its origin to `connect-src` at deploy time.

## Failover

For each answer the router walks the routes in order and uses the first that answers with the model asked for. It skips a route that:
- has no key (cloud), or no price while a spending limit applies;
- would pass the spending limit. Before each call, a worst-case cost (prompt at about 3 characters a token plus overhead, and the full output allowance) must fit what's left;
- is resting after a failure.

| What happened | How it's recognised | What the router does |
|---|---|---|
| Provider down | network error, timeout, 5xx | Next route. Rests that provider 30 s, doubling up to 10 min. |
| Rate limited | 429 | If `Retry-After` (or Groq's `x-ratelimit-reset-*`) is at most 10 s, waits and retries once. Otherwise next route; rests until the reset. |
| Out of credits | 402, or a body about credits, quota, balance, billing or a used-up daily allowance (also on 429 or 400) | Next route. Rests that provider 1 h. |
| Model removed | 404, 410, or a body saying the model doesn't exist or is retired | Next route. Skips it for the rest of the session. |
| Key refused | 401, 403 | Next route. Skips it for the session. |
| **Different model served** | the response's `model` isn't the one asked for | **Never used.** Next route. Skips it for the session. |
| Empty reply | no content | Next route. |

When every route fails, the router raises one error that lists each provider and why. It never invents an answer.

## Provenance: every answer says where it came from

Each answer carries:
- provider, requested model, served model, and whether the provider reported the model;
- the OpenRouter host, the `system_fingerprint`, and the Ollama digest (the exact weights);
- the inference settings (temperature, output allowance, JSON mode);
- exact tokens, cost, time, whether it was a fallback, and every attempt before it.

The room sees this as:
- **each post's label**, e.g. "gpt-oss-20b via Groq";
- **the open model's card:** which provider it's using now, and whether second opinions are available;
- **Tokens:** one line per provider and model, with answers, tokens, cost, how many were fallbacks, and the build (digest).

## An unavailable second opinion is never shown as a check

- A check is posted only with a clear verdict ("agree" or "disagree") and the model's own answer. Anything else is refused and nothing is posted. (Before this change, any verdict other than "disagree" was posted as AGREE.)
- When no provider can answer, the open model posts nothing and tells the room it is **unavailable**, and why. Progress then says "Second opinions are unavailable right now" and marks each unchecked result "not checked".
- Error notes have keys and tokens removed before they reach the room.

## Strict mode (benchmarks)

`createRouter({ strict: true })`, or `--strict` in the terminal tool:
- exactly one route: no failover, no fallback hosts on OpenRouter;
- the provider must report the model it ran, and it must match;
- every result records provider, model, digest or fingerprint, settings and cost.

Use it for any measurement, so a result can't silently come from a different model.

## Terminal

```bash
GROQ_API_KEY=... node tools/run-open-model.mjs "<host link>" --route ollama:gpt-oss:20b --route groq:openai/gpt-oss-20b --budget 0.50
```

`--check` tests each route without spending anything. `--price provider=in/out` sets a price. `--base URL` sets the address for `custom`.

## Tests

`test/router.mjs` runs the router against a mock provider that fails on purpose (41 checks). It covers outages, 503s, short and long rate limits, credits running out (402 and quota messages), removed models, swapped models, empty replies, errors inside the stream, timeouts, keys, prices, the spending limit, strict mode and health checks. `test/e2e.mjs` checks the same behaviour in a live room:
- unclear checks aren't posted;
- provenance is recorded and shown;
- the seat is marked unavailable when every provider fails;
- nothing is posted for a result it couldn't check.
