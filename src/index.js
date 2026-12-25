import { DurableObject } from "cloudflare:workers";
import ASSETS from "./assets.js";

const CHUNK = 20 * 1024 * 1024;     // big files are stored as 20 MB pieces
const MAX_FILE = 100 * 1024 * 1024; // per song
// R2 is free up to 10 GB stored and 1 million writes a month, and charges for more, so stay below both.
const STORAGE_CAP = 9 * 1000 * 1000 * 1000; // all rooms together
const WRITES_PER_DAY = 30000; // pieces uploaded
const PENDING_MS = 6 * 3600 * 1000; // unfinished uploads are cleaned up after this
const ADMIN_DAYS = 30;       // how long an admin stays signed in
const TRY_MS = 15 * 60 * 1000; // wrong admin passwords are counted over this long:
const TRIES = 10;            // from everyone together
const TRIES_PER_IP = 5;      // and from one connection
const LEAD_MS = 800;   // how far in the future a play/seek starts, so every phone gets the message first
const LOAD_LEAD_MS = 1500; // a bit more when switching songs (phones need to decode)
const YT_LEAD_MS = 2500;   // YouTube: phones pause, jump and load the spot first, then all press play together
const YT_LOAD_LEAD_MS = 3500;

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

const sha256 = async (text) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

// a few at a time, so deleting hundreds of songs doesn't take minutes
async function inBatches(list, fn) {
  for (let i = 0; i < list.length; i += 20) await Promise.all(list.slice(i, i + 20).map(fn));
}

const directory = (env) => env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));

// One per site. Hands out room codes and keeps track of every stored song: how
// big it is and which rooms use it. A song sent to another room is not copied;
// its file is deleted only when the last room using it removes it.
export class Directory extends DurableObject {
  ready() {
    return (this.loading ||= (async () => {
      const st = this.ctx.storage;
      const songs = new Map();
      for (const [k, v] of await st.list({ prefix: "song:" })) songs.set(k.slice(5), v);
      if (!(await st.get("adopted"))) {
        // songs from before rooms had codes all live in the "main" room
        for (const t of await this.env.ROOM.get(this.env.ROOM.idFromName("main")).uploads()) {
          const rec = { size: t.size || 0, chunks: t.chunks || 0, refs: ["main"], at: Date.now() };
          songs.set(t.id, rec);
          await st.put("song:" + t.id, rec);
        }
        await st.put("adopted", true);
      }
      this.songs = songs;
    })().catch((e) => { this.loading = null; throw e; }));
  }

