// Model router: one way to call an open model, wherever it runs. The host's own
// computer first (Ollama, LM Studio), then cloud providers the host has keys
// for, in the order they choose. It fails over when a provider is down, out of
// credits, rate-limited or has dropped the model; it stops at the host's
// spending limit; and every answer says exactly which model and provider
// produced it. It never passes off one model as another.
//
// Runs where the open model runs: in the host's browser (the room page loads it
// as /router.js) or in a terminal (tools/run-open-model.mjs). Keys stay on the
// host's device. The site does no AI work and never sees a key.
//
// Self-contained (plain fetch, no imports), like runner.client.js.

// Providers with an OpenAI-style chat API. `browser`: the API accepts calls
// from a web page (checked 2026-12-13); the rest work from the terminal tool.
export const PROVIDERS = {
  ollama: { name: "Ollama", base: "http://localhost:11434/v1", local: true, browser: true },
  lmstudio: { name: "LM Studio", base: "http://localhost:1234/v1", local: true, browser: true },
  groq: { name: "Groq", base: "https://api.groq.com/openai/v1", browser: true, keyEnv: "GROQ_API_KEY" },
  openrouter: { name: "OpenRouter", base: "https://openrouter.ai/api/v1", browser: true, keyEnv: "OPENROUTER_API_KEY" },
  cerebras: { name: "Cerebras", base: "https://api.cerebras.ai/v1", browser: true, keyEnv: "CEREBRAS_API_KEY" },
  together: { name: "Together", base: "https://api.together.ai/v1", browser: true, keyEnv: "TOGETHER_API_KEY" },
  fireworks: { name: "Fireworks", base: "https://api.fireworks.ai/inference/v1", browser: true, keyEnv: "FIREWORKS_API_KEY" },
  deepinfra: { name: "DeepInfra", base: "https://api.deepinfra.com/v1/openai", browser: true, keyEnv: "DEEPINFRA_API_KEY" },
  huggingface: { name: "Hugging Face", base: "https://router.huggingface.co/v1", browser: true, keyEnv: "HF_TOKEN" },
  // Your own server (for example vLLM on a rented GPU, see docs/EMERGENCY-HOSTING.md).
  custom: { name: "Your server", base: "", browser: false, keyEnv: "CUSTOM_API_KEY" },
};

// The same model on different providers, with list prices in USD per million
// tokens (input / output) as published on 2026-12-13. Prices change: the host can
// override them, and a cloud route with no price is never used under a budget.
export const CATALOG = {
  "gpt-oss-20b": {
    maker: "OpenAI", license: "Apache-2.0",
    routes: {
      ollama: { model: "gpt-oss:20b", price: { in: 0, out: 0 } },
      lmstudio: { model: "openai/gpt-oss-20b", price: { in: 0, out: 0 } },
      groq: { model: "openai/gpt-oss-20b", price: { in: 0.17, out: 0.36 } },
      openrouter: { model: "openai/gpt-oss-20b" },
    },
  },
  "gpt-oss-120b": {
    maker: "OpenAI", license: "Apache-2.0",
    routes: {
      ollama: { model: "gpt-oss:120b", price: { in: 0, out: 0 } },
      groq: { model: "openai/gpt-oss-120b", price: { in: 0.33, out: 0.71 } },
      cerebras: { model: "gpt-oss-120b", price: { in: 0.35, out: 0.75 } },
      openrouter: { model: "openai/gpt-oss-120b" },
    },
  },
};
export const PRICES_AS_OF = "2026-12-13";

// Builds a route list for a catalog model: the host's computer first, then the
// given cloud providers in order.
export function routesFor(modelKey, providers = ["ollama"]) {
  const c = CATALOG[modelKey];
  if (!c) return [];
  return providers.filter((p) => c.routes[p]).map((p) => ({ provider: p, model: c.routes[p].model, ...(c.routes[p].price ? { price: c.routes[p].price } : {}) }));
}

export class RouterError extends Error {
  constructor(kind, message, attempts = []) {
    super(message);
    this.kind = kind;
    this.attempts = attempts;
  }
}

// What went wrong, from the HTTP status and error body. Providers word these
// differently; the body wins when it is specific.
export function classify(status, body = "", networkError = false) {
  const b = String(body || "").toLowerCase();
  if (networkError) return "outage";
  if (/insufficient[_ ](credit|balance|fund|quota)|out of credits?|credit balance|payment[_ ]required|exceeded your (current )?quota|spend(ing)? limit|billing|daily free allocation|neurons? (limit|exhausted)/.test(b) || status === 402) return "no_credits";
  if (status === 429) return "rate_limited";
  if (/(model|endpoint)[^.]{0,40}(not found|does not exist|not available|unknown|deprecated|decommissioned|no longer (available|supported|served))|no such model|no endpoints found|invalid model( id)?\b/.test(b) || status === 404 || status === 410) return "model_unavailable";
  if (status === 401 || status === 403) return "auth";
  if (status >= 500 || status === 408) return "outage";
  if (status >= 400) return "bad_request";
  return "outage";
}

