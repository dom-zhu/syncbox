import { DurableObject } from "cloudflare:workers";
import ASSETS from "./assets.js";

const MAX_BYTES = 25 * 1024 * 1024; // KV value limit (old single-piece uploads)
const CHUNK = 20 * 1024 * 1024;     // big files are stored as 20 MB pieces
const MAX_FILE = 100 * 1024 * 1024; // per song
const ROOM_CAP = 950 * 1000 * 1000; // free KV storage is 1 GB in total
const LEAD_MS = 800;   // how far in the future a play/seek starts, so every phone gets the message first
const LOAD_LEAD_MS = 1500; // a bit more when switching songs (phones need to decode)
const YT_LEAD_MS = 2500;   // YouTube: phones pause, jump and load the spot first, then all press play together
const YT_LOAD_LEAD_MS = 3500;

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

// One shared room. Holds the song list + playback state, and relays to every connected phone.
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.s = (await ctx.storage.get("state")) || {
        tracks: [], current: null, playing: false, startAt: 0, pausePos: 0, playId: 0, v: 0,
      };
    });
  }

  async fetch(request) {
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
    server.serializeAttachment({
      id: cid || crypto.randomUUID().slice(0, 8), name, status: "joining",
      side: wantSide || (l <= r ? "L" : "R"), joined: Date.now(),
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  storageUsed() {
    return this.s.tracks.reduce((a, t) => a + (t.size || 0), 0);
  }

  async addTrack(track) {
    this.s.tracks.push(track);
    if (!this.s.current) {
      this.s.current = track.id;
      this.s.playing = false;
      this.s.pausePos = 0;
      this.s.playId++;
    }
    await this.save();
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
    if (typeof raw !== "string") return;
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
        if (!s.playing) return;
        s.pausePos = this.pos(now);
        s.playing = false;
        s.playId++;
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
      case "remove": {
        const i = s.tracks.findIndex((t) => t.id === m.id);
        if (i < 0) return;
        const [gone] = s.tracks.splice(i, 1);
        if (s.current === m.id) {
          const n = s.tracks[i] || s.tracks[i - 1] || null;
          this.goTo(n ? n.id : null, now, false);
        }
        if (gone.kind !== "youtube") {
          this.ctx.waitUntil((async () => {
            if (gone.chunks) for (let k = 0; k < gone.chunks; k++) await this.env.SONGS.delete(`${gone.id}:${k}`).catch(() => {});
            else await this.env.SONGS.delete(gone.id).catch(() => {});
          })());
        }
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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const room = env.ROOM.get(env.ROOM.idFromName("main"));

    if (url.pathname === "/api/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      return room.fetch(request);
    }

    // Big files: the phone sends 20 MB pieces, then says "done".
    if (url.pathname === "/api/upload/chunk" && request.method === "PUT") {
      const id = url.searchParams.get("id") || "";
      const i = Number(url.searchParams.get("i"));
      const n = Number(url.searchParams.get("n"));
      const size = Number(url.searchParams.get("size"));
      const len = Number(request.headers.get("content-length") || 0);
      if (!/^[0-9a-f-]{36}$/.test(id) || !(n >= 1 && n <= Math.ceil(MAX_FILE / CHUNK)) || !(i >= 0 && i < n) || !Number.isInteger(i))
        return json({ error: "Bad upload" }, 400);
      if (!(size > 0 && size <= MAX_FILE)) return json({ error: "Songs can be up to 100 MB" }, 413);
      if (!(len > 0 && len <= CHUNK)) return json({ error: "Bad upload piece" }, 400);
      if (i === 0 && (await room.storageUsed()) + size > ROOM_CAP)
        return json({ error: "The room's storage is full (1 GB free limit). Remove some songs first." }, 507);
      const type = (url.searchParams.get("type") || "audio/mpeg").slice(0, 100);
      await env.SONGS.put(`${id}:${i}`, request.body, { metadata: { type, n, size } });
      return json({ ok: true });
    }
    if (url.pathname === "/api/upload/done" && request.method === "POST") {
      let b = {};
      try { b = await request.json(); } catch {}
      const id = String(b.id || "");
      const n = Number(b.n), size = Number(b.size);
      if (!/^[0-9a-f-]{36}$/.test(id) || !(n >= 1) || !(size > 0 && size <= MAX_FILE)) return json({ error: "Bad upload" }, 400);
      const last = await env.SONGS.getWithMetadata(`${id}:${n - 1}`, { type: "stream" });
      if (!last.value) return json({ error: "Upload didn't finish — try again" }, 400);
      last.value.cancel().catch(() => {});
      await room.addTrack({
        id, chunks: n, size, duration: 0,
        name: String(b.name || "Untitled").slice(0, 120),
        by: String(b.by || "").slice(0, 24),
        type: (last.metadata && last.metadata.type) || "audio/mpeg",
      });
      return json({ id });
    }

    if (url.pathname === "/api/upload" && request.method === "POST") {
      const len = Number(request.headers.get("content-length") || 0);
      if (len > MAX_BYTES) return json({ error: "File is over 25 MB" }, 413);
      const buf = await request.arrayBuffer();
      if (!buf.byteLength) return json({ error: "Empty file" }, 400);
      if (buf.byteLength > MAX_BYTES) return json({ error: "File is over 25 MB" }, 413);
      const id = crypto.randomUUID();
      const type = (request.headers.get("content-type") || "audio/mpeg").slice(0, 100);
      const name = (url.searchParams.get("name") || "Untitled").slice(0, 120);
      const by = (url.searchParams.get("by") || "").slice(0, 24);
      await env.SONGS.put(id, buf, { metadata: { type, name } });
      await room.addTrack({ id, name, by, size: buf.byteLength, type, duration: 0 });
      return json({ id });
    }

    if (url.pathname === "/api/youtube" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch {}
      const videoId = parseYouTubeId(String(body.url || ""));
      if (!videoId) return json({ error: "That doesn't look like a YouTube link" }, 400);
      let name = "YouTube video";
      let author = "";
      try {
        const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent("https://www.youtube.com/watch?v=" + videoId)}`);
        if (r.status === 401 || r.status === 403) return json({ error: "The owner of this video doesn't allow it to be played outside YouTube" }, 400);
        if (r.status === 404 || r.status === 400) return json({ error: "Couldn't find that video (it may be private or deleted)" }, 400);
        if (r.ok) { const o = await r.json(); name = String(o.title || name).slice(0, 120); author = String(o.author_name || "").slice(0, 60); }
      } catch {}
      const by = String(body.by || "").slice(0, 24);
      await room.addTrack({ id: "yt-" + crypto.randomUUID().slice(0, 12), kind: "youtube", videoId, name, author, by, duration: 0 });
      return json({ ok: true });
    }

    const song = url.pathname.match(/^\/api\/song\/([0-9a-f-]{36})$/);
    if (song) {
      const id = song[1];
      // stored in pieces? stream them back-to-back as one file
      const first = await env.SONGS.getWithMetadata(`${id}:0`, { type: "stream" });
      if (first.value) {
        const meta = first.metadata || {};
        const n = meta.n || 1;
        const { readable, writable } = new TransformStream();
        ctx.waitUntil((async () => {
          try {
            await first.value.pipeTo(writable, { preventClose: true });
            for (let i = 1; i < n; i++) {
              const v = await env.SONGS.get(`${id}:${i}`, { type: "stream" });
              if (!v) throw new Error("missing piece " + i);
              await v.pipeTo(writable, { preventClose: true });
            }
            await writable.close();
          } catch (e) {
            await writable.abort(e).catch(() => {});
          }
        })());
        const headers = { "content-type": meta.type || "audio/mpeg", "cache-control": "public, max-age=31536000, immutable" };
        if (meta.size) headers["content-length"] = String(meta.size);
        return new Response(readable, { headers });
      }
      const r = await env.SONGS.getWithMetadata(id, { type: "stream" });
      if (!r.value) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
      return new Response(r.value, {
        headers: {
          "content-type": r.metadata?.type || "audio/mpeg",
          "cache-control": "public, max-age=31536000, immutable",
        },
      });
    }

    const a = ASSETS[url.pathname] || (url.pathname === "/index.html" ? ASSETS["/"] : null);
    if (a && request.method === "GET") {
      return new Response(a.body, { headers: { "content-type": a.type, "cache-control": "no-cache" } });
    }
    return new Response("Not found", { status: 404 });
  },
};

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
