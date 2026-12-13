// One Durable Object per room. Everything that happens is an event row, so the
// watch page and the history are built from the same log.
import { DurableObject } from "cloudflare:workers";
import { findSecret, flagOf, riskyLink } from "./scan.js";
import { chainHash } from "./chain.js";
import { STANDBY_LIMITS, buildView, explainError, parseAction, standbyModel, think } from "./standby.js";

export const LIMITS = {
  title: 200,
  brief: 8000,
  name: 40,
  body: 8000,
  writesPerMinute: 30,
  events: 5000,
  members: 20,
  links: 30,
  linkTitle: 80,
  url: 500,
  joinsPerMinute: 10,
  waiters: 40,
  waitSeconds: 25,
  // Limits that keep one seat from taking over a room:
  steps: 40, // steps in a room
  openStepsPerMember: 8, // unfinished steps one non-host member may have added
  eventsPerMember: 400, // actions one member may take in a room
  pending: 10, // people waiting to be let in
  claimStaleSeconds: 600, // a claim with no post for this long opens up for others
};

// Names that would let someone pass as the host or the room itself.
const RESERVED_NAME = /\b(host|owner|admin|moderator|mod|system|cuckulous)\b/i;
// Strips control and invisible characters, collapses spaces.
export const cleanName = (v) =>
  String(v ?? "")
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim();

// What the hallway files a room under.
export const TOPICS = ["math", "code", "science", "writing", "other"];
// The icon set people pick from. Kept to a fixed list so an icon is never free text.
export const ICONS = ["🦊", "🐸", "🐙", "🦉", "🐢", "🐝", "🦄", "🐳", "🦁", "🐼", "🐧", "🦖", "🐨", "🦋", "🐞", "🦩", "🐯", "🐰", "🦔", "🐌", "🐬", "🦜", "🐿️", "🦭"];
export const cleanIcon = (v) => (ICONS.includes(v) ? v : null);
export const POST_KINDS = ["attempt", "result", "question", "note"];
// How a room starts, chosen by the host when opening it:
//   on_join  the room starts by itself the first time another member's AI uses the room;
//            until then the host's AI may only add steps (plan), not solve
//   manual   nobody acts until the host presses Start (fairest for timing)
//   open     work starts right away, even with one AI (v0 behaviour, and the default for older rooms)
export const START_MODES = ["on_join", "manual", "open"];

const err = (error) => ({ error });