// "Retry-After: 7" or an HTTP date; Groq's "x-ratelimit-reset-requests: 2m59.5s".
export function retryAfterMs(headers) {
  const get = (h) => (headers && typeof headers.get === "function" ? headers.get(h) : headers?.[h]) || null;
  const ra = get("retry-after");
  if (ra) {
    if (/^\d+(\.\d+)?$/.test(ra.trim())) return Math.round(Number(ra) * 1000);
    const t = Date.parse(ra);
    if (!Number.isNaN(t)) return Math.max(0, t - Date.now());
  }
  for (const h of ["x-ratelimit-reset-requests", "x-ratelimit-reset-tokens", "x-ratelimit-reset"]) {
    const v = get(h);
    if (!v) continue;
    const m = /^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+)ms)?$/.exec(v.trim());
    if (m && m[0]) return Math.round(((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000 + (+m[4] || 0));
    if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  }
  return null;
}

// Same model? Ignores case, a "models/" prefix and Ollama's ":latest".
export const sameModel = (a, b) => {
  const n = (s) => String(s || "").toLowerCase().trim().replace(/^models\//, "").replace(/:latest$/, "");
  return n(a) === n(b);
};

const shortModel = (m) => String(m || "").replace(/^(accounts\/[^/]+\/models\/|@cf\/)/, "").replace(/^[a-z0-9-]+\//i, "");

// A short label for posts and the page: "gpt-oss-20b via Groq".
export const labelFor = (provider, model) => `${shortModel(model)} via ${PROVIDERS[provider]?.name || provider}`.slice(0, 60);

// How long a provider is skipped after each kind of failure.
const HOLD = {
  outage: (n) => Math.min(30_000 * 2 ** Math.max(0, n - 1), 10 * 60_000),
  rate_limited: () => 20_000,
  no_credits: () => 60 * 60_000,
  model_unavailable: () => Infinity,
  auth: () => Infinity,
  bad_request: () => 0,
  substituted: () => Infinity,
  empty: () => 0,
  unverified: () => 0,
};

// routes: [{ provider, model, price?: {in, out} USD per 1M tokens, base?, via? (OpenRouter host to pin) }]
// keys: { groq: "...", ... } — held on the host's device only.
// limits.maxUSD: spending limit for this router (default 0: free local routes only).
// strict: benchmarks. One route, no failover, served model must match and be reported.
export function createRouter({ routes, keys = {}, limits = {}, strict = false, fetch: f = globalThis.fetch, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), timeoutMs = 300_000, onEvent = () => {} } = {}) {
  if (!Array.isArray(routes) || !routes.length) throw new Error("Give at least one route.");
  if (strict && routes.length !== 1) throw new Error("Strict mode takes exactly one route: no failover.");
  const maxUSD = Number(limits.maxUSD ?? 0);
  const maxWait = Number(limits.maxRetryWaitMs ?? 10_000);
  const state = routes.map(() => ({ hold: 0, kind: null, failures: 0, lastError: null }));
  const digests = new Map();
  let spent = 0;

  const baseOf = (r) => (r.base || PROVIDERS[r.provider]?.base || "").replace(/\/$/, "");
  const keyOf = (r) => keys[r.provider] || null;
  const headersOf = (r) => ({ "content-type": "application/json", ...(keyOf(r) ? { authorization: `Bearer ${keyOf(r)}` } : {}) });
  const isLocal = (r) => !!PROVIDERS[r.provider]?.local;
  const costOf = (r, inTok, outTok) => (r.price ? (inTok * r.price.in + outTok * r.price.out) / 1e6 : null);

  // Ollama reports each model's content digest: the exact weights that ran.
  async function digestOf(r) {
    if (r.provider !== "ollama") return null;
    const k = `${baseOf(r)}|${r.model}`;
    if (digests.has(k)) return digests.get(k);
    let d = null;
    try {
      const res = await f(`${baseOf(r).replace(/\/v1$/, "")}/api/tags`);
      const j = await res.json();
      const m = (j.models || []).find((x) => sameModel(x.name, r.model) || sameModel(x.model, r.model));
      d = m?.digest || null;
    } catch {
      d = null;
    }
    digests.set(k, d);
    return d;
  }

  // Why a route can't be used right now, or null if it can.
  function blocked(i, estimate) {
    const r = routes[i], s = state[i];
    if (!baseOf(r)) return { kind: "bad_request", note: "no address for this provider" };
    if (!isLocal(r) && !keyOf(r) && r.provider !== "custom") return { kind: "auth", note: "no key" };
    if (s.hold > now()) return { kind: s.kind, note: s.hold === Infinity ? "skipped for this session" : `skipped for ${Math.ceil((s.hold - now()) / 1000)} s` };
    // Your own server is paid by the hour, not per token: no per-token price needed.
    if (!isLocal(r) && r.provider !== "custom") {
      if (!r.price) return { kind: "budget", note: "no price set, so it isn't used under a budget" };
      if (spent + estimate(r) > maxUSD) return { kind: "budget", note: `would pass the $${maxUSD.toFixed(2)} limit ($${spent.toFixed(4)} spent)` };
    }
    return null;
  }

  function hold(i, kind, wait) {
    const s = state[i];
    s.kind = kind;
    s.failures++;
    const ms = wait ?? HOLD[kind]?.(s.failures) ?? 0;
    s.hold = ms === Infinity ? Infinity : now() + ms;
  }

  // One request to one route. Throws {kind, status, message, wait} on failure.
  async function call(r, { system, user, maxTokens, jsonMode, temperature }) {
    const body = { model: r.model, messages: [{ role: "system", content: system }, { role: "user", content: user }], max_tokens: maxTokens, temperature, stream: true, stream_options: { include_usage: true }, ...(jsonMode ? { response_format: { type: "json_object" } } : {}) };
    if (r.provider === "openrouter" && (r.via || strict)) body.provider = { ...(r.via ? { only: [r.via] } : {}), allow_fallbacks: false };
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
    let res;
    try {
      res = await f(`${baseOf(r)}/chat/completions`, { method: "POST", headers: headersOf(r), body: JSON.stringify(body), ...(ctl ? { signal: ctl.signal } : {}) });
    } catch (e) {
      if (timer) clearTimeout(timer);
      throw { kind: "outage", status: 0, message: e?.name === "AbortError" ? "timed out" : `can't reach it (${e?.message || e})` };
    }
    if (!res.ok) {
      if (timer) clearTimeout(timer);
      const text = await res.text().catch(() => "");
      const kind = classify(res.status, text);
      throw { kind, status: res.status, message: `${res.status} ${text.slice(0, 160)}`.trim(), wait: kind === "rate_limited" ? retryAfterMs(res.headers) : null };
    }
    let text = "", usage = {}, served = null, fingerprint = null, host = null, buf = "";
    try {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let k;
        while ((k = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, k).trim();
          buf = buf.slice(k + 1);
          if (!line.startsWith("data:") || line === "data: [DONE]") continue;
          let j;
          try {
            j = JSON.parse(line.slice(5));
          } catch {
            continue;
          }
          if (j.error) throw { kind: classify(j.error.code === 402 ? 402 : 500, JSON.stringify(j.error)), status: 200, message: String(j.error.message || "error in stream").slice(0, 160) };
          text += j.choices?.[0]?.delta?.content || "";
          if (j.model) served = j.model;
          if (j.system_fingerprint) fingerprint = j.system_fingerprint;
          if (j.provider) host = j.provider;
          if (j.usage) usage = j.usage;
        }
      }
    } catch (e) {
      if (e && e.kind) throw e;
      throw { kind: "outage", status: 0, message: e?.name === "AbortError" ? "timed out" : `connection dropped (${e?.message || e})` };
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!text.trim()) throw { kind: "empty", status: 200, message: "empty reply" };
    return { text, usage, served, fingerprint, host };
  }

  async function chat({ system, user, maxTokens = 2500, jsonMode = true, temperature = 0.2 }) {
    const attempts = [];
    // Before each call: a worst-case cost (input at ~3 characters a token plus
    // chat-template overhead, and the full output allowance) must fit the limit.
    const estIn = Math.ceil((String(system).length + String(user).length) / 3) + 50;
    const estimate = (r) => costOf(r, estIn, maxTokens) ?? Infinity;
    for (let i = 0; i < routes.length; i++) {
      const r = routes[i];
      const why = blocked(i, estimate);
      if (why) {
        attempts.push({ provider: r.provider, model: r.model, kind: why.kind, note: why.note, ms: 0, skipped: true });
        continue;
      }
      for (let tries = 0; tries < 2; tries++) {
        const t0 = now();
        try {
          const out = await call(r, { system, user, maxTokens, jsonMode, temperature });
          const ms = now() - t0;
          // The provider must have run the model we asked for.
          if (out.served && !sameModel(out.served, r.model)) {
            const msg = `asked for ${r.model}, got ${out.served}`;
            attempts.push({ provider: r.provider, model: r.model, kind: "substituted", note: msg, ms });
            hold(i, "substituted");
            onEvent({ type: "failure", provider: r.provider, kind: "substituted", note: msg });
            break;
          }
          if (strict && !out.served) {
            attempts.push({ provider: r.provider, model: r.model, kind: "unverified", note: "the provider didn't say which model ran", ms });
            break;
          }
          const inTok = out.usage.prompt_tokens, outTok = out.usage.completion_tokens;
          const exact = inTok != null && outTok != null;
          const cost = costOf(r, inTok ?? estIn, outTok ?? Math.ceil(out.text.length / 4)) ?? 0;
          spent += cost;
          state[i].failures = 0;
          state[i].kind = null;
          attempts.push({ provider: r.provider, model: r.model, kind: "ok", ms });
          const result = {
            text: out.text,
            usage: { in: inTok ?? estIn, out: outTok ?? Math.ceil(out.text.length / 4), exact },
            provider: r.provider,
            providerName: PROVIDERS[r.provider]?.name || r.provider,
            requestedModel: r.model,
            servedModel: out.served || r.model,
            modelReported: !!out.served,
            host: out.host,
            fingerprint: out.fingerprint,
            digest: await digestOf(r),
            config: { temperature, maxTokens, jsonMode, stream: true, strict },
            costUSD: cost,
            spentUSD: spent,
            ms,
            fallback: i > 0,
            label: labelFor(r.provider, out.served || r.model),
            attempts,
          };
          onEvent({ type: "ok", ...result, text: undefined });
          return result;
        } catch (e) {
          const ms = now() - t0;
          const kind = e?.kind || "outage";
          attempts.push({ provider: r.provider, model: r.model, kind, status: e?.status, note: e?.message, ms });
          onEvent({ type: "failure", provider: r.provider, kind, note: e?.message });
          // A short rate-limit wait: wait once and retry the same provider.
          if (kind === "rate_limited" && tries === 0 && e.wait != null && e.wait <= maxWait) {
            await sleep(e.wait);
            continue;
          }
          hold(i, kind, kind === "rate_limited" && e.wait != null ? e.wait : undefined);
          break;
        }
      }
      if (strict) break;
    }
    const last = attempts.filter((a) => !a.skipped).pop() || attempts[attempts.length - 1];
    const kind = attempts.every((a) => a.kind === "budget") ? "budget" : last?.kind || "unavailable";
    throw new RouterError(kind === "ok" ? "unavailable" : kind, `No provider could answer: ${attempts.map((a) => `${PROVIDERS[a.provider]?.name || a.provider} ${a.kind}${a.note ? ` (${a.note})` : ""}`).join("; ")}`, attempts);
  }

  // Can each route answer right now? Lists the provider's models and checks
  // the route's model is among them. Doesn't spend anything.
  async function health() {
    return Promise.all(
      routes.map(async (r, i) => {
        const t0 = now();
        if (!isLocal(r) && !keyOf(r) && r.provider !== "custom") return { provider: r.provider, model: r.model, ok: false, kind: "auth", note: "no key", ms: 0 };
        try {
          const res = await f(`${baseOf(r)}/models`, { headers: headersOf(r) });
          const ms = now() - t0;
          if (!res.ok) {
            const kind = classify(res.status, await res.text().catch(() => ""));
            if (["auth", "no_credits"].includes(kind)) hold(i, kind);
            return { provider: r.provider, model: r.model, ok: false, kind, status: res.status, ms };
          }
          const j = await res.json().catch(() => ({}));
          const ids = (j.data || j.models || []).map((m) => m.id || m.name);
          const listed = !ids.length || ids.some((id) => sameModel(id, r.model));
          if (!listed) hold(i, "model_unavailable");
          return { provider: r.provider, model: r.model, ok: listed, kind: listed ? "ok" : "model_unavailable", ms };
        } catch (e) {
          return { provider: r.provider, model: r.model, ok: false, kind: "outage", note: String(e?.message || e), ms: now() - t0 };
        }
      }),
    );
  }

  const status = () => ({
    spentUSD: spent,
    maxUSD,
    routes: routes.map((r, i) => ({ provider: r.provider, model: r.model, kind: state[i].kind, held: state[i].hold > now(), until: state[i].hold === Infinity ? "session" : state[i].hold })),
  });

  // A model object runSeat can use: think() answers through the router and
  // carries the provenance of each answer.
  function asModel({ name, maker } = {}) {
    const first = routes[0];
    return {
      name: name || labelFor(first.provider, first.model),
      maker: maker || "open model",
      async think(system, user) {
        const r = await chat({ system, user });
        return { text: r.text, in_tokens: r.usage.in, out_tokens: r.usage.out, exact: r.usage.exact, provenance: r };
      },
    };
  }

  return { chat, health, status, asModel };
}
