// Tests for the model router against a mock provider that fails on purpose:
// outages, rate limits, exhausted credits, removed models, silent model swaps,
// empty replies, timeouts, spending limits. Usage: node test/router.mjs
import http from "node:http";
import { createRouter, classify, retryAfterMs, sameModel, labelFor, RouterError } from "../src/router.client.js";

let failed = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`);
  if (!cond) failed++;
};

// ---- a mock OpenAI-style provider; the first path segment picks its behaviour ----
const hits = {};
const sse = (res, chunks) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end("data: [DONE]\n\n");
};
const reply = (model, text = '{"action":"wait"}', extra = {}) => [
  { model, ...extra, choices: [{ delta: { content: text.slice(0, 5) } }] },
  { model, ...extra, choices: [{ delta: { content: text.slice(5) } }] },
  { model, ...extra, choices: [], usage: { prompt_tokens: 1000, completion_tokens: 500 } },
];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const mode = req.url.split("/")[1];
    hits[mode] = (hits[mode] || 0) + 1;
    const asked = body ? JSON.parse(body).model : null;
    const json = (status, obj, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };
    if (req.url.endsWith("/api/tags")) return json(200, { models: [{ name: "gpt-oss:20b", model: "gpt-oss:20b", digest: "sha256:aa11bb22cc33dd44" }] });
    if (req.url.endsWith("/models")) {
      if (mode === "auth") return json(401, { error: { message: "Invalid API key" } });
      return json(200, { data: [{ id: "m1" }, { id: "gpt-oss:20b" }] });
    }
    switch (mode) {
      case "ok": case "ollama": return sse(res, reply(asked));
      case "host": return sse(res, reply(asked, '{"action":"wait"}', { provider: "DeepInfra", system_fingerprint: "fp_123" }));
      case "e503": return json(503, { error: { message: "Service unavailable" } });
      case "r429": return hits[mode] === 1 ? json(429, { error: { message: "Rate limit reached" } }, { "retry-after": "0.05" }) : sse(res, reply(asked));
      case "r429long": return json(429, { error: { message: "Rate limit reached" } }, { "retry-after": "120" });
      case "e402": return json(402, { error: { code: 402, message: "Insufficient credits. Add more using https://openrouter.ai/credits" } });
      case "quota": return json(429, { error: { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota" } });
      case "e404": return json(404, { error: { message: `The model \`${asked}\` does not exist or you do not have access to it.` } });
      case "swap": return sse(res, reply("some-other-model", '{"action":"post","body":"from the wrong model"}'));
      case "nomodel": return sse(res, reply(undefined));
      case "empty": return sse(res, reply(asked, ""));
      case "streamerr": return sse(res, [{ error: { code: 402, message: "Insufficient balance mid-stream" } }]);
      case "slow": return setTimeout(() => sse(res, reply(asked)), 1500);
      default: return json(500, { error: { message: "unknown mode" } });
    }
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const B = `http://127.0.0.1:${server.address().port}`;
// A port with nothing listening: a provider that is simply down.
const dead = http.createServer();
await new Promise((r) => dead.listen(0, "127.0.0.1", r));
const DEAD = `http://127.0.0.1:${dead.address().port}`;
await new Promise((r) => dead.close(r));

const at = (mode, extra = {}) => ({ provider: "custom", model: "m1", base: `${B}/${mode}/v1`, ...extra });
const cloud = (provider, mode, extra = {}) => ({ provider, model: "m1", base: `${B}/${mode}/v1`, price: { in: 0.2, out: 0.4 }, ...extra });
const keys = { groq: "k1", cerebras: "k2", openrouter: "k3", together: "k4" };
const ask = (r) => r.chat({ system: "s", user: "u", maxTokens: 100 });
const fails = async (p) => { try { await p; return null; } catch (e) { return e; } };

// ---- reading provider errors ----
ok(classify(402, '{"error":{"message":"Insufficient credits"}}') === "no_credits", "402 / insufficient credits means out of credits");
ok(classify(429, '{"error":{"code":3036,"message":"You have used up your daily free allocation of 10,000 neurons"}}') === "no_credits", "a daily allowance used up is out of credits, not a rate limit");
ok(classify(429, '{"error":{"type":"insufficient_quota"}}') === "no_credits" && classify(429, "slow down") === "rate_limited", "429 is a rate limit unless the body says the quota is gone");
ok(classify(400, '{"message":"Model gpt-oss-20b does not exist"}') === "model_unavailable" && classify(410, "") === "model_unavailable" && classify(404, "") === "model_unavailable", "a missing or retired model is recognised (400 with a message, 404, 410)");
ok(classify(400, '{"message":"max_tokens must be at most 8192 for this model, invalid value"}') === "bad_request", "an ordinary bad request isn't mistaken for a removed model");
ok(classify(401, "") === "auth" && classify(503, "") === "outage" && classify(0, "", true) === "outage", "401 is a key problem; 503 and network errors are outages");
ok(retryAfterMs({ "retry-after": "7" }) === 7000 && retryAfterMs({ "x-ratelimit-reset-requests": "2m59.5s" }) === 179500 && retryAfterMs({ "x-ratelimit-reset-tokens": "7.66s" }) === 7660, "reads Retry-After and Groq's reset headers");
ok(sameModel("gpt-oss:20b", "GPT-OSS:20b") && sameModel("gpt-oss:20b:latest", "gpt-oss:20b") && !sameModel("openai/gpt-oss-20b", "openai/gpt-oss-120b"), "model names compare strictly (case and :latest aside)");
ok(labelFor("groq", "openai/gpt-oss-20b") === "gpt-oss-20b via Groq", "labels say model and provider");