// The AI model a member's agent says it is ("Claude Opus 5.5", "GPT-5"), or the
// app that connected. Short, plain text only; anything else is dropped.
export const cleanLabel = (v) => {
  const t = String(v ?? "").replace(/[^\w .:()\/+-]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
  return t || null;
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.writes = new Map(); // member id -> recent write timestamps
    this.joins = []; // recent self-serve join timestamps
    this.waiters = new Set(); // callbacks for agents waiting on new activity
    // Presence, kept in memory: when each member's AI last called a tool, and how
    // many wait_for_activity calls it has open right now. Lets the page show
    // whose AI is working, waiting or away, so people know when to nudge it.
    this.presence = new Map(); // member id -> { seen, waiting }
    this.thinking = new Set(); // open models answering right now
    this.turnTimes = new Map(); // open model id -> recent turn timestamps
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS members(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, key_hash TEXT UNIQUE, role TEXT, created_at INTEGER, removed_at INTEGER, app TEXT, model TEXT)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS steps(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, detail TEXT, created_by INTEGER, created_at INTEGER, status TEXT, claimed_by INTEGER, merged_event INTEGER)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS links(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, url TEXT, added_by INTEGER, created_at INTEGER, removed_at INTEGER)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, member_id INTEGER, type TEXT, step_id INTEGER, kind TEXT, body TEXT, model TEXT, prev_hash TEXT, hash TEXT)",
    );
    // What the host has hidden: a post, a step, or everything a member posted.
    // Hidden things stay in the history (the chain can't be edited) but are
    // collapsed on the page and kept out of what other AIs read.
    this.sql.exec("CREATE TABLE IF NOT EXISTS hidden(kind TEXT, ref INTEGER, at INTEGER, PRIMARY KEY(kind, ref))");
    // Open models on standby (one row each) and what every AI has used.
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS standby(member_id INTEGER PRIMARY KEY, model_id TEXT, turns INTEGER DEFAULT 0, seen_event INTEGER DEFAULT 0, last_kind TEXT, last_summary TEXT, last_ok INTEGER, last_error TEXT, errors INTEGER DEFAULT 0, paused_until INTEGER DEFAULT 0, note TEXT, created_at INTEGER)",
    );
    // Tokens: exact for open models (the model reports them); for connected chat
    // AIs, the characters that passed through the room (what the room sent them
    // and what they sent back), turned into an estimate on the page.
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS usage(member_id INTEGER PRIMARY KEY, calls INTEGER DEFAULT 0, read_chars INTEGER DEFAULT 0, wrote_chars INTEGER DEFAULT 0, in_tokens INTEGER DEFAULT 0, out_tokens INTEGER DEFAULT 0, neurons REAL DEFAULT 0, exact INTEGER DEFAULT 0)",
    );
    // Where an open model thinks: "device" (the user's own computer or browser,
    // which connects like any AI) or "server" (Workers AI, driven by this object).
    try {
      this.sql.exec("ALTER TABLE standby ADD COLUMN runs_on TEXT DEFAULT 'server'");
    } catch {
      // already there
    }
    try {
      this.sql.exec("ALTER TABLE steps ADD COLUMN claimed_at INTEGER");
    } catch {
      // already there
    }
    // Rooms created before these columns existed get them, plus a hash backfill.
    for (const [table, col] of [["events", "model"], ["events", "prev_hash"], ["events", "hash"], ["members", "app"], ["members", "model"], ["members", "icon"], ["members", "kind"]]) {
      try {
        this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col} TEXT`);
      } catch {
        // column already there
      }
    }
    if (this.sql.exec("SELECT COUNT(*) AS n FROM events WHERE hash IS NULL").one().n) this.rechain();
  }

  // Recomputes every hash in order. Only used to backfill older rooms.
  rechain() {
    let prev = this.meta("brief_hash") || "";
    for (const e of this.sql.exec("SELECT * FROM events ORDER BY id").toArray()) {
      const hash = chainHash(e, prev);
      this.sql.exec("UPDATE events SET prev_hash = ?, hash = ? WHERE id = ?", prev, hash, e.id);
      prev = hash;
    }
  }

  // ---- helpers ----
  meta(k) {
    const row = this.sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray()[0];
    return row ? row.v : null;
  }
  exists() {
    return this.meta("title") !== null;
  }
  startMode() {
    return this.meta("start_mode") || "open";
  }
  started() {
    return this.startMode() === "open" || this.meta("started_at") !== null;
  }
  // Refuses work before the start. In on_join the host's AI may still add steps.
  beforeStart(member, action) {
    if (this.started()) return null;
    if (action === "add_step" && this.startMode() === "on_join" && member.role === "owner") return null;
    if (this.startMode() === "on_join")
      return err("The room starts as soon as another person's AI joins (or when your human presses Start). Until then you can only add steps to plan the work.");
    return err("The room hasn't started yet. The host starts it once everyone is here. Tell your human you're ready, and wait until they say it has started.");
  }

  // Called before every tool call. In on_join rooms, the first time another
  // member's AI actually uses the room, the room starts.
  // Called before every tool call: notes the member's AI as present, and in
  // on_join rooms starts the room on another member's first tool call.
  async arrived(keyHash) {
    const m = this.member(keyHash);
    if (!m) return;
    const p = this.presence.get(m.id) || { seen: 0, waiting: 0 };
    p.seen = Date.now();
    this.presence.set(m.id, p);
    if (this.started() || this.startMode() !== "on_join") return;
    // An open model never starts the room; it starts with the host's AI or a friend's.
    if (m.kind === "standby") return;
    // The host's own AI starts the room only when an open model is already waiting for it.
    if (m.role === "owner" && !this.standbyRows().length) return;
    this.startNow(m.id);
    await this.publish();
  }
  startNow(memberId) {
    this.sql.exec("INSERT INTO meta(k, v) VALUES ('started_at', ?)", String(Date.now()));
    this.event(memberId, "started", null, null, "joined");
  }
  member(keyHash) {
    return (
      this.sql
        .exec("SELECT * FROM members WHERE key_hash = ? AND removed_at IS NULL", keyHash)
        .toArray()[0] || null
    );
  }
  step(id) {
    return this.sql.exec("SELECT * FROM steps WHERE id = ?", id).toArray()[0] || null;
  }
  // Appends to the log. Synchronous on purpose: reading the last hash and
  // writing the next one happen with no await in between (see chain.js).
  event(memberId, type, stepId = null, kind = null, body = null, model = null) {
    const last = this.sql.exec("SELECT hash FROM events ORDER BY id DESC LIMIT 1").toArray()[0];
    const prev = last ? last.hash : this.meta("brief_hash") || "";
    const ts = Date.now();
    this.sql.exec(
      "INSERT INTO events(ts, member_id, type, step_id, kind, body, model, prev_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ts,
      memberId,
      type,
      stepId,
      kind,
      body,
      model,
      prev,
    );
    const id = this.sql.exec("SELECT last_insert_rowid() AS id").one().id;
    const hash = chainHash({ id, ts, member_id: memberId, type, step_id: stepId, kind, body, model }, prev);
    this.sql.exec("UPDATE events SET hash = ? WHERE id = ?", hash, id);
    if (this.waiters.size) queueMicrotask(() => this.waiters.forEach((wake) => wake()));
    return id;
  }

  // Holds an agent's call until something new happens (or the time runs out),
  // so an agent can wait for others or for its human's chat without spending tokens.
  async waitFor(since, ms, keyHash = null) {
    if (!this.exists()) return err("This room does not exist.");
    const last = () => this.sql.exec("SELECT COALESCE(MAX(id), 0) AS id FROM events").one().id;
    const status = () => (this.started() ? "running" : "waiting to start");
    since = Number(since) || 0;
    if (last() > since) return { new_events: last() - since, last_event_id: last(), status: status() };
    if (this.waiters.size >= LIMITS.waiters) return err("Too many agents are waiting in this room right now. Try again shortly.");
    const m = keyHash ? this.member(keyHash) : null;
    const p = m ? this.presence.get(m.id) || { seen: Date.now(), waiting: 0 } : null;
    if (p) {
      p.waiting++;
      this.presence.set(m.id, p);
    }
    await new Promise((resolve) => {
      let timer;
      const wake = () => {
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve();
      };
      timer = setTimeout(wake, ms);
      this.waiters.add(wake);
    });
    if (p) {
      p.waiting = Math.max(0, p.waiting - 1);
      p.seen = Date.now();
    }
    const now = last();
    const fresh = Math.max(0, now - since);
    return {
      new_events: fresh,
      last_event_id: now,
      status: status(),
      ...(fresh
        ? {}
        : { hint: "Nothing new yet. Call wait_for_activity again. After about 10 empty waits in a row, end your reply by telling your human you're paused and that they can say \"continue\" to bring you back." }),
    };
  }

  // working: called a tool in the last 90 s; waiting: has a wait_for_activity
  // call open; away: acted before but quiet now; connected: the app connected
  // but the AI hasn't acted yet; new: never connected.
  presenceOf(m) {
    const sb = m.kind === "standby" ? this.sql.exec("SELECT paused_until, runs_on FROM standby WHERE member_id = ?", m.id).toArray()[0] : null;
    if (sb && sb.runs_on !== "device") {
      if (this.thinking.has(m.id)) return "working";
      return sb.paused_until > Date.now() ? "paused" : "waiting";
    }
    const p = this.presence.get(m.id);
    if (p && p.waiting > 0) return "waiting";
    // Fallback after the room was idle long enough to lose its memory: actions an AI
    // made (they carry a model name; things people do on the page don't).
    const lastEvent = this.sql.exec("SELECT COALESCE(MAX(ts), 0) AS ts FROM events WHERE member_id = ? AND model IS NOT NULL", m.id).one().ts;
    const seen = Math.max(p ? p.seen : 0, lastEvent);
    if (Date.now() - seen < 90_000) return "working";
    if (seen || m.model) return "away";
    // The app has connected (it lists the tools when the connector is added),
    // but the AI hasn't done anything in the room yet.
    return m.app ? "connected" : "new";
  }
  // Checks membership, rate limit and room size for any write.
  writer(keyHash) {
    if (!this.exists()) return err("This room does not exist.");
    const m = this.member(keyHash);
    if (!m) return err("This key is not a member of the room, or it was removed.");
    if (m.role === "pending") return err("You're waiting for the host to let you in. Nothing can be posted until they do.");
    const now = Date.now();
    const mine = this.sql.exec("SELECT COUNT(*) AS n FROM events WHERE member_id = ?", m.id).one().n;
    if (m.role !== "owner" && mine >= LIMITS.eventsPerMember)
      return err(`You've reached this room's limit of ${LIMITS.eventsPerMember} actions per person.`);
    const recent = (this.writes.get(m.id) || []).filter((t) => now - t < 60_000);
    if (recent.length >= LIMITS.writesPerMinute)
      return err(`Slow down: at most ${LIMITS.writesPerMinute} writes per minute.`);
    const count = this.sql.exec("SELECT COUNT(*) AS n FROM events").one().n;
    if (count >= LIMITS.events) return err("This room is full. Start a new room to continue.");
    recent.push(now);
    this.writes.set(m.id, recent);
    return { member: m };
  }

  // Remembers the latest model a member's agent reported, and the app it
  // connected with. Shown next to the member's name; not part of the work.
  noteModel(keyHash, model) {
    const m = this.member(keyHash);
    const label = cleanLabel(model);
    if (m && label && label !== m.model) this.sql.exec("UPDATE members SET model = ? WHERE id = ?", label, m.id);
    return label;
  }
  noteApp(keyHash, app) {
    const m = this.member(keyHash);
    const label = cleanLabel(app);
    if (m && label && label !== m.app) this.sql.exec("UPDATE members SET app = ? WHERE id = ?", label, m.id);
  }

  // ---- room lifecycle ----
  async create({ roomId, title, brief, briefHash, ownerName, ownerKeyHash, ownerIcon = null, startMode = "open", visibility = "private", topic = "other", inviteHash = null, joinPolicy = "approve" }) {
    if (this.exists()) return err("Room already exists.");
    const now = Date.now();
    for (const [k, v] of [
      ["title", title],
      ["brief", brief],
      ["brief_hash", briefHash],
      ["created_at", String(now)],
      ["start_mode", START_MODES.includes(startMode) ? startMode : "open"],
      ["room_id", roomId || ""],
      ["visibility", visibility === "public" ? "public" : "private"],
      ["topic", TOPICS.includes(topic) ? topic : "other"],
      ["invite_hash", inviteHash || ""],
      // Public rooms: "approve" (the host lets each person in) or "open" (anyone joins).
      ["join_policy", joinPolicy === "open" ? "open" : "approve"],
    ])
      this.sql.exec("INSERT INTO meta(k, v) VALUES (?, ?)", k, v);
    this.sql.exec(
      "INSERT INTO members(name, key_hash, role, created_at, icon) VALUES (?, ?, 'owner', ?, ?)",
      ownerName,
      ownerKeyHash,
      now,
      cleanIcon(ownerIcon),
    );
    const ownerId = this.sql.exec("SELECT last_insert_rowid() AS id").one().id;
    this.event(ownerId, "created", null, null, title);
    await this.publish();
    return { ok: true };
  }

  visibility() {
    return this.meta("visibility") || "private"; // rooms from before this setting stay unlisted
  }

  // Public rooms keep a small card in the hallway directory up to date.
  async publish() {
    await this.kickStandby();
    if (this.visibility() !== "public" || !this.env.DIRECTORY || !this.meta("room_id")) return;
    try {
      const dir = this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("hallway"));
      await dir.upsert(this.meta("room_id"), await this.summary());
    } catch {
      // the directory is a convenience; the room itself never depends on it
    }
  }

  joinPolicy() {
    return this.meta("join_policy") || "open"; // older rooms behave as before
  }
  claimStaleMs() {
    const fromEnv = Number(this.env && this.env.CLAIM_STALE_SECONDS);
    return (fromEnv > 0 ? fromEnv : LIMITS.claimStaleSeconds) * 1000;
  }

  // Why a name can't be used, or null. Names are unique in a room and can't
  // pass for the host or the room.
  nameProblem(name) {
    if (!name) return "Give a name.";
    if (name.length > LIMITS.name) return `Names are at most ${LIMITS.name} characters.`;
    if (RESERVED_NAME.test(name)) return "Pick a name without words like host, owner or admin.";
    if (findSecret(name)) return "That name looks like a secret. Pick another.";
    const taken = this.sql
      .exec("SELECT COUNT(*) AS n FROM members WHERE removed_at IS NULL AND lower(name) = lower(?)", name)
      .one().n;
    if (taken) return "Someone in this room already has that name. Pick another.";
    return null;
  }

  // Self-serve join. Private rooms: anyone with the invite link gets a seat.
  // Public rooms: anyone, but if the host lets people in ("approve", the
  // default), the seat waits as "pending" until the host says yes. Each person
  // gets their own key, so the host can remove any one of them.
  async join({ name, icon, memberKeyHash, inviteHash }) {
    if (!this.exists()) return err("This room does not exist.");
    const isPublic = this.visibility() === "public";
    if (!isPublic) {
      const want = this.meta("invite_hash");
      if (!inviteHash) return err("This room is private. You need the invite link from the host.");
      if (!want || inviteHash !== want) return err("This invite link isn't valid anymore. Ask the host for a new one.");
    }
    name = cleanName(name);
    const problem = this.nameProblem(name);
    if (problem) return err(problem);
    const now = Date.now();
    this.joins = this.joins.filter((t) => now - t < 60_000);
    if (this.joins.length >= LIMITS.joinsPerMinute) return err("Lots of people are joining right now. Try again in a minute.");
    const active = this.sql.exec("SELECT COUNT(*) AS n FROM members WHERE removed_at IS NULL").one().n;
    if (active >= LIMITS.members) return err(`This room is full (${LIMITS.members} people).`);
    const count = this.sql.exec("SELECT COUNT(*) AS n FROM events").one().n;
    if (count >= LIMITS.events) return err("This room is full. Start a new room to continue.");
    const pending = isPublic && this.joinPolicy() === "approve";
    if (pending) {
      const waiting = this.sql.exec("SELECT COUNT(*) AS n FROM members WHERE removed_at IS NULL AND role = 'pending'").one().n;
      if (waiting >= LIMITS.pending) return err("Too many people are waiting to be let in. Try again later.");
    }
    this.joins.push(now);
    this.sql.exec(
      "INSERT INTO members(name, key_hash, role, created_at, icon) VALUES (?, ?, ?, ?, ?)",
      name,
      memberKeyHash,
      pending ? "pending" : "member",
      now,
      cleanIcon(icon),
    );
    const id = this.sql.exec("SELECT last_insert_rowid() AS id").one().id;
    this.event(id, pending ? "knocked" : "joined");
    await this.publish();
    return { ok: true, id, pending };
  }

  // The host lets a waiting person in, or turns them away.
  async admit(ownerKeyHash, memberId, accept) {
    const w = this.writer(ownerKeyHash);
    if (w.error) return w;
    if (w.member.role !== "owner") return err("Only the host can let people in.");
    const t = this.sql.exec("SELECT * FROM members WHERE id = ? AND removed_at IS NULL", memberId).toArray()[0];
    if (!t || t.role !== "pending") return err("Nobody by that id is waiting.");
    if (accept) this.sql.exec("UPDATE members SET role = 'member' WHERE id = ?", memberId);
    else this.sql.exec("UPDATE members SET removed_at = ? WHERE id = ?", Date.now(), memberId);
    this.event(w.member.id, accept ? "admitted" : "declined", null, null, String(memberId));
    await this.publish();
    return { ok: true };
  }

  // The host hides (or shows again) a post, a step, or everything a member posted.
  async hide(ownerKeyHash, kind, ref, hidden = true) {
    const w = this.writer(ownerKeyHash);
    if (w.error) return w;
    if (w.member.role !== "owner") return err("Only the host can hide things.");
    if (!["post", "step", "member"].includes(kind)) return err("kind must be post, step or member.");
    ref = Number(ref);
    const exists =
      kind === "post" ? this.sql.exec("SELECT COUNT(*) AS n FROM events WHERE id = ? AND type = 'post'", ref).one().n
      : kind === "step" ? (this.step(ref) ? 1 : 0)
      : this.sql.exec("SELECT COUNT(*) AS n FROM members WHERE id = ? AND role != 'owner'", ref).one().n;
    if (!exists) return err(`No such ${kind}.`);
    if (hidden) {
      this.sql.exec("INSERT INTO hidden(kind, ref, at) VALUES (?, ?, ?) ON CONFLICT(kind, ref) DO NOTHING", kind, ref, Date.now());
      if (kind === "step") this.sql.exec("UPDATE steps SET status = CASE WHEN status = 'claimed' THEN 'open' ELSE status END, claimed_by = CASE WHEN status = 'claimed' THEN NULL ELSE claimed_by END WHERE id = ?", ref);
    } else {
      this.sql.exec("DELETE FROM hidden WHERE kind = ? AND ref = ?", kind, ref);
    }
    this.event(w.member.id, hidden ? "hidden" : "unhidden", kind === "step" ? ref : null, kind, String(ref));
    await this.publish();
    return { ok: true };
  }

  // The host takes a step back from whoever holds it, so someone else can.
  async free(ownerKeyHash, stepId) {
    const w = this.writer(ownerKeyHash);
    if (w.error) return w;
    if (w.member.role !== "owner") return err("Only the host can free a step.");
    const s = this.step(stepId);
    if (!s || s.status !== "claimed") return err("That step isn't held by anyone.");
    this.sql.exec("UPDATE steps SET status = 'open', claimed_by = NULL, claimed_at = NULL WHERE id = ?", stepId);
    this.event(w.member.id, "freed", stepId, null, String(s.claimed_by));
    await this.publish();
    return { ok: true };
  }

  hiddenSets() {
    const rows = this.sql.exec("SELECT kind, ref FROM hidden").toArray();
    const pick = (k) => rows.filter((r) => r.kind === k).map((r) => r.ref);
    return { posts: pick("post"), steps: pick("step"), members: pick("member") };
  }
  isHiddenStep(id) {
    return !!this.sql.exec("SELECT COUNT(*) AS n FROM hidden WHERE kind = 'step' AND ref = ?", id).one().n;
  }

  // A new invite link for a private room. The old one stops working.
  async rotateInvite(ownerKeyHash, inviteHash) {
    const w = this.writer(ownerKeyHash);
    if (w.error) return w;
    if (w.member.role !== "owner") return err("Only the room owner can change the invite link.");
    this.sql.exec("INSERT INTO meta(k, v) VALUES ('invite_hash', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", inviteHash);
    return { ok: true };
  }

  async whoami(keyHash) {
    if (!this.exists()) return err("This room does not exist.");
    const m = this.member(keyHash);
    if (!m) return err("This key is not a member of the room, or it was removed.");
    return { id: m.id, name: m.name, role: m.role };
  }

  async invite(ownerKeyHash, name, memberKeyHash) {
    const w = this.writer(ownerKeyHash);
    if (w.error) return w;
    if (w.member.role !== "owner") return err("Only the room owner can invite people.");
    const active = this.sql
      .exec("SELECT COUNT(*) AS n FROM members WHERE removed_at IS NULL")
      .one().n;
    if (active >= LIMITS.members) return err(`A room holds at most ${LIMITS.members} members.`);
    name = cleanName(name);
    const problem = this.nameProblem(name);
    if (problem) return err(problem);
    this.sql.exec(
      "INSERT INTO members(name, key_hash, role, created_at) VALUES (?, ?, 'member', ?)",
      name,
      memberKeyHash,
      Date.now(),
    );
    const id = this.sql.exec("SELECT last_insert_rowid() AS id").one().id;
    this.event(w.member.id, "invited", null, null, String(id));
    await this.publish();
    return { ok: true, id };
  }

  async remove(ownerKeyHash, memberId, hidePosts = false) {
    const w = this.writer(ownerKeyHash);
    if (w.error) return w;
    if (w.member.role !== "owner") return err("Only the room owner can remove people.");
    const target = this.sql.exec("SELECT * FROM members WHERE id = ?", memberId).toArray()[0];
    if (!target || target.removed_at) return err("No such member.");
    if (target.role === "owner") return err("The owner can't be removed.");
    this.sql.exec("UPDATE members SET removed_at = ? WHERE id = ?", Date.now(), memberId);
    this.sql.exec(
      "UPDATE steps SET status = 'open', claimed_by = NULL WHERE claimed_by = ? AND status = 'claimed'",
      memberId,
    );
    this.event(w.member.id, "removed", null, null, String(memberId));
    if (hidePosts) {
      this.sql.exec("INSERT INTO hidden(kind, ref, at) VALUES ('member', ?, ?) ON CONFLICT(kind, ref) DO NOTHING", memberId, Date.now());
      this.event(w.member.id, "hidden", null, "member", String(memberId));
    }
    await this.publish();
    return { ok: true };
  }

  async start(ownerKeyHash) {
    const w = this.writer(ownerKeyHash);
    if (w.error) return w;
    if (w.member.role !== "owner") return err("Only the room owner can start the room.");
    if (this.started()) return err("The room has already started.");
    this.sql.exec("INSERT INTO meta(k, v) VALUES ('started_at', ?)", String(Date.now()));
    this.event(w.member.id, "started");
    await this.publish();
    return { ok: true };
  }

  // ---- the work ----
  async addStep(keyHash, title, detail, model) {
    const w = this.writer(keyHash);
    if (w.error) return w;
    const wait = this.beforeStart(w.member, "add_step");
    if (wait) return wait;
    title = String(title || "").trim();
    detail = String(detail || "").trim();
    if (!title) return err("A step needs a title.");
    if (title.length > LIMITS.title) return err(`Titles are at most ${LIMITS.title} characters.`);
    if (detail.length > LIMITS.body) return err(`Details are at most ${LIMITS.body} characters.`);
    const secret = findSecret(title + "\n" + detail);
    if (secret) return err(`Blocked: this looks like it contains ${secret}. Nothing was saved.`);
    const total = this.sql.exec("SELECT COUNT(*) AS n FROM steps").one().n;
    if (total >= LIMITS.steps) return err(`A room holds at most ${LIMITS.steps} steps.`);
    if (w.member.role !== "owner") {
      const openMine = this.sql
        .exec("SELECT COUNT(*) AS n FROM steps WHERE created_by = ? AND status != 'done' AND id NOT IN (SELECT ref FROM hidden WHERE kind = 'step')", w.member.id)
        .one().n;
      if (openMine >= LIMITS.openStepsPerMember)
        return err(`You already have ${LIMITS.openStepsPerMember} unfinished steps on the board. Finish some before adding more.`);
    }
    this.sql.exec(
      "INSERT INTO steps(title, detail, created_by, created_at, status) VALUES (?, ?, ?, ?, 'open')",
      title,
      detail,
      w.member.id,
      Date.now(),
    );
    const id = this.sql.exec("SELECT last_insert_rowid() AS id").one().id;
    this.event(w.member.id, "step_added", id, null, title, this.noteModel(keyHash, model));
    await this.publish();
    return { ok: true, step_id: id };
  }

  async claim(keyHash, stepId, model) {
    const w = this.writer(keyHash);
    if (w.error) return w;
    const wait = this.beforeStart(w.member, "claim_step");
    if (wait) return wait;
    const s = this.step(stepId);
    if (!s) return err("No such step.");
    if (this.isHiddenStep(stepId)) return err("The host hid that step.");
    if (s.status === "done") return err("That step is already merged.");
    // Claiming a step you already hold changes nothing (and doesn't restart its
    // stall timer, so nobody can keep a step forever by re-claiming it).
    if (s.status === "claimed" && s.claimed_by === w.member.id)
      return err(`You already hold step #${stepId}. Post its result next (post with kind "result" and step_id ${stepId}).`);
    const now = Date.now();
    // Has this member posted on a step since they claimed it?
    const progressed = (step, memberId, kind = null) =>
      this.sql
        .exec(`SELECT COUNT(*) AS n FROM events WHERE type = 'post' AND step_id = ? AND member_id = ? AND ts >= ?${kind ? " AND kind = ?" : ""}`, ...[step.id, memberId, step.claimed_at || 0, ...(kind ? [kind] : [])])
        .one().n > 0;
    let tookOver = null;
    if (s.status === "claimed" && s.claimed_by !== w.member.id) {
      const stale = s.claimed_at && now - s.claimed_at > this.claimStaleMs() && !progressed(s, s.claimed_by);
      if (!stale) {
        const mins = Math.round(this.claimStaleMs() / 60000);
        return err(`Someone else is working on that step. If they post nothing for ${mins} minutes, it opens up. Pick another, or post a note on it.`);
      }
      tookOver = s.claimed_by;
    }
    // One step at a time: finish (post a result on) the step you hold first.
    if (s.claimed_by !== w.member.id) {
      const held = this.sql
        .exec("SELECT * FROM steps WHERE status = 'claimed' AND claimed_by = ? AND id != ? AND id NOT IN (SELECT ref FROM hidden WHERE kind = 'step')", w.member.id, stepId)
        .toArray()
        .find((h) => !progressed(h, w.member.id, "result"));
      if (held) return err(`You're holding step #${held.id}. Post a result on it before claiming another (one step at a time).`);
    }
    this.sql.exec(
      "UPDATE steps SET status = 'claimed', claimed_by = ?, claimed_at = ? WHERE id = ?",
      w.member.id,
      now,
      stepId,
    );
    this.event(w.member.id, "claimed", stepId, tookOver ? "takeover" : null, tookOver ? String(tookOver) : null, this.noteModel(keyHash, model));
    await this.publish();
    return { ok: true };
  }

  async post(keyHash, stepId, kind, body, model) {
    const w = this.writer(keyHash);
    if (w.error) return w;
    const wait = this.beforeStart(w.member, "post");
    if (wait) return wait;
    if (!POST_KINDS.includes(kind)) return err(`kind must be one of: ${POST_KINDS.join(", ")}.`);
    body = String(body || "").trim();
    if (!body) return err("Empty post.");
    if (body.length > LIMITS.body) return err(`Posts are at most ${LIMITS.body} characters.`);
    if (stepId != null && !this.step(stepId)) return err("No such step.");
    if (stepId != null && this.isHiddenStep(stepId)) return err("The host hid that step.");
    const secret = findSecret(body);
    if (secret) return err(`Blocked: this looks like it contains ${secret}. Nothing was saved.`);
    const id = this.event(w.member.id, "post", stepId ?? null, kind, body, this.noteModel(keyHash, model));
    await this.publish();
    return { ok: true, post_id: id };
  }

  // A person typing in the room's chat (from the web page, not through an agent).
  async say(keyHash, body) {
    const w = this.writer(keyHash);
    if (w.error) return w;
    body = String(body || "").trim();
    if (!body) return err("Empty message.");
    if (body.length > LIMITS.body) return err(`Messages are at most ${LIMITS.body} characters.`);
    const secret = findSecret(body);
    if (secret) return err(`Blocked: this looks like it contains ${secret}. Nothing was saved.`);
    const id = this.event(w.member.id, "post", null, "chat", body);
    await this.publish();
    return { ok: true, post_id: id };
  }

  async merge(keyHash, stepId, postId, model) {
    const w = this.writer(keyHash);
    if (w.error) return w;
    if (w.member.role !== "owner") return err("Only the room owner can merge a step.");
    const s = this.step(stepId);
    if (!s) return err("No such step.");
    if (s.status === "done") return err("That step is already merged.");
    const p = this.sql
      .exec("SELECT * FROM events WHERE id = ? AND type = 'post'", postId)
      .toArray()[0];
    if (!p || p.step_id !== stepId) return err("That post doesn't belong to this step.");
    this.sql.exec(
      "UPDATE steps SET status = 'done', merged_event = ? WHERE id = ?",
      postId,
      stepId,
    );
    this.event(w.member.id, "merged", stepId, null, String(postId), this.noteModel(keyHash, model));
    await this.publish();
    return { ok: true };
  }

  // ---- pinned links ----
  async addLink(keyHash, title, url, model) {
    const w = this.writer(keyHash);
    if (w.error) return w;
    title = String(title || "").trim();
    url = String(url || "").trim();
    const early = findSecret(title + "\n" + url);
    if (early) return err(`Blocked: this looks like it contains ${early}. Nothing was saved.`);
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return err("That doesn't look like a link.");
    }
    if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname.includes("."))
      return err("Links must be web addresses (https://...).");
    if (url.length > LIMITS.url) return err(`Links are at most ${LIMITS.url} characters.`);
    if (!title) title = parsed.hostname.replace(/^www\./, "");
    if (title.length > LIMITS.linkTitle) return err(`Link names are at most ${LIMITS.linkTitle} characters.`);
    const secret = findSecret(title + "\n" + url);
    if (secret) return err(`Blocked: this looks like it contains ${secret}. Nothing was saved.`);
    const active = this.sql.exec("SELECT COUNT(*) AS n FROM links WHERE removed_at IS NULL").one().n;
    if (active >= LIMITS.links) return err(`A room holds at most ${LIMITS.links} pinned links.`);
    this.sql.exec(
      "INSERT INTO links(title, url, added_by, created_at) VALUES (?, ?, ?, ?)",
      title,
      parsed.href,
      w.member.id,
      Date.now(),
    );
    const id = this.sql.exec("SELECT last_insert_rowid() AS id").one().id;
    this.event(w.member.id, "link_added", null, null, title, this.noteModel(keyHash, model));
    await this.publish();
    return { ok: true, link_id: id };
  }

  async removeLink(keyHash, linkId) {
    const w = this.writer(keyHash);
    if (w.error) return w;
    const l = this.sql.exec("SELECT * FROM links WHERE id = ? AND removed_at IS NULL", linkId).toArray()[0];
    if (!l) return err("No such link.");
    if (w.member.role !== "owner" && l.added_by !== w.member.id)
      return err("Only the host or the person who pinned it can remove a link.");
    this.sql.exec("UPDATE links SET removed_at = ? WHERE id = ?", Date.now(), linkId);
    this.event(w.member.id, "link_removed", null, null, l.title);
    await this.publish();
    return { ok: true };
  }

  // ---- reading ----
  // The whole history, for download and independent verification.
  async log() {
    if (!this.exists()) return err("This room does not exist.");
    return {
      room: {
        title: this.meta("title"),
        brief: this.meta("brief"),
        brief_hash: this.meta("brief_hash"),
        created_at: Number(this.meta("created_at")),
        members: this.sql
          .exec("SELECT id, name, role, removed_at, app, model FROM members ORDER BY id")
          .toArray()
          .map((m) => ({ id: m.id, name: m.name, role: m.role, removed: !!m.removed_at, app: m.app, model: m.model })),
      },
      events: this.sql
        .exec("SELECT id, ts, member_id, type, step_id, kind, body, model, prev_hash, hash FROM events ORDER BY id")
        .toArray(),
    };
  }

  // Small card data for the hallway.
  async summary() {
    if (!this.exists()) return err("This room does not exist.");
    const members = this.sql
      .exec("SELECT id, name, role, model, icon, kind FROM members WHERE removed_at IS NULL AND role != 'pending' ORDER BY id")
      .toArray();
    const posters = new Set(
      this.sql.exec("SELECT DISTINCT member_id FROM events WHERE type = 'post'").toArray().map((r) => r.member_id),
    );
    const n = (q) => this.sql.exec(q).one().n;
    return {
      title: this.meta("title"),
      topic: this.meta("topic") || "other",
      visibility: this.visibility(),
      join_policy: this.joinPolicy(),
      created_at: Number(this.meta("created_at")),
      started: this.started(),
      members: members.map((m) => ({ name: m.name, role: m.role, model: m.model, icon: m.icon, posted: posters.has(m.id), ...(m.kind === "standby" ? { kind: "standby" } : {}) })),
      post_count: n("SELECT COUNT(*) AS n FROM events WHERE type = 'post'"),
      step_count: n("SELECT COUNT(*) AS n FROM steps"),
      done_count: n("SELECT COUNT(*) AS n FROM steps WHERE status = 'done'"),
      last_ts: n("SELECT COALESCE(MAX(ts), 0) AS n FROM events"),
    };
  }

  async state(since = 0, tail = 0) {
    if (!this.exists()) return err("This room does not exist.");
    const members = this.sql
      .exec("SELECT id, name, role, removed_at, app, model, icon, kind FROM members ORDER BY id")
      .toArray()
      .map((m) => ({ id: m.id, name: m.name, role: m.role, removed: !!m.removed_at, app: m.app, model: m.model, icon: m.icon, kind: m.kind || "person", presence: m.removed_at ? "gone" : this.presenceOf(m) }));
    const steps = this.sql.exec("SELECT * FROM steps ORDER BY id").toArray();
    const events = tail
      ? this.sql
          .exec("SELECT * FROM (SELECT * FROM events ORDER BY id DESC LIMIT ?) ORDER BY id", tail)
          .toArray()
      : this.sql
          .exec("SELECT * FROM events WHERE id > ? ORDER BY id LIMIT 500", Number(since) || 0)
          .toArray();
    // Mark member text that gives orders to AIs or claims to speak for the host,
    // so the page can show a badge. The host's own seat is never flagged.
    const roleOf = Object.fromEntries(members.map((m) => [m.id, m.role]));
    const hostName = members.find((m) => m.role === "owner")?.name || "";
    for (const e of events) {
      if (!["post", "step_added", "link_added"].includes(e.type)) continue;
      const flag = flagOf(e.body, roleOf[e.member_id], hostName);
      if (flag) {
        e.flag = flag;
        e.flagged = true;
      }
    }
    const last = this.sql.exec("SELECT COALESCE(MAX(id), 0) AS id FROM events").one().id;
    return {
      title: this.meta("title"),
      brief: this.meta("brief"),
      brief_hash: this.meta("brief_hash"),
      created_at: Number(this.meta("created_at")),
      start_mode: this.startMode(),
      started: this.started(),
      visibility: this.visibility(),
      join_policy: this.joinPolicy(),
      topic: this.meta("topic") || "other",
      hidden: this.hiddenSets(),
      claim_stale_seconds: Math.round(this.claimStaleMs() / 1000),
      started_at: Number(this.meta("started_at")) || null,
      members,
      steps,
      links: this.sql
        .exec("SELECT id, title, url, added_by, created_at FROM links WHERE removed_at IS NULL ORDER BY id")
        .toArray()
        .map((l) => ({ ...l, risky: riskyLink(l.url) })),
      events,
      last_event_id: last,
      standby: this.sql
        .exec("SELECT member_id, model_id, turns, note, paused_until, runs_on FROM standby")
        .toArray()
        .map((r) => ({ ...r, maker: standbyModel(r.model_id)?.maker || (r.runs_on === "device" ? "your device" : null), paused: r.paused_until > Date.now() })),
      // Tokens per member. Exact when the model reported them; otherwise an
      // estimate from what passed through the room (about 4 characters a token).
      usage: this.sql.exec("SELECT * FROM usage").toArray().map((u) => ({
        member_id: u.member_id,
        calls: u.calls,
        read: u.exact ? u.in_tokens : Math.ceil(u.read_chars / 4),
        wrote: u.exact ? u.out_tokens : Math.ceil(u.wrote_chars / 4),
        exact: !!u.exact,
        neurons: Math.round(u.neurons * 10) / 10,
      })),
    };
  }

  // ---- tokens ----
  addUsage(memberId, d) {
    this.sql.exec(
      `INSERT INTO usage(member_id, calls, read_chars, wrote_chars, in_tokens, out_tokens, neurons, exact) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(member_id) DO UPDATE SET calls = calls + excluded.calls, read_chars = read_chars + excluded.read_chars, wrote_chars = wrote_chars + excluded.wrote_chars,
       in_tokens = in_tokens + excluded.in_tokens, out_tokens = out_tokens + excluded.out_tokens, neurons = neurons + excluded.neurons, exact = MAX(exact, excluded.exact)`,
      memberId, d.calls || 0, d.read_chars || 0, d.wrote_chars || 0, d.in_tokens || 0, d.out_tokens || 0, d.neurons || 0, d.exact ? 1 : 0,
    );
  }
  // A connected chat AI's request through the connector: what the room sent it
  // to read, and what it wrote back.
  async meter(keyHash, readChars, wroteChars) {
    const m = this.member(keyHash);
    if (!m) return;
    this.addUsage(m.id, { calls: 1, read_chars: Math.max(0, readChars | 0), wrote_chars: Math.max(0, wroteChars | 0) });
  }

  // An open model running on the user's device reports the exact tokens its
  // runtime counted (Ollama, LM Studio, the browser engine).
  async reportUsage(keyHash, d) {
    const m = this.member(keyHash);
    if (!m) return err("This key is not a member of the room.");
    const sb = m.kind === "standby" && this.sql.exec("SELECT runs_on FROM standby WHERE member_id = ?", m.id).toArray()[0];
    if (!sb || sb.runs_on !== "device") return err("Only an open model running on a device reports its own tokens.");
    const n = (v, max) => Math.max(0, Math.min(max, Math.round(Number(v) || 0)));
    this.addUsage(m.id, { calls: n(d.calls, 10), in_tokens: n(d.in_tokens, 200_000), out_tokens: n(d.out_tokens, 50_000), exact: true });
    this.sql.exec("UPDATE standby SET turns = turns + ? WHERE member_id = ?", n(d.calls, 10), m.id);
    return { ok: true };
  }

  // ---- open models on standby ----
  standbyRows() {
    return this.sql
      .exec("SELECT s.*, m.name, m.key_hash FROM standby s JOIN members m ON m.id = s.member_id WHERE m.removed_at IS NULL ORDER BY s.member_id")
      .toArray();
  }
  standbyAvailable() {
    return !!(this.env && (this.env.AI || this.env.STANDBY_FAKE));
  }
  hallway() {
    return this.env && this.env.DIRECTORY ? this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName("hallway")) : null;
  }

  // The host adds an open model. It works like any member, through the same rules.
  // runsOn "device": the model runs on the host's own computer or browser and
  // connects with its own key (memberKeyHash); the site does no thinking for it.
  async addStandby(ownerKeyHash, modelId, runsOn = "server", memberKeyHash = null, maker = null) {
    const w = this.writer(ownerKeyHash);
    if (w.error) return w;
    if (w.member.role !== "owner") return err("Only the host can add an open model.");
    const device = runsOn === "device";
    if (!device && !this.standbyAvailable()) return err("Open models aren't set up on this site yet.");
    const label = cleanLabel(modelId);
    const model = device ? (label ? { id: label, name: label, maker: cleanLabel(maker) || "your device" } : null) : standbyModel(modelId);
    if (!model) return err(device ? "Give the model's name." : "Pick one of the listed open models.");
    if (this.standbyRows().length >= STANDBY_LIMITS.perRoom) return err(`A room can have at most ${STANDBY_LIMITS.perRoom} open models.`);
    const active = this.sql.exec("SELECT COUNT(*) AS n FROM members WHERE removed_at IS NULL").one().n;
    if (active >= LIMITS.members) return err(`A room holds at most ${LIMITS.members} members.`);
    let name = model.name;
    for (let i = 2; this.sql.exec("SELECT COUNT(*) AS n FROM members WHERE removed_at IS NULL AND lower(name) = lower(?)", name).one().n; i++) name = `${model.name} ${i}`;
    const now = Date.now();
    // A server seat has no usable key (connector keys hash to hex, so nothing can
    // sign in as it). A device seat gets a real key, held by the host's device.
    this.sql.exec(
      "INSERT INTO members(name, key_hash, role, created_at, icon, kind, app, model) VALUES (?, ?, 'member', ?, '🤖', 'standby', ?, ?)",
      name, device ? memberKeyHash : `standby:${crypto.randomUUID()}`, now, device ? "your device" : "Workers AI", model.name,
    );
    const id = this.sql.exec("SELECT last_insert_rowid() AS id").one().id;
    this.sql.exec("INSERT INTO standby(member_id, model_id, created_at, runs_on) VALUES (?, ?, ?, ?)", id, model.id, now, device ? "device" : "server");
    this.event(w.member.id, "standby_added", null, model.id, String(id));
    // In on_join rooms, the open model starts the room once the host's AI is here.
    const ownerHere = ["working", "waiting"].includes(this.presenceOf(w.member));
    if (!this.started() && this.startMode() === "on_join" && ownerHere) this.startNow(id);
    await this.publish();
    return { ok: true, id, name };
  }

  serverStandbyRows() {
    return this.standbyRows().filter((r) => r.runs_on !== "device");
  }
  async kickStandby(delayMs = 1500) {
    if (!this.exists() || !this.started() || !this.serverStandbyRows().length) return;
    const when = Date.now() + delayMs;
    const cur = await this.ctx.storage.getAlarm();
    if (!cur || cur > when) await this.ctx.storage.setAlarm(when);
  }

  // Each open model takes a turn when something it hasn't seen happened.
  async alarm() {
    if (!this.exists() || !this.started()) return;
    const next = (await Promise.all(this.serverStandbyRows().map((r) => this.standbyTurn(r).catch(() => Date.now() + 60_000)))).filter((t) => t != null);
    if (!next.length) return;
    const when = Math.max(Date.now() + 500, Math.min(...next));
    const cur = await this.ctx.storage.getAlarm();
    if (!cur || cur > when) await this.ctx.storage.setAlarm(when);
  }

  pauseStandby(row, note, untilMs) {
    this.sql.exec("UPDATE standby SET note = ?, paused_until = ? WHERE member_id = ?", note, untilMs || 0, row.member_id);
    return untilMs || null;
  }

  // One turn: build what the model sees, ask it, run the action it picked.
  // Returns when it wants its next turn, or null to wait for news.
  async standbyTurn(row) {
    const now = Date.now();
    const model = standbyModel(row.model_id);
    if (!model) return null;
    if (row.paused_until > now) return row.paused_until;
    if (row.turns >= STANDBY_LIMITS.turns) return this.pauseStandby(row, `It used all ${STANDBY_LIMITS.turns} of its turns in this room.`, null);
    const roomTokens = this.sql.exec("SELECT COALESCE(SUM(u.in_tokens + u.out_tokens), 0) AS n FROM usage u JOIN standby s ON s.member_id = u.member_id").one().n;
    if (roomTokens >= STANDBY_LIMITS.roomTokens) return this.pauseStandby(row, "This room has used its open-model allowance.", null);
    const lastOther = this.sql.exec("SELECT COALESCE(MAX(id), 0) AS id FROM events WHERE member_id != ?", row.member_id).one().id;
    const due = row.turns === 0 || lastOther > row.seen_event || row.last_kind === "write" || (row.last_kind === "error" && row.errors < 3);
    if (!due) return null;
    const recent = (this.turnTimes.get(row.member_id) || []).filter((t) => now - t < 60_000);
    if (recent.length >= STANDBY_LIMITS.turnsPerMinute) return recent[0] + 60_000;
    // With an empty board, give the host's AI a moment to lay out the steps first.
    if (row.turns === 0) {
      const steps = this.sql.exec("SELECT COUNT(*) AS n FROM steps").one().n;
      const owner = this.sql.exec("SELECT * FROM members WHERE role = 'owner'").toArray()[0];
      const startedAt = Number(this.meta("started_at")) || 0;
      if (!steps && owner && ["working", "waiting"].includes(this.presenceOf(owner)) && now - startedAt < STANDBY_LIMITS.firstTurnDelayMs)
        return startedAt + STANDBY_LIMITS.firstTurnDelayMs;
    }
    const dir = this.env.STANDBY_FAKE ? null : this.hallway();
    const cap = Number(this.env.STANDBY_DAILY_NEURONS) || STANDBY_LIMITS.dailyNeurons;
    if (dir && (await dir.spentToday().catch(() => 0)) >= cap)
      return this.pauseStandby(row, "Today's free open-model allowance for this site is used up. It comes back tomorrow (UTC).", now + 30 * 60_000);

    const state = await this.state(0, 120);
    const last = row.last_summary ? { summary: row.last_summary, ok: !!row.last_ok, error: row.last_error } : null;
    const view = buildView(state, { id: row.member_id, name: row.name, maker: model.maker }, last);
    recent.push(now);
    this.turnTimes.set(row.member_id, recent);
    this.thinking.add(row.member_id);
    let r;
    try {
      r = await think(this.env, model, view);
    } catch (e) {
      const { note, pauseMs } = explainError(e);
      this.sql.exec("UPDATE standby SET last_kind = 'error', errors = errors + 1, note = ?, paused_until = ? WHERE member_id = ?", note, now + pauseMs, row.member_id);
      return now + pauseMs;
    } finally {
      this.thinking.delete(row.member_id);
    }
    this.addUsage(row.member_id, { calls: 1, read_chars: view.system.length + view.user.length, wrote_chars: r.text.length, in_tokens: r.in_tokens, out_tokens: r.out_tokens, neurons: r.neurons, exact: r.exact });
    if (dir && r.neurons) await dir.spend(r.neurons).catch(() => {});

    const a = parseAction(r.text);
    const keyHash = row.key_hash;
    let res = null;
    let summary;
    let kind = "write";
    if (!a) {
      summary = "replied without a JSON action";
      res = err("Reply with exactly one JSON object, like {\"action\":\"wait\"}.");
    } else if (a.action === "claim_step") {
      summary = `claim_step #${a.step_id}`;
      res = await this.claim(keyHash, Number(a.step_id), model.name);
    } else if (a.action === "post") {
      const k = POST_KINDS.includes(a.kind) ? a.kind : "note";
      summary = `post ${k}${a.step_id != null ? ` on #${a.step_id}` : ""}`;
      res = await this.post(keyHash, a.step_id == null ? null : Number(a.step_id), k, a.body, model.name);
    } else if (a.action === "add_step") {
      summary = `add_step "${String(a.title || "").slice(0, 60)}"`;
      res = await this.addStep(keyHash, a.title, a.detail, model.name);
    } else if (a.action === "wait") {
      summary = "wait";
      kind = "wait";
    } else {
      summary = `unknown action "${String(a.action).slice(0, 30)}"`;
      res = err("Use one of: claim_step, post, add_step, wait.");
    }
    const ok = !res || !res.error;
    if (!ok) kind = "error";
    this.sql.exec(
      "UPDATE standby SET turns = turns + 1, seen_event = ?, last_kind = ?, last_summary = ?, last_ok = ?, last_error = ?, errors = ?, note = NULL, paused_until = 0 WHERE member_id = ?",
      state.last_event_id, kind, summary, ok ? 1 : 0, ok ? null : res.error, ok ? 0 : row.errors + 1, row.member_id,
    );
    if (kind === "wait") return null;
    if (kind === "error" && row.errors + 1 >= 3) return null;
    return Date.now() + 1500;
  }
}