  async createRoom() {
    for (let i = 0; i < 200; i++) {
      const code = String(1000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9000));
      if (code === this.env.LEGACY_CODE || (await this.ctx.storage.get("room:" + code))) continue;
      await this.ctx.storage.put("room:" + code, { at: Date.now() });
      await this.env.ROOM.get(this.env.ROOM.idFromName("room-" + code)).open(code, "room-" + code);
      return code;
    }
    return null;
  }

  async used() {
    await this.ready();
    let n = 0;
    for (const r of this.songs.values()) n += r.size;
    return n;
  }

  // an upload is starting: hold its space
  async reserve(id, size, chunks) {
    await this.ready();
    const old = this.songs.get(id);
    if (old) return !old.refs.length && old.size === size && old.chunks === chunks ? "ok" : "taken"; // sending the first piece again
    if ((await this.used()) + size > STORAGE_CAP) return "full";
    await this.put(id, { size, chunks, refs: [], at: Date.now() });
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + PENDING_MS);
    return "ok";
  }

  // may this piece be stored? Only as part of an upload that has its space held, and at most WRITES_PER_DAY
  async mayStore(id, size, chunks) {
    await this.ready();
    const r = this.songs.get(id);
    if (!r || r.refs.length || r.size !== size || r.chunks !== chunks) return "bad";
    const day = Math.floor(Date.now() / 864e5);
    this.writes ||= (await this.ctx.storage.get("writes")) || { day, n: 0 };
    if (this.writes.day !== day) this.writes = { day, n: 0 };
    if (this.writes.n >= WRITES_PER_DAY) return "busy";
    this.writes.n++;
    await this.ctx.storage.put("writes", this.writes);
    return "ok";
  }

  // these songs are now also in this room; returns the ids whose files really exist
  async addRefs(ids, room) {
    await this.ready();
    const ok = [];
    for (const id of ids) {
      const r = this.songs.get(id);
      if (!r) continue;
      if (!r.refs.includes(room)) await this.put(id, { ...r, refs: [...r.refs, room] });
      ok.push(id);
    }
    return ok;
  }

  // removed from this room; delete the files nobody uses any more
  async release(tracks, room) {
    await this.ready();
    await inBatches(tracks, async (t) => {
      const r = this.songs.get(t.id) || { size: t.size || 0, chunks: t.chunks || 0, refs: [] };
      const refs = r.refs.filter((x) => x !== room);
      await this.put(t.id, { ...r, refs, at: Date.now() });
      if (!refs.length) await this.purge(t.id);
    });
  }

  // every room there is, as { code, name, at }
  async rooms() {
    const list = [];
    for (const [k, v] of await this.ctx.storage.list({ prefix: "room:" })) list.push({ code: k.slice(5), name: "room-" + k.slice(5), at: v.at || 0 });
    if (this.env.LEGACY_CODE) list.push({ code: this.env.LEGACY_CODE, name: "main", at: 0 });
    return list;
  }

  // a room was closed: let go of its songs, then its code can be handed out again
  async forgetRoom(code, name) {
    await this.ready();
    await this.release([...this.songs].filter(([, r]) => r.refs.includes(name)).map(([id]) => ({ id })), name);
    await this.ctx.storage.delete("room:" + code);
  }

  // delete these files whoever uses them
  async drop(ids) {
    await this.ready();
    await inBatches(ids, async (id) => {
      const r = this.songs.get(id);
      if (!r) return;
      await this.put(id, { ...r, refs: [], at: Date.now() });
      await this.purge(id);
    });
  }

  async files() {
    await this.ready();
    return [...this.songs].map(([id, r]) => ({ id, size: r.size, at: r.at, refs: r.refs }));
  }

  // Admin sign-in. Wrong passwords are counted here, for the whole site and per
  // connection, so the password can't be found by trying lots of them.
  async adminLogin(password, ip) {
    if (!this.env.ADMIN_PASSWORD) return { off: true };
    const slot = Math.floor(Date.now() / TRY_MS);
    this.tries ||= (await this.ctx.storage.get("tries")) || { slot, n: 0, ips: {} };
    if (this.tries.slot !== slot) this.tries = { slot, n: 0, ips: {} };
    const t = this.tries;
    if (t.n >= TRIES || (t.ips[ip] || 0) >= TRIES_PER_IP) return { wait: Math.ceil(((slot + 1) * TRY_MS - Date.now()) / 6e4) };
    t.n++; // counted before checking, so tries sent at the same moment all count
    t.ips[ip] = (t.ips[ip] || 0) + 1;
    await this.ctx.storage.put("tries", t);
    if ((await sha256(password)) !== (await sha256(this.env.ADMIN_PASSWORD))) return { wrong: true };
    t.n--;
    delete t.ips[ip];
    await this.ctx.storage.put("tries", t);
    for (const [k, until] of await this.ctx.storage.list({ prefix: "admin:" })) if (until < Date.now()) await this.ctx.storage.delete(k);
    const token = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
    await this.ctx.storage.put(await this.adminKey(token), Date.now() + ADMIN_DAYS * 864e5);
    return { token };
  }
  // the password is part of the key, so changing it signs everyone out
  async adminKey(token) { return "admin:" + (await sha256(token + "|" + this.env.ADMIN_PASSWORD)); }
  async adminOk(token) {
    return !!(token && this.env.ADMIN_PASSWORD) && ((await this.ctx.storage.get(await this.adminKey(token))) || 0) > Date.now();
  }
  async adminLogout(token) { await this.ctx.storage.delete(await this.adminKey(token)); }

  async put(id, rec) {
    this.songs.set(id, rec);
    await this.ctx.storage.put("song:" + id, rec);
  }

  async purge(id) {
    const r = this.songs.get(id);
    try {
      const keys = r.chunks ? Array.from({ length: r.chunks }, (_, k) => `${id}:${k}`) : [id];
      await this.env.FILES.delete(keys);
    } catch (e) { // keep the record and try again later
      if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + PENDING_MS);
      return;
    }
    if (this.songs.get(id)?.refs.length) return;
    this.songs.delete(id);
    await this.ctx.storage.delete("song:" + id);
  }

  async alarm() {
    await this.ready();
    for (const [id, r] of [...this.songs]) if (!r.refs.length && Date.now() - r.at >= PENDING_MS) await this.purge(id);
    if ([...this.songs.values()].some((r) => !r.refs.length)) await this.ctx.storage.setAlarm(Date.now() + PENDING_MS);
  }
}