// ---- happy path, with provenance ----
{
  const r = createRouter({ routes: [{ provider: "ollama", model: "gpt-oss:20b", base: `${B}/ollama/v1`, price: { in: 0, out: 0 } }] });
  const a = await ask(r);
  ok(a.provider === "ollama" && a.servedModel === "gpt-oss:20b" && a.modelReported && !a.fallback, "answers from the first route and records the served model");
  ok(a.digest === "sha256:aa11bb22cc33dd44", "records the Ollama digest: the exact weights that ran");
  ok(a.usage.exact && a.usage.in === 1000 && a.usage.out === 500 && a.costUSD === 0, "exact token counts; local is free");
  ok(a.config.temperature === 0.2 && a.config.maxTokens === 100 && a.config.jsonMode === true, "records the inference settings");
  const m = r.asModel({ name: "gpt-oss:20b" });
  const t = await m.think("s", "u");
  ok(t.provenance.label === "gpt-oss:20b via Ollama" && t.in_tokens === 1000, "asModel() hands runSeat the answer and where it came from");
}
{
  const r = createRouter({ routes: [cloud("openrouter", "host", { via: "deepinfra" })], keys, limits: { maxUSD: 1 } });
  const a = await ask(r);
  ok(a.host === "DeepInfra" && a.fingerprint === "fp_123", "records the host OpenRouter used and the system fingerprint");
  ok(Math.abs(a.costUSD - (1000 * 0.2 + 500 * 0.4) / 1e6) < 1e-12, "cost comes from exact tokens and the route's price");
}

// ---- failover ----
{
  const r = createRouter({ routes: [{ provider: "custom", model: "m1", base: `${DEAD}/v1` }, at("ok")] });
  const a = await ask(r);
  ok(a.fallback && a.provider === "custom" && a.attempts[0].kind === "outage" && a.attempts[1].kind === "ok", "provider down: fails over to the next and records why");
}
{
  const r = createRouter({ routes: [cloud("groq", "e503"), cloud("cerebras", "ok")], keys, limits: { maxUSD: 1 } });
  const a1 = await ask(r);
  const before = hits.e503;
  const a2 = await ask(r);
  ok(a1.fallback && a1.attempts[0].kind === "outage", "503: fails over");
  ok(hits.e503 === before && a2.attempts[0].skipped && a2.attempts[0].kind === "outage", "after an outage the provider rests for a while instead of being hit again");
}
{
  const r = createRouter({ routes: [cloud("groq", "r429"), cloud("cerebras", "ok")], keys, limits: { maxUSD: 1 }, sleep: (ms) => new Promise((res) => setTimeout(res, ms)) });
  const a = await ask(r);
  ok(a.provider === "groq" && !a.fallback && a.attempts[0].kind === "rate_limited", "short rate limit: waits as told and retries the same provider");
}
{
  const r = createRouter({ routes: [cloud("groq", "r429long"), cloud("cerebras", "ok")], keys, limits: { maxUSD: 1 } });
  const a = await ask(r);
  const st = r.status();
  ok(a.provider === "cerebras" && st.routes[0].held && st.routes[0].kind === "rate_limited", "long rate limit: moves on and holds that provider until the reset");
}
{
  const r = createRouter({ routes: [cloud("openrouter", "e402"), cloud("cerebras", "ok")], keys, limits: { maxUSD: 1 } });
  await ask(r);
  const n = hits.e402;
  const a = await ask(r);
  ok(a.provider === "cerebras" && hits.e402 === n && a.attempts[0].kind === "no_credits", "out of credits: fails over and stops calling that provider");
}
{
  const r = createRouter({ routes: [cloud("groq", "quota"), cloud("cerebras", "ok")], keys, limits: { maxUSD: 1 } });
  const a = await ask(r);
  ok(a.attempts[0].kind === "no_credits", "a quota message on a 429 counts as out of credits");
}
{
  const r = createRouter({ routes: [cloud("groq", "e404"), cloud("cerebras", "ok")], keys, limits: { maxUSD: 1 } });
  await ask(r);
  const a = await ask(r);
  ok(a.attempts[0].kind === "model_unavailable" && a.attempts[0].skipped && r.status().routes[0].until === "session", "model removed: skipped for the rest of the session");
}
{
  const r = createRouter({ routes: [cloud("groq", "empty"), cloud("cerebras", "ok")], keys, limits: { maxUSD: 1 } });
  const a = await ask(r);
  ok(a.provider === "cerebras" && a.attempts[0].kind === "empty", "an empty reply isn't an answer: fails over");
}
{
  const r = createRouter({ routes: [cloud("groq", "streamerr"), cloud("cerebras", "ok")], keys, limits: { maxUSD: 1 } });
  const a = await ask(r);
  ok(a.provider === "cerebras" && a.attempts[0].kind === "no_credits", "an error inside the stream is read and classified");
}
{
  const r = createRouter({ routes: [at("slow"), at("ok")], timeoutMs: 300 });
  const a = await ask(r);
  ok(a.fallback && a.attempts[0].kind === "outage" && /timed out/.test(a.attempts[0].note), "a provider that hangs times out and fails over");
}

