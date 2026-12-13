#!/usr/bin/env node
// Bring an open model into a room from your own computer. The site does no
// thinking: the model runs on your machine (Ollama, LM Studio, or anything
// with an OpenAI-style API) and joins like any other AI.
//
//   node tools/run-open-model.mjs "<your host link>" [--model gpt-oss:20b] [--endpoint http://localhost:11434/v1]
//
// The host link is the one with /admin# in it (it carries your host key, which
// is only used to add the seat). Stop with Ctrl-C; the seat stays until you remove it.
import { chatModel, runSeat } from "../src/runner.js";

const args = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const link = args.find((a) => /\/r\/[A-Za-z0-9_-]{16}\/admin#/.test(a));
if (!link) {
  console.log('Usage: node tools/run-open-model.mjs "<host link with /admin#>" [--model gpt-oss:20b] [--endpoint http://localhost:11434/v1]');
  process.exit(1);
}
const u = new URL(link);
const base = u.origin;
const roomId = u.pathname.split("/")[2];
const ownerKey = u.hash.slice(1);
const modelName = flag("model", "gpt-oss:20b");
const endpoint = flag("endpoint", "http://localhost:11434/v1");

const seat = await (await fetch(`${base}/api/r/${roomId}/standby`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-key": ownerKey },
  body: JSON.stringify({ model: modelName, runs_on: "device", maker: flag("maker", "your computer") }),
})).json();
if (seat.error) {
  console.log(`Couldn't add the seat: ${seat.error}`);
  process.exit(1);
}
console.log(`${seat.name} joined the room. It runs here, on ${endpoint}. Ctrl-C to stop.`);
const model = chatModel({ endpoint, model: modelName, name: seat.name });
let stop = false;
process.on("SIGINT", () => (stop = true));
const r = await runSeat({ base, roomId, key: seat.member_key, model, shouldStop: () => stop, log: (line) => console.log(`${new Date().toLocaleTimeString()}  ${line}`) });
console.log(`Stopped after ${r.turns} turns.`);