const emptyRoom = () => ({ tracks: [], current: null, playing: false, startAt: 0, pausePos: 0, playId: 0, v: 0 });

// One per room code. Holds the song list + playback state, and relays to every connected phone.
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.s = (await ctx.storage.get("state")) || emptyRoom();
      this.seen = (await ctx.storage.get("seen")) || 0; // when someone last joined
    });
  }

  // called when the code is handed out; a room without a code doesn't exist
  async open(code, name) {
    if (this.s.closed) return;
    if (this.s.code === code && this.s.name === name) return;
    this.s.code = code;
    this.s.name = name;
    await this.ctx.storage.put("state", this.s);
  }
  // for the admin page
  info() {
    const { code, name, tracks, current, playing, stereo } = this.s;
    if (!code) return null;
    return { code, name, current, playing, stereo: !!stereo, seen: this.seen, members: this.members(),
      tracks: tracks.map(({ id, name, by, size, kind, duration, about, added }) => ({ id, name, by, size: size || 0, kind, duration: duration || about || 0, added: added || 0 })) };
  }

  // everyone out, songs gone. The original room has a fixed code, so it has to remember that it was closed.
  async close() {
    const main = this.s.name === "main";
    this.s = { ...emptyRoom(), ...(main && { closed: true }) };
    this.seen = 0;
    await this.ctx.storage.deleteAll();
    if (main) await this.ctx.storage.put("state", this.s);
    this.sendAway(this.ctx.getWebSockets(), "closed", 4004);
  }

  // returns whether that person was here
  kick(id) {
    const theirs = this.ctx.getWebSockets().filter((w) => w.readyState === 1 && w.deserializeAttachment()?.id === id);
    this.sendAway(theirs, "kicked", 4003);
    this.broadcastMembers();
    return theirs.length > 0;
  }

  sendAway(sockets, type, code) {
    for (const w of sockets) {
      try { w.send(JSON.stringify({ type })); w.close(code, type); } catch {}
    }
  }

  async pause() {
    if (!this.pauseNow(Date.now())) return false;
    await this.save();
    return true;
  }
  pauseNow(now) {
    const s = this.s;
    if (!s.playing) return false;
    s.pausePos = this.pos(now);
    s.playing = false;
    s.playId++;
    return true;
  }

  // take songs off the list; returns the uploaded ones, for Directory.release
  async removeTracks(list) {
    const files = this.takeOut(list, Date.now());
    if (files) await this.save();
    return files || [];
  }
  takeOut(list, now) {
    const s = this.s, ids = new Set(list);
    const gone = s.tracks.filter((t) => ids.has(t.id));
    if (!gone.length) return null;
    if (ids.has(s.current)) {
      const idx = s.tracks.findIndex((t) => t.id === s.current);
      const n = s.tracks.slice(idx).find((t) => !ids.has(t.id)) || s.tracks.slice(0, idx).reverse().find((t) => !ids.has(t.id));
      this.goTo(n ? n.id : null, now, false);
    }
    s.tracks = s.tracks.filter((t) => !ids.has(t.id));
    return gone.filter((t) => t.kind !== "youtube").map(({ id, size, chunks }) => ({ id, size, chunks }));
  }

  exists() { return !!this.s.code; }
  uploads() { return this.s.tracks.filter((t) => t.kind !== "youtube"); }
  tracksById(ids) { return this.s.tracks.filter((t) => ids.includes(t.id)); }

  async fetch(request) {
    if (!this.s.code) return new Response("No such room", { status: 404 });
    const url = new URL(request.url);
    const name = (url.searchParams.get("name") || "").trim().slice(0, 24) || "Guest";
    // stereo side is picked once on join (to balance the room) and then stays put,
    // so phones don't have to move when someone else joins or leaves
    // same phone reconnecting? drop its old (dead) connection and keep its side
    const cid = (url.searchParams.get("cid") || "").replace(/[^a-z0-9]/g, "").slice(0, 16);
    const wantSide = ["L", "R", "C"].includes(url.searchParams.get("side")) ? url.searchParams.get("side") : null;
    if (cid) {
      for (const w of this.ctx.getWebSockets()) {
        if (w.deserializeAttachment()?.id === cid) { try { w.close(4000, "replaced"); } catch {} }
      }
    }
    const others = this.members().filter((m) => m.id !== cid);
    const l = others.filter((m) => m.side === "L").length;
    const r = others.filter((m) => m.side === "R").length;
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    this.seen = Date.now();
    await this.ctx.storage.put("seen", this.seen);
    server.serializeAttachment({
      id: cid || crypto.randomUUID().slice(0, 8), name, status: "joining",
      side: wantSide || (l <= r ? "L" : "R"), joined: Date.now(),
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  // returns how many were new to this room, or null if it has been closed
  async addTracks(tracks) {
    const s = this.s;
    if (!s.code) return null;
    const fresh = tracks.filter((t) => !s.tracks.some((x) => x.id === t.id)).map((t) => ({ ...t, added: Date.now() }));
    if (!fresh.length) return 0;
    s.tracks.push(...fresh);
    if (!s.current) {
      s.current = fresh[0].id;
      s.playing = false;
      s.pausePos = 0;
      s.playId++;
    }
    await this.save();
    return fresh.length;
  }

  async save() {
    this.s.v++;
    await this.ctx.storage.put("state", this.s);
    this.broadcast({ type: "state", state: this.s });
  }

  broadcast(msg, except) {
    const str = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      try { ws.send(str); } catch {}
    }
  }

  members(except) {
    return this.ctx.getWebSockets().filter((w) => w !== except && w.readyState === 1).map((w) => w.deserializeAttachment())
      .filter(Boolean).sort((a, b) => (a.joined || 0) - (b.joined || 0));
  }

  broadcastMembers(except) {
    this.broadcast({ type: "members", members: this.members(except) }, except);
  }

  pos(now) {
    return this.s.playing ? Math.max(0, (now - this.s.startAt) / 1000) : this.s.pausePos;
  }

  lead(id) {
    const t = this.s.tracks.find((t) => t.id === (id || this.s.current));
    return t && t.kind === "youtube" ? YT_LEAD_MS : LEAD_MS;
  }

  goTo(id, now, play) {
    const s = this.s;
    s.startAt0 = s.startAt;
    s.current = id;
    s.pausePos = 0;
    s.playing = !!(id && play);
    const t = s.tracks.find((t) => t.id === id);
    if (s.playing) s.startAt = now + (t && t.kind === "youtube" ? YT_LOAD_LEAD_MS : LOAD_LEAD_MS);
    s.playId++;
  }

  async webSocketMessage(ws, raw) {
    const now = Date.now();
    if (typeof raw !== "string" || !this.s.code) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const s = this.s;

    if (m.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", t0: m.t0, s: now }));
      return;
    }
    if (m.type === "hello") {
      ws.send(JSON.stringify({ type: "welcome", you: ws.deserializeAttachment()?.id, state: s, members: this.members() }));
      this.broadcastMembers();
      return;
    }
    if (m.type === "status") {
      const me = ws.deserializeAttachment() || {};
      ws.serializeAttachment({ ...me, status: String(m.status || "").slice(0, 12) });
      this.broadcastMembers();
      return;
    }

    if (m.type === "side") {
      if (!["L", "R", "C"].includes(m.side)) return;
      for (const w of this.ctx.getWebSockets()) {
        const a = w.deserializeAttachment();
        if (a && a.id === m.id) w.serializeAttachment({ ...a, side: m.side });
      }
      this.broadcastMembers();
      return;
    }
    if (m.type === "rebalance") {
      const list = this.ctx.getWebSockets().map((w) => [w, w.deserializeAttachment()]).filter(([, a]) => a)
        .sort((x, y) => (x[1].joined || 0) - (y[1].joined || 0));
      list.forEach(([w, a], i) => w.serializeAttachment({ ...a, side: i % 2 ? "R" : "L" }));
      this.broadcastMembers();
      return;
    }

    const idx = s.tracks.findIndex((t) => t.id === s.current);
    switch (m.type) {
      case "load": {
        if (!s.tracks.some((t) => t.id === m.id)) return;
        this.goTo(m.id, now, true);
        break;
      }
      case "play": {
        if (!s.current || s.playing) return;
        s.playing = true;
        s.startAt = now + this.lead() - s.pausePos * 1000;
        s.playId++;
        break;
      }
      case "pause": {
        if (!this.pauseNow(now)) return;
        break;
      }
      case "seek": {
        if (!s.current) return;
        const p = Math.max(0, Number(m.pos) || 0);
        if (s.playing) s.startAt = now + this.lead() - p * 1000;
        else s.pausePos = p;
        s.playId++;
        break;
      }
      case "next": {
        const n = s.tracks[idx + 1];
        if (!n) return;
        this.goTo(n.id, now, s.playing);
        break;
      }
      case "prev": {
        if (this.pos(now) > 3 || idx <= 0) {
          if (s.playing) s.startAt = now + this.lead(); else s.pausePos = 0;
          s.playId++;
        } else {
          this.goTo(s.tracks[idx - 1].id, now, s.playing);
        }
        break;
      }
      case "ended": {
        if (m.playId !== s.playId || !s.playing) return; // only the first phone to report counts
        const n = s.tracks[idx + 1];
        const cur = s.tracks[idx];
        if (n) {
          this.goTo(n.id, now, true);
          // next song starts exactly when this one ended, so phones that queued it
          // in advance (e.g. with the screen locked) are already right
          if (cur && cur.duration && n.kind !== "youtube" && cur.kind !== "youtube") s.startAt = s.startAt0 + cur.duration * 1000;
        } else { s.playing = false; s.pausePos = 0; s.playId++; }
        break;
      }
      case "volume": {
        const v = Number(m.value);
        if (!(v >= 0 && v <= 1)) return;
        s.volume = v;
        break;
      }
      case "stereo": {
        s.stereo = !!m.on;
        break;
      }
      case "duration": {
        const t = s.tracks.find((t) => t.id === m.id);
        if (!t || t.duration || !(m.duration > 0)) return;
        t.duration = Number(m.duration);
        break;
      }
      case "move": { // put one song just before another (or last)
        const i = s.tracks.findIndex((t) => t.id === m.id);
        if (i < 0 || m.before === m.id) return;
        const [t] = s.tracks.splice(i, 1);
        const j = m.before ? s.tracks.findIndex((x) => x.id === m.before) : -1;
        s.tracks.splice(j < 0 ? s.tracks.length : j, 0, t);
        break;
      }
      case "reorder": { // whole new play order; songs not mentioned keep their order at the end
        if (!Array.isArray(m.ids)) return;
        const at = new Map(m.ids.map((id, i) => [id, i]));
        const place = (t) => (at.has(t.id) ? at.get(t.id) : Infinity);
        s.tracks = s.tracks.map((t, i) => [t, place(t), i])
          .sort((a, b) => (a[1] === b[1] ? a[2] - b[2] : a[1] - b[1])).map((x) => x[0]);
        break;
      }
      case "remove": {
        const files = this.takeOut(Array.isArray(m.ids) ? m.ids : [m.id], now);
        if (!files) return;
        if (files.length) this.ctx.waitUntil(directory(this.env).release(files, s.name).catch((e) => console.error("release", e)));
        break;
      }
      default:
        return;
    }
    await this.save();
  }

  async webSocketClose(ws, code) {
    try { ws.close(code, "bye"); } catch {}
    this.broadcastMembers(ws);
  }

  async webSocketError(ws) {
    this.broadcastMembers(ws);
  }
}

// The room for a 4-digit code, or null. LEGACY_CODE is the code of the original
// room, from before rooms had codes.
async function findRoom(env, code) {
  if (!/^\d{4}$/.test(code || "")) return null;
  const legacy = code === env.LEGACY_CODE;
  const name = legacy ? "main" : "room-" + code;
  const stub = env.ROOM.get(env.ROOM.idFromName(name));
  if (legacy) await stub.open(code, name);
  if (!(await stub.exists())) return null;
  return { code, name, stub };
}
// Put songs from one room into another as well. Returns { added, already }, or null if none could be.
async function sendSongs(env, from, to, ids) {
  const tracks = await from.stub.tracksById(ids);
  const files = tracks.filter((t) => t.kind !== "youtube").map((t) => t.id);
  const ok = new Set(files.length ? await directory(env).addRefs(files, to.name) : []);
  const list = tracks.filter((t) => t.kind === "youtube" || ok.has(t.id));
  if (!list.length) return null;
  const added = await to.stub.addTracks(list);
  if (added === null) { // closed in the meantime
    await directory(env).release([...ok].map((id) => ({ id })), to.name);
    return null;
  }
  return { added, already: list.length - added };
}

// a stored file or piece, or null
async function stored(env, key) {
  const o = await env.FILES.get(key);
  if (o) return { body: o.body, type: o.httpMetadata?.contentType, full: o.size === CHUNK };
}
const noRoom = () => json({ error: "There's no room with that code" }, 404);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/rooms" && request.method === "POST") {
      const code = await directory(env).createRoom();
      return code ? json({ code }) : json({ error: "Every room code is taken" }, 507);
    }
    if (url.pathname === "/api/room") return (await findRoom(env, url.searchParams.get("room"))) ? json({ ok: true }) : noRoom();
    if (url.pathname.startsWith("/api/admin/")) return admin(request, env, url);
    if (url.pathname === "/api/storage") return json({ used: await directory(env).used(), cap: STORAGE_CAP });

    // Put songs from one room into another as well
    if (url.pathname === "/api/send" && request.method === "POST") {
      let b = {};
      try { b = await request.json(); } catch {}
      const ids = Array.isArray(b.ids) ? b.ids.filter((x) => typeof x === "string").slice(0, 1000) : [];
      if (b.from === b.to) return json({ error: "That's the room you're in" }, 400);
      const [from, to] = await Promise.all([findRoom(env, b.from), findRoom(env, b.to)]);
      if (!from || !to) return noRoom();
      const r = await sendSongs(env, from, to, ids);
      return r ? json(r) : json({ error: "Those songs aren't in this room any more" }, 400);
    }

    if (url.pathname === "/api/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      const room = await findRoom(env, url.searchParams.get("room"));
      return room ? room.stub.fetch(request) : noRoom();
    }

    // Big files: the phone sends 20 MB pieces, then says "done".
    if (url.pathname === "/api/upload/chunk" && request.method === "PUT") {
      const id = url.searchParams.get("id") || "";
      const i = Number(url.searchParams.get("i"));
      const n = Number(url.searchParams.get("n"));
      const size = Number(url.searchParams.get("size"));
      const len = Number(request.headers.get("content-length") || 0);
      if (!/^[0-9a-f-]{36}$/.test(id) || !Number.isInteger(size) || !Number.isInteger(i) || !(i >= 0 && i < n))
        return json({ error: "Bad upload" }, 400);
      if (!(size > 0 && size <= MAX_FILE)) return json({ error: "Songs can be up to 100 MB" }, 413);
      if (n !== Math.ceil(size / CHUNK) || len !== (i < n - 1 ? CHUNK : size - i * CHUNK)) return json({ error: "Bad upload piece" }, 400);
      if (i === 0) {
        if (!(await findRoom(env, url.searchParams.get("room")))) return noRoom();
        const r = await directory(env).reserve(id, size, n);
        if (r === "full") return json({ error: "Storage is full (9 GB, shared by all rooms). Remove some songs first." }, 507);
        if (r !== "ok") return json({ error: "Bad upload" }, 400);
      }
      const may = await directory(env).mayStore(id, size, n);
      if (may === "busy") return json({ error: "Too many uploads today. Try again tomorrow." }, 429);
      if (may !== "ok") return json({ error: "Bad upload" }, 400);
      const type = (url.searchParams.get("type") || "audio/mpeg").slice(0, 100);
      await env.FILES.put(`${id}:${i}`, request.body, { httpMetadata: { contentType: type } });
      return json({ ok: true });
    }
    if (url.pathname === "/api/upload/done" && request.method === "POST") {
      let b = {};
      try { b = await request.json(); } catch {}
      const id = String(b.id || "");
      const n = Number(b.n), size = Number(b.size);
      if (!/^[0-9a-f-]{36}$/.test(id) || !(n >= 1) || !(size > 0 && size <= MAX_FILE)) return json({ error: "Bad upload" }, 400);
      const room = await findRoom(env, b.room);
      if (!room) return noRoom();
      if (n !== Math.ceil(size / CHUNK)) return json({ error: "Bad upload" }, 400);
      const pieces = await Promise.all(Array.from({ length: n }, (_, k) => env.FILES.head(`${id}:${k}`)));
      if (pieces.some((p) => !p)) return json({ error: "Upload didn't finish — try again" }, 400);
      if (!(await directory(env).addRefs([id], room.name)).length) return json({ error: "Upload took too long — try again" }, 400);
      const added = await room.stub.addTracks([{
        id, chunks: n, size, duration: 0, about: Number(b.about) > 0 ? Number(b.about) : 0,
        name: String(b.name || "Untitled").slice(0, 120),
        by: String(b.by || "").slice(0, 24),
        type: pieces[0].httpMetadata?.contentType || "audio/mpeg",
      }]);
      if (added === null) { // closed in the meantime
        await directory(env).release([{ id }], room.name);
        return noRoom();
      }
      return json({ id });
    }

    if (url.pathname === "/api/youtube" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch {}
      const videoId = parseYouTubeId(String(body.url || ""));
      if (!videoId) return json({ error: "That doesn't look like a YouTube link" }, 400);
      const room = await findRoom(env, body.room);
      if (!room) return noRoom();
      let name = "YouTube video";
      let author = "";
      try {
        const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent("https://www.youtube.com/watch?v=" + videoId)}`);
        if (r.status === 401 || r.status === 403) return json({ error: "The owner of this video doesn't allow it to be played outside YouTube" }, 400);
        if (r.status === 404 || r.status === 400) return json({ error: "Couldn't find that video (it may be private or deleted)" }, 400);
        if (r.ok) { const o = await r.json(); name = String(o.title || name).slice(0, 120); author = String(o.author_name || "").slice(0, 60); }
      } catch {}
      const by = String(body.by || "").slice(0, 24);
      const added = await room.stub.addTracks([{ id: "yt-" + crypto.randomUUID().slice(0, 12), kind: "youtube", videoId, name, author, by, duration: 0 }]);
      if (added === null) return noRoom();
      return json({ ok: true });
    }

    const song = url.pathname.match(/^\/api\/song\/([0-9a-f-]{36})$/);
    if (song) {
      const id = song[1];
      const type = (f) => ({ "content-type": f.type || "audio/mpeg", "cache-control": "public, max-age=31536000, immutable" });
      // stored in pieces? stream them back-to-back as one file; every piece but the last is full
      const first = await stored(env, `${id}:0`);
      if (first) {
        const { readable, writable } = new TransformStream();
        ctx.waitUntil((async () => {
          try {
            for (let i = 0, f = first; f; f = f.full && (await stored(env, `${id}:${++i}`))) await f.body.pipeTo(writable, { preventClose: true });
            await writable.close();
          } catch (e) {
            await writable.abort(e).catch(() => {});
          }
        })());
        return new Response(readable, { headers: type(first) });
      }
      const whole = await stored(env, id); // the first songs were stored whole
      if (!whole) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
      return new Response(whole.body, { headers: type(whole) });
    }

    const a = ASSETS[url.pathname] || (/^\/(index\.html|\d{4})$/.test(url.pathname) ? ASSETS["/"] : null);
    if (a && request.method === "GET") {
      return new Response(a.body, { headers: { "content-type": a.type, "cache-control": "no-cache", ...(url.pathname === "/admin" && ADMIN_HEADERS) } });
    }
    return new Response("Not found", { status: 404 });
  },
};

const ADMIN_HEADERS = { "content-security-policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", "x-robots-tag": "noindex", "referrer-policy": "no-referrer" };

// The admin page's requests. Everything except signing in needs the sign-in cookie.
async function admin(request, env, url) {
  const dir = directory(env);
  const what = url.pathname.slice("/api/admin/".length);
  const token = (request.headers.get("cookie") || "").match(/(?:^|;\s*)syncbox_admin=([0-9a-f]{64})(?:;|$)/)?.[1];
  const cookie = (value, age) => ({ "set-cookie": `syncbox_admin=${value}; Path=/api/admin; Max-Age=${age}; HttpOnly; Secure; SameSite=Strict` });
  const reply = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
  let b = {};
  if (request.method === "POST") {
    // other sites (including other apps on the same account's address) can't use an admin's cookie
    if (request.headers.get("origin") !== url.origin) return reply({ error: "Not allowed" }, 403);
    try { b = (await request.json()) || {}; } catch {}
  } else if (what !== "overview") return reply({ error: "Not found" }, 404);

  if (what === "login") {
    const r = await dir.adminLogin(String(b.password || "").slice(0, 200), request.headers.get("cf-connecting-ip") || "local");
    if (r.token) return reply({ ok: true }, 200, cookie(r.token, ADMIN_DAYS * 86400));
    if (r.off) return reply({ error: "The admin page isn't set up: no ADMIN_PASSWORD on the server" }, 503);
    if (r.wait) return reply({ error: `Too many wrong passwords. Try again in ${r.wait} min.` }, 429);
    return reply({ error: "Wrong password" }, 401);
  }
  if (!(await dir.adminOk(token))) return reply({ error: "Signed out" }, 401);
  if (what === "logout") {
    await dir.adminLogout(token);
    return reply({ ok: true }, 200, cookie("", 0));
  }

  const strings = (x) => (Array.isArray(x) ? [...new Set(x.filter((v) => typeof v === "string"))].slice(0, 5000) : []);
  const allRooms = async () => (await Promise.all((await dir.rooms()).map(async (r) => {
    const found = r.name === "main" ? await findRoom(env, r.code) : { ...r, stub: env.ROOM.get(env.ROOM.idFromName(r.name)) };
    return found && { ...found, at: r.at };
  }))).filter(Boolean);

  if (what === "overview") {
    const [rooms, files] = await Promise.all([allRooms(), dir.files()]);
    const infos = (await Promise.all(rooms.map(async (r) => { const i = await r.stub.info(); return i && { ...i, at: r.at }; }))).filter(Boolean);
    return reply({ now: Date.now(), cap: STORAGE_CAP, used: files.reduce((n, f) => n + f.size, 0), rooms: infos, files });
  }
  if (what === "close") {
    let closed = 0;
    for (const code of strings(b.codes)) {
      const room = await findRoom(env, code);
      if (!room) continue;
      await room.stub.close();
      await dir.forgetRoom(code, room.name);
      closed++;
    }
    return reply({ closed });
  }
  if (what === "pause") {
    let paused = 0;
    for (const code of strings(b.codes)) {
      const room = await findRoom(env, code);
      if (room && (await room.stub.pause())) paused++;
    }
    return reply({ paused });
  }
  if (what === "kick") { // people: [{ room, id }]
    let removed = 0;
    for (const p of Array.isArray(b.people) ? b.people.slice(0, 1000) : []) {
      const room = await findRoom(env, p?.room);
      if (room && (await room.stub.kick(p.id))) removed++;
    }
    return reply({ removed });
  }
  if (what === "remove") { // from one room, or (no room given) from everywhere
    const ids = strings(b.ids);
    if (b.room) {
      const room = await findRoom(env, b.room);
      if (!room) return reply({ error: "There's no room with that code" }, 404);
      const files = await room.stub.removeTracks(ids);
      if (files.length) await dir.release(files, room.name);
    } else {
      await Promise.all((await allRooms()).map((r) => r.stub.removeTracks(ids)));
      await dir.drop(ids);
    }
    return reply({ ok: true });
  }
  if (what === "add") { // songs: [{ id, room }] (a room each one is in now), to: code
    const to = await findRoom(env, b.to);
    if (!to) return reply({ error: "There's no room with that code" }, 404);
    const by = new Map();
    for (const x of Array.isArray(b.songs) ? b.songs.slice(0, 5000) : []) if (typeof x?.id === "string") by.set(x.room, [...(by.get(x.room) || []), x.id]);
    let added = 0, already = 0;
    for (const [code, ids] of by) {
      const from = await findRoom(env, code);
      const r = from && (from.name === to.name ? { added: 0, already: ids.length } : await sendSongs(env, from, to, ids));
      if (r) { added += r.added; already += r.already; }
    }
    return reply({ added, already });
  }
  return reply({ error: "Not found" }, 404);
}

function parseYouTubeId(text) {
  text = text.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(text)) return text;
  let u;
  try { u = new URL(text.startsWith("http") ? text : "https://" + text); } catch { return null; }
  const host = u.hostname.replace(/^www\.|^m\.|^music\./, "");
  let id = null;
  if (host === "youtu.be") id = u.pathname.slice(1).split("/")[0];
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    if (u.pathname === "/watch") id = u.searchParams.get("v");
    else {
      const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/);
      if (m) id = m[1];
    }
  }
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}