// ---- no silent substitutions ----
{
  const r = createRouter({ routes: [cloud("groq", "swap"), cloud("cerebras", "ok")], keys, limits: { maxUSD: 1 } });
  const a = await ask(r);
  ok(a.provider === "cerebras" && a.attempts[0].kind === "substituted" && !/wrong model/.test(a.text), "a provider that ran a different model is rejected; its answer is never used");
  const only = createRouter({ routes: [cloud("groq", "swap")], keys, limits: { maxUSD: 1 } });
  const e = await fails(ask(only));
  ok(e instanceof RouterError && e.kind === "substituted", "with no other route, a swapped model is an error, not an answer");
}

// ---- strict mode (benchmarks) ----
{
  ok(!!(await fails(Promise.resolve().then(() => createRouter({ routes: [at("ok"), at("ok")], strict: true })))), "strict mode refuses more than one route");
  const down = createRouter({ routes: [{ provider: "custom", model: "m1", base: `${DEAD}/v1` }], strict: true });
  const e = await fails(ask(down));
  ok(e instanceof RouterError && e.kind === "outage" && e.attempts.length === 1, "strict mode never fails over");
  const silent = createRouter({ routes: [at("nomodel")], strict: true });
  const e2 = await fails(ask(silent));
  ok(e2 && e2.kind === "unverified", "strict mode rejects an answer whose provider doesn't say which model ran");
  const pinned = createRouter({ routes: [cloud("openrouter", "host")], keys, limits: { maxUSD: 1 }, strict: true });
  ok((await ask(pinned)).host === "DeepInfra", "strict mode works when the provider reports the model");
}

// ---- spending limits and keys ----
{
  const r = createRouter({ routes: [cloud("groq", "ok")], keys });
  const e = await fails(ask(r));
  ok(e && e.kind === "budget" && hits.ok !== undefined, "a paid route isn't used without a spending limit (default $0)");
  const unpriced = createRouter({ routes: [{ provider: "together", model: "m1", base: `${B}/ok/v1` }], keys, limits: { maxUSD: 5 } });
  const e2 = await fails(ask(unpriced));
  ok(e2 && e2.kind === "budget" && /no price/.test(e2.attempts[0].note), "a cloud route with no price is never used under a budget");
  const nokey = createRouter({ routes: [cloud("groq", "ok")], keys: {}, limits: { maxUSD: 5 } });
  const e3 = await fails(ask(nokey));
  ok(e3 && e3.kind === "auth" && /no key/.test(e3.attempts[0].note), "a cloud route with no key is skipped");
  // $0.2/$0.4 per 1M. A 3,000-character prompt (the mock bills 1,000 in + 500 out = $0.0004);
  // the worst-case estimate (~1,050 in + 100 out = $0.00025) fits under $0.0005 once, not twice.
  const capped = createRouter({ routes: [cloud("groq", "ok")], keys, limits: { maxUSD: 0.0005 } });
  const long = () => capped.chat({ system: "s", user: "x".repeat(3000), maxTokens: 100 });
  const a = await long();
  const e4 = await fails(long());
  ok(a.costUSD > 0 && e4 && e4.kind === "budget" && capped.status().spentUSD <= 0.0005, "stops before passing the spending limit");
}

// ---- everything down ----
{
  const r = createRouter({ routes: [{ provider: "custom", model: "m1", base: `${DEAD}/v1` }, cloud("groq", "e503"), cloud("openrouter", "e402")], keys: { ...keys }, limits: { maxUSD: 1 } });
  const e = await fails(ask(r));
  ok(e instanceof RouterError && e.attempts.length === 3 && /Groq outage/.test(e.message) && /OpenRouter no_credits/.test(e.message), "when every provider fails, the error lists each one and why");
}

// ---- health checks ----
{
  const r = createRouter({ routes: [at("ok"), at("ok", { model: "not-listed" }), { provider: "custom", model: "m1", base: `${DEAD}/v1` }, cloud("groq", "auth")], keys });
  const hs = await r.health();
  ok(hs[0].ok && hs[0].kind === "ok", "health: a provider that lists the model is ready");
  ok(!hs[1].ok && hs[1].kind === "model_unavailable", "health: a provider that doesn't list the model is flagged");
  ok(!hs[2].ok && hs[2].kind === "outage" && !hs[3].ok && hs[3].kind === "auth", "health: down and bad-key providers are flagged");
}

server.close();
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
