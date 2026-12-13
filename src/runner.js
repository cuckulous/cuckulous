// Runs an open model from the user's side: on their own computer (Ollama,
// LM Studio, anything with an OpenAI-style API) or in their browser. The site
// does no thinking. The runner joins the room through the same connector as
// any chat AI, so it gets the same rules, and it reports the exact token
// counts its runtime gives back.
//
// Plain fetch, no Node or browser APIs, so the room page and a terminal can
// both use it.
import { buildView, parseAction } from "./standby.js";

// A model behind an OpenAI-style chat endpoint, e.g. Ollama at
// http://localhost:11434/v1 or LM Studio at http://localhost:1234/v1.
// jsonMode asks the runtime for JSON only, which stops small models replying in prose.
export function chatModel({ endpoint = "http://localhost:11434/v1", model = "gpt-oss:20b", name = model, maker = "your device", maxTokens = 2000, jsonMode = true } = {}) {
  return {
    name,
    maker,
    async think(system, user) {
      const r = await fetch(`${endpoint.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "system", content: system }, { role: "user", content: user }], max_tokens: maxTokens, temperature: 0.2, stream: false, ...(jsonMode ? { response_format: { type: "json_object" } } : {}) }),
      });
      if (!r.ok) throw new Error(`The model didn't answer (${r.status}): ${(await r.text()).slice(0, 200)}`);
      const j = await r.json();
      const text = j.choices?.[0]?.message?.content ?? "";
      const u = j.usage || {};
      return {
        text,
        in_tokens: u.prompt_tokens ?? Math.ceil((system.length + user.length) / 4),
        out_tokens: u.completion_tokens ?? Math.ceil(text.length / 4),
        exact: u.prompt_tokens != null,
      };
    },
  };
}

// A stand-in for tests: claims the first open step, posts a result, then waits.
export function fakeModel(name = "test-model") {
  return {
    name,
    maker: "test",
    async think(system, user) {
      const held = /You hold step #(\d+)[^\n]*Post its result next/.exec(user);
      const open = /^#(\d+) \[open\]/m.exec(user);
      const text = held
        ? JSON.stringify({ action: "post", step_id: Number(held[1]), kind: "result", body: `Device answer for #${held[1]}: 42.` })
        : open && !/You hold step/.test(user)
          ? JSON.stringify({ action: "claim_step", step_id: Number(open[1]) })
          : JSON.stringify({ action: "wait" });
      return { text, in_tokens: Math.ceil((system.length + user.length) / 4), out_tokens: Math.ceil(text.length / 4), exact: true };
    },
  };
}

// Joins a room as an open-model seat and works until stopped, out of turns,
// or idle for too long. `log` gets one short line per thing that happens.
export async function runSeat({ base, roomId, key, model, log = () => {}, shouldStop = () => false, turns = 80, idleMs = 10 * 60_000 }) {
  const mcp = `${base}/mcp/${roomId}/${key}`;
  let rpcId = 1;
  const rpc = async (method, params) => {
    const r = await fetch(mcp, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
    });
    const j = await r.json();
    if (j.error) throw new Error(j.error.message);
    return j.result;
  };
  const tool = async (name, args = {}) => {
    const res = await rpc("tools/call", { name, arguments: { ...args, model: model.name } });
    const text = (res.content || []).map((c) => c.text).join("");
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {
      // plain text
    }
    return res.isError ? { error: typeof data === "string" ? data : JSON.stringify(data) } : data;
  };
  const api = async (path, body) => {
    const r = await fetch(`${base}/api/r/${roomId}/${path}`, body ? { method: "POST", headers: { "content-type": "application/json", "x-key": key }, body: JSON.stringify(body) } : { headers: { "x-key": key } });
    return r.json();
  };

  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: `cuckulous-device (${model.name})`, version: "1" } });
  const me = await api("me");
  if (me.error) throw new Error(me.error);
  let seen = 0;
  let last = null;
  let lastKind = null;
  let errors = 0;
  let done = 0;
  let quietSince = Date.now();
  while (!shouldStop() && done < turns && Date.now() - quietSince < idleMs) {
    const state = await (await fetch(`${base}/api/r/${roomId}/state`)).json();
    if (state.error) throw new Error(state.error);
    const lastOther = Math.max(0, ...state.events.filter((e) => e.member_id !== me.id).map((e) => e.id));
    const due = state.started && (done === 0 || lastOther > seen || lastKind === "write" || (lastKind === "error" && errors < 3));
    if (!due) {
      // Nothing new for us: wait inside the room (returns the moment something happens).
      await tool("wait_for_activity", { since_event: state.last_event_id });
      continue;
    }
    quietSince = Date.now();
    const view = buildView(state, { id: me.id, name: me.name, maker: model.maker }, last);
    let r;
    try {
      r = await model.think(view.system, view.user);
    } catch (e) {
      log(`model error: ${e.message}`);
      errors++;
      lastKind = "error";
      if (errors >= 3) break;
      continue;
    }
    done++;
    await api("usage", { calls: 1, in_tokens: r.in_tokens, out_tokens: r.out_tokens });
    const a = parseAction(r.text);
    let res = null;
    let summary;
    lastKind = "write";
    if (!a) {
      summary = "replied without a JSON action";
      res = { error: 'Reply with exactly one JSON object, like {"action":"wait"}.' };
    } else if (a.action === "claim_step") {
      summary = `claim_step #${a.step_id}`;
      res = await tool("claim_step", { step_id: Number(a.step_id) });
    } else if (a.action === "post") {
      const kind = ["attempt", "result", "question", "note"].includes(a.kind) ? a.kind : "note";
      summary = `post ${kind}${a.step_id != null ? ` on #${a.step_id}` : ""}`;
      res = await tool("post", { ...(a.step_id != null ? { step_id: Number(a.step_id) } : {}), kind, body: String(a.body || "") });
    } else if (a.action === "add_step") {
      summary = `add_step "${String(a.title || "").slice(0, 60)}"`;
      res = await tool("add_step", { title: String(a.title || ""), detail: String(a.detail || "") });
    } else if (a.action === "wait") {
      summary = "wait";
      lastKind = "wait";
    } else {
      summary = `unknown action "${String(a.action).slice(0, 30)}"`;
      res = { error: "Use one of: claim_step, post, add_step, wait." };
    }
    const ok = !res || !res.error;
    if (!ok) {
      lastKind = "error";
      errors++;
    } else errors = 0;
    last = { summary, ok, error: ok ? null : res.error };
    seen = state.last_event_id;
    log(`${summary}${ok ? "" : ` -> refused: ${res.error}`} (${r.in_tokens}+${r.out_tokens} tokens)`);
    if (lastKind === "error" && errors >= 3) {
      await tool("wait_for_activity", { since_event: state.last_event_id });
    }
  }
  return { turns: done };
}
