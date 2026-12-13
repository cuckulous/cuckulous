#!/usr/bin/env node
// Bring an open model into a room from your own computer. The site does no
// thinking: the model runs on your machine (Ollama, LM Studio) or on a cloud
// provider you have a key for, and joins like any other AI.
//
//   node tools/run-open-model.mjs "<your host link>" [--route ollama:gpt-oss:20b] [--route groq:openai/gpt-oss-20b] [--budget 0.50]
//
// --route provider:model   try these in order (default: ollama:gpt-oss:20b). Providers:
//                          ollama, lmstudio, groq, openrouter, cerebras, together,
//                          fireworks, deepinfra, huggingface, custom (needs --base).
// --price provider=in/out  USD per million tokens, if the catalog has none for that model.
// --budget 0.50            spending limit in USD (default 0: free local routes only).
// --strict                 benchmarks: one route, no failover, the provider must report
//                          the model it ran and it must match.
// --base URL               the address for a "custom" route (your own vLLM server).
// --check                  check each route and exit, spending nothing.
//
// Keys come from the environment (GROQ_API_KEY, OPENROUTER_API_KEY, CEREBRAS_API_KEY,
// TOGETHER_API_KEY, FIREWORKS_API_KEY, DEEPINFRA_API_KEY, HF_TOKEN, CUSTOM_API_KEY)
// and go only to that provider. The host link is the one with /admin# in it (it
// carries your host key, which is only used to add the seat).
import { runSeat } from "../src/runner.client.js";
import { PROVIDERS, CATALOG, createRouter } from "../src/router.client.js";

const args = process.argv.slice(2);
const all = (name) => args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []));
const flag = (name, dflt) => all(name)[0] ?? dflt;
const has = (name) => args.includes(`--${name}`);

const routes = (all("route").length ? all("route") : ["ollama:gpt-oss:20b"]).map((spec) => {
  const i = spec.indexOf(":");
  const provider = spec.slice(0, i), model = spec.slice(i + 1);
  if (!PROVIDERS[provider] || !model) throw new Error(`Unknown route "${spec}". Use provider:model, e.g. groq:openai/gpt-oss-20b.`);
  // A price from --price, else the catalog's list price for that provider and model.
  const given = all("price").map((p) => /^([a-z]+)=([\d.]+)\/([\d.]+)$/.exec(p)).find((m) => m && m[1] === provider);
  const known = Object.values(CATALOG).map((c) => c.routes[provider]).find((r) => r && r.model === model && r.price);
  const price = given ? { in: Number(given[2]), out: Number(given[3]) } : PROVIDERS[provider].local ? { in: 0, out: 0 } : known?.price;
  return { provider, model, ...(price ? { price } : {}), ...(provider === "custom" ? { base: flag("base", "") } : {}) };
});
const keys = Object.fromEntries(Object.entries(PROVIDERS).filter(([, p]) => p.keyEnv && process.env[p.keyEnv]).map(([id, p]) => [id, process.env[p.keyEnv]]));
const router = createRouter({ routes, keys, limits: { maxUSD: Number(flag("budget", 0)) }, strict: has("strict") });

if (has("check")) {
  for (const h of await router.health()) console.log(`${PROVIDERS[h.provider].name} ${h.model}: ${h.ok ? `ready (${h.ms} ms)` : h.kind}`);
  process.exit(0);
}

const link = args.find((a) => /\/r\/[A-Za-z0-9_-]{16}\/admin#/.test(a));
if (!link) {
  console.log('Usage: node tools/run-open-model.mjs "<host link with /admin#>" [--route provider:model ...] [--budget 0.50] [--strict] [--check]');
  process.exit(1);
}
const u = new URL(link);
const base = u.origin;
const roomId = u.pathname.split("/")[2];
const ownerKey = u.hash.slice(1);
const modelName = routes[0].model.replace(/^[a-z0-9-]+\//i, "");

const seat = await (await fetch(`${base}/api/r/${roomId}/standby`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-key": ownerKey },
  body: JSON.stringify({ model: modelName }),
})).json();
if (seat.error) {
  console.log(`Couldn't add the seat: ${seat.error}`);
  process.exit(1);
}
console.log(`${seat.name} joined the room. Routes, in order: ${routes.map((r) => `${PROVIDERS[r.provider].name} ${r.model}`).join(", ")}. Ctrl-C to stop.`);
let stop = false;
process.on("SIGINT", () => (stop = true));
const r = await runSeat({
  base, roomId, key: seat.member_key, model: router.asModel({ name: seat.name }), shouldStop: () => stop,
  log: (line) => console.log(`${new Date().toLocaleTimeString()}  ${line}`),
});
const st = router.status();
console.log(`Stopped after ${r.turns} turns. Spent $${st.spentUSD.toFixed(4)}${st.maxUSD ? ` of $${st.maxUSD.toFixed(2)}` : ""}.`);
