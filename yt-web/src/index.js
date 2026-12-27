// YT Grab: search YouTube (or paste a link), get a download link.
//
// The Worker never downloads a video for itself: TorBox Web Downloads fetches it
// on TorBox's servers, the Worker polls TorBox's live item endpoint and hands
// the browser a download link (and a same-origin attachment proxy so iPhone /
// desktop browsers actually save the file).
//
// Auth: PIN set as the Worker secret PIN (checked server-side). A correct PIN
// sets a 1-year HttpOnly cookie so the page/API stay signed in, including as an
// iPhone home-screen app. Wrong PINs are rate-limited per IP by a Durable Object.
//
// Routes:
//   GET    /                      the page (lock screen until signed in)
//   GET    /manifest.webmanifest  PWA manifest, /icon-180.png /icon-192.png /icon-512.png
//   GET    /api/session           { authed }
//   POST   /api/login  { pin }    sets the cookie
//   POST   /api/logout            clears it
//   GET    /api/search?q=         YouTube search (scraped results page)
//   GET    /api/meta?id=          exact upload date + view count (YouTube watch page)
//   GET    /api/recent            last 3 finished downloads with fresh links
//   GET    /api/file/<id>         streaming attachment proxy (Content-Disposition)
//   POST   /api/jobs   { url }    { id, cached }
//   GET    /api/jobs/<id>         status, or { status: "ready", url, filename, size, ... }
//   DELETE /api/jobs/<id>         remove the download from TorBox (and from recent)

import { DurableObject } from "cloudflare:workers";
import { ICONS } from "./icons.js";

const TB_BASE = "https://api.torbox.app/v1/api";
const COOKIE = "ytgrab";
const YEAR = 31536000;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";

const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

const html = (body, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });

const sha256 = async (text) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

// accept watch/shorts/live/embed/youtu.be links or a bare 11-char id
function parseYouTube(text) {
  text = String(text || "").trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(text)) return { id: text, url: "https://www.youtube.com/watch?v=" + text };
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
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  return { id, url: "https://www.youtube.com/watch?v=" + id };
}

function contentType(filename) {
  return "application/octet-stream";
}

function contentDisposition(name) {
  const ascii = String(name).replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// ---- PIN auth ---------------------------------------------------------------

const cookieValue = (env) => sha256("ytgrab|" + (env.PIN || ""));

async function authed(request, env) {
  if (!env.PIN) return false;
  const m = (request.headers.get("cookie") || "").match(/(?:^|;\s*)ytgrab=([0-9a-f]{64})(?:;|$)/);
  if (!m) return false;
  const want = await cookieValue(env);
  return (await sha256(m[1])) === (await sha256(want));
}

const cookie = (value, age) => `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;

// Signed download links: Safari (when opened from the home-screen app) and
// external downloader apps don't share the PWA cookie, so /api/file/<id> also
// accepts an expiring HMAC signature in the query string.
const DL_TTL = 7 * 864e5;
async function dlSig(env, id, exp) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("ytgrab-dl|" + (env.PIN || "")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(id + "|" + exp));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function downloadPath(env, id) {
  const exp = Date.now() + DL_TTL;
  return `/api/file/${id}?e=${exp}&s=${await dlSig(env, id, exp)}`;
}
async function verifyDownload(env, url, id) {
  const exp = Number(url.searchParams.get("e") || 0);
  const sig = String(url.searchParams.get("s") || "");
  if (!Number.isFinite(exp) || exp < Date.now() || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const want = await dlSig(env, id, exp);
  return (await sha256(sig)) === (await sha256(want));
}

// Counts wrong PIN attempts: 10 per IP and 100 in total per 15 minutes, so the
// 6-digit PIN can't just be tried until it hits.
export class Guard extends DurableObject {
  async attempt(ip) {
    const now = Date.now(), win = 15 * 60 * 1000, slot = Math.floor(now / win);
    let s = (await this.ctx.storage.get("t")) || { slot, n: 0, ips: {} };
    if (s.slot !== slot) s = { slot, n: 0, ips: {} };
    if (s.n >= 100 || (s.ips[ip] || 0) >= 10) return { wait: Math.ceil(((slot + 1) * win - now) / 60000) };
    s.n++;
    s.ips[ip] = (s.ips[ip] || 0) + 1;
    await this.ctx.storage.put("t", s);
    return {};
  }
  async ok(ip) {
    const now = Date.now(), win = 15 * 60 * 1000, slot = Math.floor(now / win);
    const s = await this.ctx.storage.get("t");
    if (!s || s.slot !== slot) return;
    delete s.ips[ip];
    await this.ctx.storage.put("t", s);
  }
}

// Remembers the last 3 finished downloads and small caches.
export class Vault extends DurableObject {
  async remember(entry) {
    const recent = (await this.ctx.storage.get("recent")) || [];
    const next = [entry, ...recent.filter((e) => e && e.id !== entry.id)].slice(0, 3);
    await this.ctx.storage.put("recent", next);
    return next;
  }
  async forget(id) {
    const recent = (await this.ctx.storage.get("recent")) || [];
    await this.ctx.storage.put("recent", recent.filter((e) => e && e.id !== id));
    const p = (await this.ctx.storage.get("pending")) || {};
    if (p[id]) { delete p[id]; await this.ctx.storage.put("pending", p); }
  }
  async list() { return (await this.ctx.storage.get("recent")) || []; }
  async pendingSet(id, meta) {
    const p = (await this.ctx.storage.get("pending")) || {};
    p[id] = meta;
    const ids = Object.keys(p);
    if (ids.length > 20) {
      ids.sort((a, b) => (p[a].at || 0) - (p[b].at || 0));
      for (const k of ids.slice(0, ids.length - 20)) delete p[k];
    }
    await this.ctx.storage.put("pending", p);
  }
  async pendingGet(id) {
    const p = (await this.ctx.storage.get("pending")) || {};
    return p[id] || null;
  }
  async pendingDel(id) {
    const p = (await this.ctx.storage.get("pending")) || {};
    if (p[id]) { delete p[id]; await this.ctx.storage.put("pending", p); }
  }
  async metaGet(id) {
    const v = await this.ctx.storage.get("m:" + id);
    return v && Date.now() - (v.t || 0) < 7 * 864e5 ? v.m : null;
  }
  async metaPut(id, m) { await this.ctx.storage.put("m:" + id, { t: Date.now(), m }); }
  async visitorGet() {
    const v = await this.ctx.storage.get("visitor");
    return v && Date.now() - (v.t || 0) < 12 * 3600 * 1000 ? v.v : "";
  }
  async visitorPut(v) { await this.ctx.storage.put("visitor", { t: Date.now(), v }); }
}

const vaultStub = (env) => (env.VAULT ? env.VAULT.get(env.VAULT.idFromName("main")) : null);

// ---- TorBox -----------------------------------------------------------------

async function tb(token, path, opts = {}) {
  const r = await fetch(TB_BASE + path, {
    ...opts,
    headers: { authorization: "Bearer " + token, ...(opts.headers || {}) },
    signal: AbortSignal.timeout(30000),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.success === false) {
    const err = new Error(String(d.detail || d.error || "TorBox HTTP " + r.status).slice(0, 300));
    err.http = r.status;
    throw err;
  }
  return d;
}

async function torboxLink(token, webdlId, fileId) {
  const d = await tb(token, `/webdl/requestdl?token=${encodeURIComponent(token)}&web_id=${webdlId}&file_id=${fileId}`);
  const link = typeof d.data === "string" ? d.data : d.data?.url;
  if (!link) throw new Error("TorBox returned no download link");
  return link;
}

// Short-lived cache of TorBox file metadata + CDN link so multi-range requests
// (browser download manager, client-side conversion) don't re-ask TorBox for
// every chunk. Links are valid 3h; refresh after 60 min.
const linkCache = new Map();
async function resolveFileLink(token, id, fresh = false) {
  const hit = !fresh && linkCache.get(id);
  if (hit && Date.now() - hit.at < 60 * 60 * 1000) return hit;
  const d = await tb(token, `/webdl/myitem?id=${id}&bypass_cache=true&files=true`);
  const item = d.data;
  const files = item?.files || [];
  const file = files.find((f) => /^(video|audio)\//.test(f.mimetype || "")) || files[0];
  if (!file) {
    const err = new Error("TorBox has no file for this download");
    err.status = 404;
    throw err;
  }
  const link = await torboxLink(token, id, file.id);
  const rec = { at: Date.now(), name: file.short_name || file.name || item?.name || "video-" + id + ".webm", link };
  linkCache.set(id, rec);
  if (linkCache.size > 200) linkCache.delete(linkCache.keys().next().value);
  return rec;
}

// ---- YouTube -----------------------------------------------------------------
// Search scrapes the public results page and regex-reads the videoRenderer
// entries. (Parsing the whole 1 MB ytInitialData JSON would burn free-tier CPU.)
async function searchYouTube(q) {
  const u = "https://www.youtube.com/results?" + new URLSearchParams({ search_query: q, hl: "en", gl: "US", sp: "EgIQAQ%3D%3D" });
  const r = await fetch(u, {
    headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error("YouTube search returned HTTP " + r.status);
  const page = await r.text();
  const out = [], seen = new Set();
  const dec = (s) => { try { return JSON.parse('"' + s + '"'); } catch { return s; } };
  const re = /"videoRenderer":\{"videoId":"([A-Za-z0-9_-]{11})"/g;
  let m;
  while ((m = re.exec(page)) && out.length < 12) {
    const id = m[1];
    if (seen.has(id)) continue;
    seen.add(id);
    const chunk = page.slice(m.index, m.index + 8000);
    const grab = (r2) => { const x = chunk.match(r2); return x ? dec(x[1]) : ""; };
    out.push({
      id,
      title: grab(/"title":\{"runs":\[\{"text":"((?:[^"\\]|\\.)*)"/) || grab(/"title":\{"simpleText":"((?:[^"\\]|\\.)*)"/),
      author: grab(/"ownerText":\{"runs":\[\{"text":"((?:[^"\\]|\\.)*)"/),
      duration: grab(/"lengthText":\{[\s\S]{0,200}?"simpleText":"([^"]+)"/),
      views: grab(/"viewCountText":\{"simpleText":"([^"]+)"/),
      published: grab(/"publishedTimeText":\{"simpleText":"([^"]+)"/),
    });
  }
  return { results: out, visitor: extractVisitor(page) };
}

// Exact upload date and view count. Datacenter IPs get a "confirm you're not a
// bot" page on /watch, but YouTube's innertube player API accepts a visitorData
// token (found on any YouTube page) and then returns the microformat block with
// publishDate/uploadDate and viewCount even when playback is marked unavailable.
const INNERTUBE_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";
const INNERTUBE_MWEB_VERSION = "2.20261222.00.00";
let visitorMem = "";
let visitorInFlight = null;

function extractVisitor(page) {
  const m = String(page || "").match(/"visitorData":"((?:[^"\\]|\\.)*)"/);
  if (!m) return "";
  try { return JSON.parse('"' + m[1] + '"'); } catch { return m[1]; }
}

async function saveVisitor(env, v) {
  if (!v) return;
  visitorMem = v;
  try { await vaultStub(env)?.visitorPut(v); } catch {}
}

async function freshVisitor(env) {
  const r = await fetch("https://www.youtube.com/?hl=en&gl=US", {
    headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" },
    signal: AbortSignal.timeout(15000),
  });
  const v = extractVisitor(await r.text());
  if (v) await saveVisitor(env, v);
  return v;
}

async function getVisitor(env) {
  if (visitorMem) return visitorMem;
  try { const v = await vaultStub(env)?.visitorGet(); if (v) { visitorMem = v; return v; } } catch {}
  if (!visitorInFlight) {
    visitorInFlight = freshVisitor(env).finally(() => { visitorInFlight = null; });
  }
  return await visitorInFlight;
}

function toIsoDate(s) {
  s = String(s || "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  if (!s) return "";
  const d = new Date(s);
  return isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

async function videoMeta(env, id) {
  const errors = [];
  // 1) innertube "next" (the watch-page data endpoint): gives publishDate and
  //    view count and is not behind the player endpoint's bot gate.
  const ytNext = async (visitor) => {
    const client = { clientName: "WEB", clientVersion: INNERTUBE_MWEB_VERSION, hl: "en", gl: "US" };
    if (visitor) client.visitorData = visitor;
    const r = await fetch("https://www.youtube.com/youtubei/v1/next?key=" + INNERTUBE_KEY + "&prettyPrint=false", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": UA, ...(visitor ? { "x-goog-visitor-id": visitor } : {}) },
      body: JSON.stringify({ context: { client }, videoId: id }),
      signal: AbortSignal.timeout(12000),
    });
    const t = await r.text();
    const pick = (re) => { const m = t.match(re); return m ? m[1] : ""; };
    const raw = pick(/"publishDate":\{"simpleText":"([^"]+)"/) || pick(/"dateText":\{"simpleText":"([^"]+)"/) || pick(/"publishDate":"([^"]+)"/);
    const views = pick(/"viewCount":"(\d+)"/) || pick(/"viewCount":\{"simpleText":"([\d,]+)/) || pick(/"views":\{"simpleText":"([\d,]+)/);
    if (raw || views) {
      return { uploadDate: toIsoDate(raw), views: views.replace(/[^\d]/g, "") };
    }
    throw new Error("next " + r.status + " " + (t.match(/"status":"([A-Z_]+)"/) || [])[1]);
  };
  const innertube = async (visitor) => {
    const client = { clientName: "MWEB", clientVersion: INNERTUBE_MWEB_VERSION, hl: "en", gl: "US" };
    if (visitor) client.visitorData = visitor;
    const r = await fetch("https://www.youtube.com/youtubei/v1/player?key=" + INNERTUBE_KEY + "&prettyPrint=false", {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": UA, ...(visitor ? { "x-goog-visitor-id": visitor } : {}) },
      body: JSON.stringify({ context: { client }, videoId: id, contentCheckOk: true, racyCheckOk: true }),
      signal: AbortSignal.timeout(12000),
    });
    const data = await r.json().catch(() => ({}));
    const mf = data?.microformat?.playerMicroformatRenderer || {};
    const raw = String(mf.uploadDate || mf.publishDate || "");
    const views = String(data?.videoDetails?.viewCount || "");
    if (raw || views) {
      return {
        uploadDate: /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : "",
        views: /^\d+$/.test(views) ? views : "",
      };
    }
    throw new Error("innertube " + r.status + " " + (data?.playabilityStatus?.status || "empty"));
  };
  const visitor = await getVisitor(env).catch(() => "");
  try { return await ytNext(visitor); } catch (e) { errors.push(e.message); }
  try { return await innertube(visitor); } catch (e) { errors.push(e.message); }
  try {
    visitorMem = "";
    const v2 = await freshVisitor(env);
    try { return await ytNext(v2); } catch (e) { errors.push(e.message); }
    try { return await innertube(v2); } catch (e) { errors.push(e.message); }
  } catch (e) { errors.push(e.message); }
  try {
    const r = await fetch("https://www.youtube.com/watch?v=" + id + "&hl=en&gl=US&bpctr=9999999999&has_verified=1", {
      headers: {
        "user-agent": UA,
        "accept-language": "en-US,en;q=0.9",
        "cookie": "CONSENT=YES+cb.20210328-17-p0.en+FX+123; SOCS=CAI",
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) throw new Error("YouTube returned HTTP " + r.status);
    const h = await r.text();
    const pick = (re) => { const m = h.match(re); return m ? m[1] : ""; };
    const raw = pick(/"uploadDate":"([^"]+)"/) || pick(/"publishDate":"([^"]+)"/) || pick(/itemprop="datePublished"\s+content="([^"]+)"/);
    const views = pick(/"viewCount":"(\d+)"/);
    if (raw || views) {
      return { uploadDate: /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : "", views };
    }
    errors.push("watch " + pick(/"status":"([A-Z_]+)"/));
  } catch (e) {
    errors.push("watch " + e.message);
  }
  throw new Error(errors.join("; "));
}

async function videoMetaCached(env, id) {
  const v = vaultStub(env);
  if (v) { try { const hit = await v.metaGet(id); if (hit && hit.uploadDate) return hit; } catch {} }
  const m = await videoMeta(env, id);
  if (v) { try { await v.metaPut(id, m); } catch {} }
  return m;
}

function cleanMeta(m, fallbackVideoId) {
  m = m && typeof m === "object" ? m : {};
  const str = (v, max = 200) => (typeof v === "string" ? v.slice(0, max) : "");
  const digits = (v) => String(v ?? "").replace(/[^\d]/g, "").slice(0, 15);
  let uploadDate = str(m.uploadDate, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(uploadDate)) uploadDate = "";
  return {
    videoId: /^[A-Za-z0-9_-]{11}$/.test(m.videoId || "") ? m.videoId : fallbackVideoId,
    title: str(m.title),
    author: str(m.author, 100),
    duration: str(m.duration, 16),
    views: digits(m.views),
    published: str(m.published, 24),
    uploadDate,
  };
}

const MANIFEST = JSON.stringify({
  name: "YT Grab", short_name: "YT Grab",
  start_url: "/", scope: "/", display: "standalone",
  background_color: "#101114", theme_color: "#101114",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
  ],
});

function iconResponse(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    // ---- static / page ----
    if (method === "GET" && path === "/") return html(PAGE);
    if (method === "GET" && path === "/manifest.webmanifest") {
      return new Response(MANIFEST, { headers: { "content-type": "application/manifest+json", "cache-control": "public, max-age=3600" } });
    }
    if (method === "GET" && /^\/icon-(180|192|512)\.png$/.test(path)) {
      return iconResponse(ICONS[path.slice(6, -4)]);
    }

    // ---- auth (server-side) ----
    if (path === "/api/session" && method === "GET") {
      return json({ authed: await authed(request, env), pinSet: !!env.PIN });
    }
    if (path === "/api/login" && method === "POST") {
      if (!env.PIN) return json({ error: "No PIN is set on the server yet" }, 503);
      let b = {};
      try { b = (await request.json()) || {}; } catch {}
      const ip = request.headers.get("cf-connecting-ip") || "local";
      const guard = env.GUARD?.get(env.GUARD.idFromName("guard"));
      let lim = {};
      try { if (guard) lim = await guard.attempt(ip); } catch {}
      if (lim.wait) return json({ error: "Too many wrong PINs. Try again in " + lim.wait + " min." }, 429);
      const given = String(b.pin ?? "").slice(0, 64);
      if ((await sha256(given)) !== (await sha256(String(env.PIN)))) return json({ error: "Wrong PIN" }, 401);
      try { if (guard) await guard.ok(ip); } catch {}
      const tok = await cookieValue(env);
      return json({ ok: true }, 200, { "set-cookie": cookie(tok, YEAR) });
    }
    if (path === "/api/logout" && method === "POST") {
      return json({ ok: true }, 200, { "set-cookie": cookie("", 0) });
    }

    // ---- everything under /api needs the cookie (except signed file links) ----
    if (!path.startsWith("/api/")) return new Response("Not found", { status: 404 });
    const fileRoute = path.match(/^\/api\/file\/(\d+)$/);
    const fileMethod = method === "GET" || method === "HEAD";
    let allowed = await authed(request, env);
    if (!allowed && fileRoute && fileMethod) {
      try { allowed = await verifyDownload(env, url, Number(fileRoute[1])); } catch {}
    }
    if (!allowed) return json({ error: "Please enter the PIN" }, 401);
    if (!env.TORBOX_TOKEN) return json({ error: "This worker isn't set up yet: no TORBOX_TOKEN secret" }, 503);

    // YouTube search
    if (path === "/api/search" && method === "GET") {
      const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
      if (!q) return json({ error: "Type something to search for" }, 400);
      try {
        const out = await searchYouTube(q);
        if (out.visitor) await saveVisitor(env, out.visitor);
        return json({ results: out.results });
      } catch (e) {
        return json({ error: "Search failed: " + e.message }, 502);
      }
    }

    // exact upload date + view count for one video
    if (path === "/api/meta" && method === "GET") {
      const id = url.searchParams.get("id") || "";
      if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return json({ error: "Bad video id" }, 400);
      try {
        return json(await videoMetaCached(env, id));
      } catch (e) {
        return json({ error: "Metadata failed: " + e.message }, 502);
      }
    }

    // last 3 finished downloads, with freshly requested TorBox links
    if (path === "/api/recent" && method === "GET") {
      let list = [];
      try { list = await vaultStub(env)?.list() || []; } catch {}
      const recent = await Promise.all(list.map(async (e) => {
        let link = null;
        try { if (e.fileId !== undefined && e.fileId !== null) link = await torboxLink(env.TORBOX_TOKEN, e.id, e.fileId); } catch {}
        let dlPath = null;
        if (link) { try { dlPath = await downloadPath(env, e.id); } catch {} }
        return { ...e, url: link, path: dlPath };
      }));
      return json({ recent });
    }

    // same-origin attachment proxy: downloads stream through with flat memory
    // (no whole-file Blob). Safari's download manager can resume thanks to the
    // forwarded Range / 206 responses. Auth is the cookie or a signed link.
    if (fileRoute && fileMethod) {
      const id = Number(fileRoute[1]);
      let rec;
      try {
        rec = await resolveFileLink(env.TORBOX_TOKEN, id);
      } catch (e) {
        console.error("ytgrab-file-resolve-failed", JSON.stringify({ id, error: e.message, status: e.status || null }));
        return json({ error: (e.status === 404 ? "" : "TorBox: ") + e.message }, e.status === 404 ? 404 : 502);
      }
      const range = request.headers.get("range");
      const tryFetch = (link) => fetch(link, { method, headers: range ? { range } : {}, redirect: "follow" });
      let up;
      try {
        up = await tryFetch(rec.link);
        if (up.status === 403 || up.status === 404 || up.status === 410) {
          // cached TorBox link may have expired or been revoked: refresh once
          rec = await resolveFileLink(env.TORBOX_TOKEN, id, true);
          up = await tryFetch(rec.link);
        }
      } catch (e) {
        console.error("ytgrab-file-upstream-error", JSON.stringify({ id, error: e.message }));
        return json({ error: "Could not reach the file: " + e.message }, 502);
      }
      if (!up.ok && up.status !== 206) {
        console.error("ytgrab-file-upstream-status", JSON.stringify({ id, status: up.status }));
        return json({ error: "TorBox file server returned HTTP " + up.status }, 502);
      }
      const name = rec.name;
      const out = new Headers();
      out.set("content-type", contentType(name));
      out.set("content-disposition", contentDisposition(name));
      out.set("cache-control", "private, no-store");
      out.set("accept-ranges", up.headers.get("accept-ranges") || "bytes");
      for (const h of ["content-length", "content-range"]) {
        const v = up.headers.get(h);
        if (v) out.set(h, v);
      }
      return new Response(method === "HEAD" ? null : up.body, { status: up.status, headers: out });
    }

    // start a download
    if (path === "/api/jobs" && method === "POST") {
      let body = {};
      try { body = await request.json(); } catch {}
      const yt = parseYouTube(body.url);
      if (!yt) return json({ error: "That doesn't look like a YouTube link" }, 400);
      const meta = cleanMeta(body.meta, yt.id);
      const metaP = (meta.uploadDate && meta.views)
        ? Promise.resolve(meta)
        : videoMetaCached(env, yt.id)
            .then((m) => ({ ...meta, uploadDate: meta.uploadDate || m.uploadDate, views: meta.views || m.views }))
            .catch(() => meta);
      let created = null, lastErr = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const form = new FormData();
          form.set("link", yt.url);
          created = await tb(env.TORBOX_TOKEN, "/webdl/createwebdownload", { method: "POST", body: form });
          if (created.data?.webdownload_id) break;
          lastErr = new Error("TorBox didn't return a download id");
          console.error("ytgrab-create-failed", JSON.stringify({ videoId: yt.id, attempt, error: lastErr.message }));
        } catch (e) {
          lastErr = e;
          console.error("ytgrab-create-failed", JSON.stringify({ videoId: yt.id, attempt, error: e.message, http: e.http || null }));
        }
        if (attempt < 2) await new Promise((r) => setTimeout(r, 1000));
      }
      let filled = meta;
      try { filled = await metaP; } catch {}
      const id = created?.data?.webdownload_id;
      if (!id) return json({ error: "TorBox couldn't fetch that video: " + (lastErr ? lastErr.message : "unknown error") }, 502);
      try {
        await vaultStub(env)?.pendingSet(id, { ...filled, videoId: yt.id, at: Date.now() });
      } catch {}
      const cached = /cached/i.test(created.detail || "");
      console.log("ytgrab-job-created", JSON.stringify({ id, videoId: yt.id, cached }));
      return json({ id, cached, videoId: yt.id });
    }

    const m = path.match(/^\/api\/jobs\/(\d+)$/);
    if (m) {
      const id = Number(m[1]);
      if (method === "DELETE") {
        try {
          await tb(env.TORBOX_TOKEN, "/webdl/controlwebdownload", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ operation: "delete", webdl_id: id }),
          });
        } catch (e) { /* may already be gone */ }
        linkCache.delete(id);
        try { await vaultStub(env)?.forget(id); } catch {}
        return json({ ok: true });
      }
      if (method !== "GET") return json({ error: "Method not allowed" }, 405);
      let item;
      try {
        const d = await tb(env.TORBOX_TOKEN, `/webdl/myitem?id=${id}&bypass_cache=true&files=true`);
        item = d.data;
      } catch (e) {
        let pending = null;
        try { pending = await vaultStub(env)?.pendingGet(id); } catch {}
        if (pending && Date.now() - (pending.at || 0) < 60000 && /no web downloads found/i.test(e.message)) {
          console.warn("ytgrab-job-missing-transient", JSON.stringify({ id, error: e.message }));
          return json({ status: "working", title: "", size: 0, speed: 0, eta: 0 });
        }
        console.error("ytgrab-job-poll-failed", JSON.stringify({ id, error: e.message, http: e.http || null }));
        return json({ error: "TorBox: " + e.message }, 502);
      }
      if (!item) {
        let pending = null;
        try { pending = await vaultStub(env)?.pendingGet(id); } catch {}
        if (pending && Date.now() - (pending.at || 0) < 60000) return json({ status: "working", title: "", size: 0, speed: 0, eta: 0 });
        return json({ error: "No such download" }, 404);
      }
      const state = String(item.download_state || "").toLowerCase();
      if (/error|failed|missing/.test(state)) {
        let meta = {};
        try { meta = (await vaultStub(env)?.pendingGet(id)) || {}; } catch {}
        console.error("ytgrab-job-failed", JSON.stringify({ id, videoId: meta.videoId || "", title: item.name || "", url: item.original_url || "", state, error: item.error || null }));
        try { await vaultStub(env)?.forget(id); } catch {}
        return json({ status: "error", error: item.error || state, title: item.name });
      }
      const files = item.files || [];
      if (files.length && (state === "cached" || state === "completed" || item.download_present || item.download_finished)) {
        const file = files.find((f) => /^(video|audio)\//.test(f.mimetype || "")) || files[0];
        let link;
        try {
          link = await torboxLink(env.TORBOX_TOKEN, id, file.id);
        } catch (e) { return json({ error: "Couldn't get the download link: " + e.message }, 502); }
        const filename = file.short_name || file.name || item.name || "video.webm";
        const title = item.name || file.name || filename;
        const size = file.size || item.size || 0;
        let meta = {};
        try {
          const v = vaultStub(env);
          if (v) {
            meta = (await v.pendingGet(id)) || {};
            await v.remember({
              id,
              videoId: meta.videoId || "",
              title,
              filename,
              size,
              fileId: file.id,
              mimetype: file.mimetype || "",
              uploadDate: meta.uploadDate || "",
              views: meta.views || "",
              author: meta.author || "",
              duration: meta.duration || "",
              published: meta.published || "",
              at: Date.now(),
            });
            await v.pendingDel(id);
          }
        } catch {}
        return json({
          status: "ready", url: link, path: await downloadPath(env, id), title, filename, size, mimetype: file.mimetype || "",
          videoId: meta.videoId || "", uploadDate: meta.uploadDate || "", views: meta.views || "",
          author: meta.author || "", duration: meta.duration || "", published: meta.published || "",
        });
      }
      return json({ status: state || "working", title: item.name, size: item.size || 0, speed: item.download_speed || 0, eta: item.eta || 0 });
    }

    return json({ error: "Not found" }, 404);
  },
};

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#101114">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="YT Grab">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icon-180.png">
<title>YT Grab</title>
<style>
  :root { color-scheme: dark; --bg:#101114; --card:#1a1c21; --line:#2a2e37; --text:#e8eaf0; --muted:#9aa1ad; --accent:#4f8cff; --ok:#43c47a; --err:#ff6b6b; }
  * { box-sizing: border-box; }
  body { margin:0; font: 16px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background:var(--bg); color:var(--text); display:flex; justify-content:center; padding: 24px 16px calc(24px + env(safe-area-inset-bottom)); }
  main { width: 100%; max-width: 600px; }
  h1 { font-size: 26px; margin: 8px 0 4px; }
  h2 { font-size: 15px; margin: 26px 0 8px; color: var(--muted); font-weight: 600; text-transform: uppercase; letter-spacing: .04em; }
  .muted { color: var(--muted); margin: 0 0 18px; }
  form, .row { display: flex; gap: 8px; }
  input { flex: 1; min-width: 0; padding: 12px 14px; border-radius: 10px; border: 1px solid var(--line); background: var(--card); color: var(--text); font-size: 16px; outline: none; }
  input:focus { border-color: var(--accent); }
  button, a.btn { white-space: nowrap; padding: 12px 16px; border-radius: 10px; border: 1px solid var(--line); background: var(--card); color: var(--text); font-size: 15px; font-weight: 600; cursor: pointer; text-decoration: none; display: inline-block; }
  button.primary, a.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button:disabled { opacity: .55; cursor: default; }
  button.danger { color: var(--err); }
  .hidden { display: none !important; }
  .status { margin: 14px 0; min-height: 22px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .status.ok { color: var(--ok); }
  .status.err { color: var(--err); }
  .result { display: flex; flex-direction: column; gap: 10px; margin: 16px 0; padding: 14px; background: var(--card); border: 1px solid var(--line); border-radius: 12px; }
  .result .rtitle { font-weight: 600; }
  .result .rmeta { font-size: 13px; color: var(--muted); }
  .result .row { flex-wrap: wrap; }
  .result a.primary { flex: 1 1 100%; text-align: center; }
  .hint { color: var(--muted); font-size: 13px; margin-top: 22px; }
  #results { display: flex; flex-direction: column; gap: 8px; margin-top: 14px; }
  .res { display: flex; gap: 10px; align-items: center; text-align: left; padding: 8px; border-radius: 12px; border: 1px solid var(--line); background: var(--card); width: 100%; white-space: normal; font-weight: 400; }
  .res img { width: 106px; height: 60px; border-radius: 8px; object-fit: cover; flex: 0 0 auto; background: #24272e; }
  .res .rt { font-size: 14px; font-weight: 600; line-height: 1.3; }
  .res .rm { font-size: 12px; color: var(--muted); margin-top: 3px; }
  #recent { display: flex; flex-direction: column; gap: 8px; }
  .rec { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; padding: 8px; border-radius: 12px; border: 1px solid var(--line); background: var(--card); }
  .rec img { width: 84px; height: 48px; border-radius: 7px; object-fit: cover; flex: 0 0 auto; background: #24272e; }
  .rec .ri { flex: 1 1 160px; min-width: 0; }
  .rec .rt { font-size: 14px; font-weight: 600; line-height: 1.3; overflow-wrap: anywhere; }
  .rec .rm { font-size: 12px; color: var(--muted); margin-top: 3px; }
  .rec .ra { display: flex; gap: 6px; align-items: center; flex: 0 0 auto; }
  .rec .ra button, .rec .ra a.btn { padding: 9px 12px; font-size: 13px; }
  #lock { padding-top: 8vh; }
  select.fmt { padding: 12px 10px; border-radius: 10px; border: 1px solid var(--line); background: var(--card); color: var(--text); font-size: 14px; max-width: 100%; }
  .rec .ra select.fmt { padding: 9px 8px; font-size: 13px; }
  .convert { margin: 14px 0; padding: 14px; background: var(--card); border: 1px solid var(--line); border-radius: 12px; }
  #jobs { display: flex; flex-direction: column; gap: 10px; margin: 14px 0; }
  .job { padding: 14px; background: var(--card); border: 1px solid var(--line); border-radius: 12px; }
  .jobHead { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
  .jobTitle { font-weight: 600; overflow-wrap: anywhere; flex: 1; min-width: 0; }
  .jobHead button { padding: 8px 12px; font-size: 13px; }
  .jobMeta { font-size: 13px; color: var(--muted); margin-top: 4px; }
  .jobStatus { font-size: 13px; color: var(--muted); margin-top: 8px; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
  .jobStatus.ok { color: var(--ok); }
  .jobStatus.err { color: var(--err); }
  .jobActions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 10px; }
  .jobActions select.fmt { padding: 9px 8px; font-size: 13px; }
  .jobActions button, .jobActions a.btn { padding: 9px 12px; font-size: 13px; }
  .jobActions a.btn.primary { flex: 1 1 100%; text-align: center; }
  #converts:empty { display: none; }
  .convert .row { flex-wrap: wrap; }
  .convert a.primary { flex: 1 1 100%; text-align: center; }
  .convert .row button { padding: 9px 12px; font-size: 13px; }
  .bar { height: 8px; border-radius: 4px; background: #24272e; overflow: hidden; margin-top: 10px; }
  .bar > div { height: 100%; width: 0%; background: var(--accent); transition: width .2s; }
</style>
</head>
<body>
<main>
  <section id="lock" class="hidden">
    <h1>YT Grab</h1>
    <p class="muted">Enter the PIN to continue.</p>
    <form id="pinForm" class="row">
      <input id="pin" type="password" inputmode="numeric" pattern="[0-9]*" placeholder="PIN" autocomplete="current-password" maxlength="12" required>
      <button id="pinGo" class="primary" type="submit">Unlock</button>
    </form>
    <div id="pinErr" class="status err"></div>
  </section>

  <section id="app" class="hidden">
    <h1>YT Grab</h1>
    <p class="muted">Search YouTube or paste a link — start as many downloads as you like; they fetch in parallel and show up below.</p>
    <form id="f">
      <input id="q" type="text" inputmode="search" placeholder="Search YouTube or paste a link" autocomplete="off" enterkeyhint="search" required>
      <button id="go" class="primary" type="submit">Go</button>
    </form>
    <div id="results" class="hidden"></div>
    <div id="status" class="status"></div>
    <div id="jobs"></div>
    <div id="converts"></div>
    <h2>Recent downloads</h2>
    <div id="recent"></div>
    <p class="hint">Cached videos are instant; new ones take 30 s – a few minutes while TorBox downloads them from YouTube. Start several at once — each job gets its own card and retries automatically up to 3 times if TorBox or the network briefly fails. Pick a format next to Download to convert in your browser: MP4 (H.264 + AAC), M4A or MP3 (audio only); up to 3 conversions can run at once. Conversion streams the video and writes the result directly to disk — nothing is loaded into memory as a whole. On an iPhone home-screen app, Download or Convert opens Safari and Safari's download manager saves to Files → Downloads.</p>
  </section>
</main>
<script>
(function () {
  var $ = function (s) { return document.querySelector(s); };
  var recent = [];
  var jobs = [];
  var jobSeq = 0;
  var recentOwners = {};

  function setStatus(t, cls) { var e = $("#status"); e.textContent = t; e.className = "status" + (cls ? " " + cls : ""); }
  function showLock() { $("#app").classList.add("hidden"); $("#lock").classList.remove("hidden"); setTimeout(function () { try { $("#pin").focus(); } catch (e) {} }, 60); }
  function showApp() { $("#lock").classList.add("hidden"); $("#app").classList.remove("hidden"); loadRecent(); }

  async function api(path, opts) {
    opts = opts || {};
    var headers = {};
    if (opts.body) headers["content-type"] = "application/json";
    var r = await fetch(path, { method: opts.method || "GET", headers: headers, body: opts.body ? JSON.stringify(opts.body) : undefined, credentials: "same-origin" });
    var j = await r.json().catch(function () { return {}; });
    if (r.status === 401 && !opts.quiet) showLock();
    if (!r.ok) { var err = new Error(j.error || ("HTTP " + r.status)); err.status = r.status; throw err; }
    return j;
  }

  function isIosStandalone() {
    var ua = navigator.userAgent || "";
    var ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    var standalone = window.navigator.standalone === true || (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
    return ios && standalone;
  }

  function trim1(x) { var s = x.toFixed(x >= 100 ? 0 : 1); return s.replace(/\\.0$/, ""); }
  function fmtCount(v) {
    var n = typeof v === "number" ? v : parseInt(String(v || "").replace(/[^\\d]/g, ""), 10);
    if (!n) return "";
    if (n >= 1e9) return trim1(n / 1e9) + "B";
    if (n >= 1e6) return trim1(n / 1e6) + "M";
    if (n >= 1e3) return Math.round(n / 1e3) + "K";
    return String(n);
  }
  function fmtDate(iso) {
    var p = String(iso || "").split("-");
    if (p.length < 3) return "";
    var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    if (isNaN(d.getTime())) return "";
    try { return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }); } catch (e) { return iso; }
  }
  function fmtSize(n) { return n ? (n / 1048576).toFixed(1) + " MB" : ""; }
  function div(cls, text) { var d = document.createElement("div"); if (cls) d.className = cls; if (text !== undefined) d.textContent = text; return d; }

  function fmtExt(fmt) { return fmt === "mp4" ? "mp4" : fmt === "m4a" ? "m4a" : fmt === "mp3" ? "mp3" : "webm"; }
  function fmtLabel(fmt) { return fmt === "mp4" ? "MP4" : fmt === "m4a" ? "M4A" : fmt === "mp3" ? "MP3" : "WebM"; }
  function outputName(filename, fmt) {
    var base = String(filename || "video").replace(/\.(webm|mp4|m4a|mp3)$/i, "").split("/").join("_");
    return base + "." + fmtExt(fmt);
  }

  var MAX_CONVERT = 3;
  var convertSeq = 0;
  var convertActive = 0;
  var convertWaiters = [];
  var convertLibPromise = null;

  function delay(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function cancelErr() { var e = new Error("cancelled"); e.cancelled = true; e.name = "ConversionCanceledError"; return e; }
  function isCancelErr(e) { return !!(e && (e.cancelled || /cancel/i.test(e.name || ""))); }

  function ensureConvertLib() {
    if (window.YTConvert) return Promise.resolve(window.YTConvert);
    if (convertLibPromise) return convertLibPromise;
    convertLibPromise = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = "/assets/convert.js";
      s.onload = function () {
        if (window.YTConvert) resolve(window.YTConvert);
        else { convertLibPromise = null; reject(new Error("The converter failed to load.")); }
      };
      s.onerror = function () { convertLibPromise = null; reject(new Error("Could not load the converter.")); };
      document.head.appendChild(s);
    });
    return convertLibPromise;
  }

  function setConvertProgress(conv, p, text, cls) {
    conv.fill.style.width = Math.max(0, Math.min(100, Math.round(p * 100))) + "%";
    if (text) { conv.status.textContent = text; conv.status.className = "status" + (cls ? " " + cls : ""); }
  }

  function iosOpenSafari(path) {
    setStatus("Opening Safari — the download streams to Files → Downloads. If Safari doesn't open, tap Copy link and paste into Safari.", "");
    window.location.href = "x-safari-" + location.origin + path;
  }

  function iosOpenConvert(path, fmt, outName) {
    var u = new URL(path, location.origin);
    var q = "/convert?u=" + encodeURIComponent(u.pathname + u.search) + "&fmt=" + encodeURIComponent(fmt) + "&name=" + encodeURIComponent(outName);
    setStatus("Opening Safari to convert to " + fmtLabel(fmt) + " — keep that tab open, then save to Files → Downloads.", "");
    window.location.href = "x-safari-" + location.origin + q;
  }

  function destroyConvertPanel(owner) {
    var conv = owner && owner.conv;
    if (!conv) return;
    if (conv.converting) {
      conv.cancelRequested = true;
      if (conv.queued) cancelQueuedConvert(conv);
      try { if (window.YTConvert) window.YTConvert.cancel(conv.libId); } catch (e) {}
    }
    if (conv.cleanup) { try { conv.cleanup(); } catch (e) {} conv.cleanup = null; }
    if (conv.el && conv.el.parentNode) conv.el.parentNode.removeChild(conv.el);
    owner.conv = null;
  }

  function showConvertPanel(owner, outName) {
    if (owner.conv) {
      if (owner.conv.converting) return null;
      destroyConvertPanel(owner);
    }
    var el = div("convert");
    el.appendChild(div("rtitle", outName));
    var bar = div("bar");
    var fill = document.createElement("div");
    bar.appendChild(fill);
    el.appendChild(bar);
    var status = div("status");
    status.style.margin = "8px 0 0";
    el.appendChild(status);
    var row = div("row");
    row.style.marginTop = "10px";
    var save = document.createElement("a");
    save.className = "primary hidden";
    save.setAttribute("download", "");
    save.textContent = "Save file";
    var cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    row.appendChild(save);
    row.appendChild(cancel);
    el.appendChild(row);
    $("#converts").appendChild(el);
    var conv = {
      owner: owner, el: el, fill: fill, status: status, save: save, cancel: cancel,
      converting: true, cancelRequested: false, cleanup: null, queued: false, waiter: null,
      libId: "conv-" + (++convertSeq), blobUrl: null,
    };
    cancel.onclick = function () {
      if (conv.converting) {
        conv.cancelRequested = true;
        cancel.textContent = "Cancelling…";
        cancel.disabled = true;
        if (conv.queued) cancelQueuedConvert(conv);
        try { if (window.YTConvert) window.YTConvert.cancel(conv.libId); } catch (e) {}
      } else {
        destroyConvertPanel(owner);
      }
    };
    owner.conv = conv;
    return conv;
  }

  function cancelQueuedConvert(conv) {
    conv.cancelRequested = true;
    if (conv.waiter) {
      conv.waiter.cancelRequested = true;
      var i = convertWaiters.indexOf(conv.waiter);
      if (i >= 0) convertWaiters.splice(i, 1);
      try { conv.waiter.reject(cancelErr()); } catch (e) {}
      conv.waiter = null;
    }
    conv.queued = false;
  }

  function convertSlot(conv) {
    return new Promise(function (resolve, reject) {
      if (conv.cancelRequested) { reject(cancelErr()); return; }
      function grant() {
        conv.queued = false;
        conv.waiter = null;
        convertActive++;
        var released = false;
        resolve(function () {
          if (released) return;
          released = true;
          convertActive--;
          while (convertWaiters.length) {
            var w = convertWaiters.shift();
            if (w.cancelRequested) { w.reject(cancelErr()); continue; }
            w.grant();
            break;
          }
        });
      }
      if (convertActive < MAX_CONVERT) grant();
      else {
        var waiter = { grant: grant, reject: reject, cancelRequested: false };
        conv.queued = true;
        conv.waiter = waiter;
        convertWaiters.push(waiter);
        setConvertProgress(conv, 0, "Waiting for a conversion slot…", "");
      }
    });
  }

  function startOwnerDownload(owner, path, filename, fmt) {
    if (!path) return;
    owner.path = path;
    owner.filename = filename || owner.filename || "";
    var outName = fmt === "original" ? (filename || "video.webm") : outputName(filename, fmt);
    if (isIosStandalone()) {
      if (fmt === "original") iosOpenSafari(path);
      else iosOpenConvert(path, fmt, outName);
      return;
    }
    if (fmt === "original") { window.location.href = path; return; }
    inlineConvert(owner, fmt, outName);
  }

  async function inlineConvert(owner, fmt, outName) {
    if (owner.conv && owner.conv.converting) {
      setStatus("A conversion is already running for that item.", "err");
      return;
    }
    if (owner.conv) destroyConvertPanel(owner);
    var writable = null;
    if (typeof window.showSaveFilePicker === "function") {
      try {
        var ext = fmtExt(fmt);
        var mime = fmt === "mp4" ? "video/mp4" : fmt === "m4a" ? "audio/mp4" : "audio/mpeg";
        var desc = fmt === "mp4" ? "MP4 video" : fmt === "m4a" ? "M4A audio" : "MP3 audio";
        var accept = {};
        accept[mime] = ["." + ext];
        var picker = await window.showSaveFilePicker({ suggestedName: outName, types: [{ description: desc, accept: accept }] });
        writable = await picker.createWritable();
      } catch (e) {
        if (e && e.name === "AbortError") return;
        writable = null;
      }
    }
    var conv = showConvertPanel(owner, outName);
    if (!conv) return;
    setConvertProgress(conv, 0, "Loading converter…", "");
    try {
      var lib = await ensureConvertLib();
      var lastErr = null;
      for (var attempt = 1; attempt <= 3; attempt++) {
        if (conv.cancelRequested) throw cancelErr();
        var release = await convertSlot(conv);
        var failed = null;
        try {
          if (conv.cancelRequested) throw cancelErr();
          var started = Date.now(), lastPaint = 0;
          var res = await lib.run({
            id: conv.libId,
            url: new URL(owner.path, location.origin).href,
            format: fmt,
            filename: outName,
            writable: writable || undefined,
            onProgress: function (p, bytes) {
              var now = Date.now();
              if (now - lastPaint < 150 && p < 1) return;
              lastPaint = now;
              setConvertProgress(conv, p, "Converting to " + fmtLabel(fmt) + "… " + Math.round(p * 100) + "% · " + fmtSize(bytes) + " · " + Math.round((now - started) / 1000) + "s", "");
            },
          });
          if (conv.cancelRequested) {
            if (res && res.cleanup) { try { res.cleanup(); } catch (e2) {} }
            return;
          }
          conv.converting = false;
          conv.cancel.textContent = "Close";
          conv.cancel.disabled = false;
          if (res.blobUrl) {
            conv.blobUrl = res.blobUrl;
            conv.save.href = res.blobUrl;
            conv.save.setAttribute("download", outName);
            conv.save.textContent = "Save " + outName + " (" + fmtSize(res.size) + ")";
            conv.save.classList.remove("hidden");
            conv.cleanup = res.cleanup || null;
            setConvertProgress(conv, 1, "Ready — tap Save to download " + outName + ".", "ok");
          } else {
            setConvertProgress(conv, 1, "Saved " + outName + " (" + fmtSize(res.size) + ").", "ok");
          }
          return;
        } catch (e) {
          failed = e;
          if (isCancelErr(e) || conv.cancelRequested) throw cancelErr();
        } finally {
          release();
        }
        writable = null;
        lastErr = failed;
        if (attempt >= 3) break;
        if (conv.cancelRequested) throw cancelErr();
        setConvertProgress(conv, 0, "Conversion failed (" + failed.message + ") — retrying (" + attempt + "/3)…", "err");
        await delay(attempt * 1500);
      }
      throw lastErr || new Error("Conversion failed");
    } catch (e) {
      conv.converting = false;
      conv.cancel.textContent = "Close";
      conv.cancel.disabled = false;
      if (isCancelErr(e) || conv.cancelRequested) setConvertProgress(conv, 0, "Conversion cancelled.", "err");
      else setConvertProgress(conv, 0, (e && e.message) || "Conversion failed", "err");
    }
  }

  async function init() {
    try {
      var s = await api("/api/session", { quiet: true });
      if (s.authed) showApp(); else showLock();
    } catch (e) { showLock(); }
  }

  $("#pinForm").onsubmit = async function (ev) {
    ev.preventDefault();
    var pin = $("#pin").value.trim();
    if (!pin) return;
    $("#pinErr").textContent = "";
    var b = $("#pinGo");
    b.disabled = true; b.textContent = "Checking…";
    try {
      await api("/api/login", { method: "POST", body: { pin: pin }, quiet: true });
      $("#pin").value = "";
      showApp();
      $("#q").focus();
    } catch (e) { $("#pinErr").textContent = e.message; }
    b.disabled = false; b.textContent = "Unlock";
  };

  function isLink(s) { return /^https?:\\/\\//i.test(s) || /(?:youtube\\.com|youtu\\.be)\\//i.test(s) || /^[A-Za-z0-9_-]{11}$/.test(s); }

  $("#f").onsubmit = function (ev) {
    ev.preventDefault();
    var q = $("#q").value.trim();
    if (!q) return;
    if (isLink(q)) { startJob(q, null); return; }
    doSearch(q);
  };

  async function doSearch(q) {
    var box = $("#results");
    box.innerHTML = "";
    box.classList.remove("hidden");
    setStatus("Searching YouTube…", "");
    $("#go").disabled = true;
    try {
      var j = await api("/api/search?q=" + encodeURIComponent(q));
      setStatus("");
      if (!j.results || !j.results.length) { setStatus("No results — try a different search.", "err"); return; }
      var rows = j.results.map(function (r) {
        var row = document.createElement("button");
        row.type = "button"; row.className = "res";
        var img = document.createElement("img");
        img.loading = "lazy"; img.alt = "";
        img.src = "https://i.ytimg.com/vi/" + r.id + "/mqdefault.jpg";
        var txt = document.createElement("div");
        var t = document.createElement("div"); t.className = "rt"; t.textContent = r.title;
        var mm = document.createElement("div"); mm.className = "rm";
        var state = { id: r.id, title: r.title, author: r.author || "", duration: r.duration || "", views: r.views || "", published: r.published || "", uploadDate: "" };
        state.paint = function () {
          var bits = [];
          if (state.uploadDate) bits.push(fmtDate(state.uploadDate)); else if (state.published) bits.push(state.published);
          if (state.views) bits.push(fmtCount(state.views) + " views");
          if (state.duration) bits.push(state.duration);
          if (state.author) bits.push(state.author);
          mm.textContent = bits.join(" · ");
        };
        state.paint();
        txt.appendChild(t); txt.appendChild(mm);
        row.appendChild(img); row.appendChild(txt);
        row.onclick = function () { startJob("https://www.youtube.com/watch?v=" + state.id, state); };
        box.appendChild(row);
        return state;
      });
      var idx = 0;
      async function metaWorker() {
        while (idx < rows.length) {
          var st = rows[idx++];
          try {
            var m = await api("/api/meta?id=" + st.id, { quiet: true });
            if (m.uploadDate) st.uploadDate = m.uploadDate;
            if (m.views) st.views = m.views;
            st.paint();
          } catch (e) {}
        }
      }
      for (var w = 0; w < 4; w++) metaWorker();
      $("#go").disabled = false;
    } catch (e) {
      setStatus(e.message, "err");
      $("#go").disabled = false;
    }
  }

  function jobStatus(job, text, cls) {
    if (job.statusEl) {
      job.statusEl.textContent = text || "";
      job.statusEl.className = "jobStatus" + (cls ? " " + cls : "");
    }
  }
  function finishJob(job) {
    job.done = true;
    if (job.btnEl) { job.btnEl.disabled = false; job.btnEl.textContent = "Dismiss"; }
  }
  function finishJobCancelled(job) {
    if (job.fillEl) job.fillEl.style.width = "0%";
    jobStatus(job, "Cancelled.", "");
    finishJob(job);
  }
  function createJobCard(job) {
    var el = div("job");
    var head = div("jobHead");
    var title = div("jobTitle", job.title || "YouTube video");
    var dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.textContent = "Cancel";
    dismiss.onclick = function () {
      if (!job.done) {
        cancelJob(job);
        dismiss.disabled = true;
        dismiss.textContent = "Cancelling…";
      } else {
        if (job.conv) destroyConvertPanel(job);
        if (el.parentNode) el.parentNode.removeChild(el);
        jobs = jobs.filter(function (x) { return x !== job; });
      }
    };
    head.appendChild(title);
    head.appendChild(dismiss);
    var meta = div("jobMeta", "");
    meta.classList.add("hidden");
    var progress = div("bar");
    var fill = document.createElement("div");
    progress.appendChild(fill);
    var status = div("jobStatus", "");
    var actions = div("jobActions");
    actions.classList.add("hidden");
    el.appendChild(head);
    el.appendChild(meta);
    el.appendChild(progress);
    el.appendChild(status);
    el.appendChild(actions);
    $("#jobs").appendChild(el);
    job.el = el;
    job.titleEl = title;
    job.metaEl = meta;
    job.fillEl = fill;
    job.statusEl = status;
    job.actionsEl = actions;
    job.btnEl = dismiss;
  }
  async function createJobWithRetry(job) {
    var lastErr = null;
    for (var attempt = 1; attempt <= 3; attempt++) {
      if (job.cancelRequested) throw cancelErr();
      try {
        var payload = { url: job.link };
        if (job.meta) payload.meta = job.meta;
        return await api("/api/jobs", { method: "POST", body: payload });
      } catch (e) {
        if (isCancelErr(e)) throw e;
        lastErr = e;
        var retryable = e.status === undefined || e.status >= 500 || e.status === 429 || e.status === 408;
        if (!retryable || attempt >= 3) throw e;
        jobStatus(job, "Couldn't start (" + e.message + ") — retrying (" + attempt + "/3)…", "err");
        await delay(attempt * 2000);
      }
    }
    throw lastErr;
  }
  async function getJobWithRetry(job, id) {
    var fails = 0;
    for (;;) {
      if (job.cancelRequested) throw cancelErr();
      try {
        return await api("/api/jobs/" + id);
      } catch (e) {
        if (isCancelErr(e)) throw e;
        fails++;
        var retryable = e.status === undefined || e.status >= 500 || e.status === 429 || e.status === 408;
        if (!retryable || fails >= 4) throw e;
        jobStatus(job, "Connection issue (" + e.message + ") — retrying (" + fails + "/4)…", "err");
        await delay(1000 * fails);
      }
    }
  }
  function startJob(link, meta) {
    jobSeq++;
    var job = {
      key: "job-" + jobSeq, id: 0, link: link, videoId: (meta && meta.id) || "",
      title: (meta && meta.title) || "YouTube video",
      meta: meta ? { videoId: meta.id, title: meta.title, author: meta.author, duration: meta.duration, views: meta.views, published: meta.published, uploadDate: meta.uploadDate } : null,
      filename: "", path: "", url: "", size: 0, cancelRequested: false, done: false, conv: null,
    };
    jobs.push(job);
    createJobCard(job);
    jobStatus(job, "Starting…", "");
    setStatus("", "");
    runJob(job);
  }
  async function runJob(job) {
    var lastErr = null;
    for (var attempt = 1; attempt <= 3; attempt++) {
      if (job.cancelRequested) { finishJobCancelled(job); return; }
      var myId = 0;
      try {
        var created = await createJobWithRetry(job);
        if (job.cancelRequested) {
          if (created && created.id) { try { await api("/api/jobs/" + created.id, { method: "DELETE", quiet: true }); } catch (e) {} }
          throw cancelErr();
        }
        myId = job.id = created.id;
        jobStatus(job, created.cached ? "Found in TorBox's cache — getting the link…" : "TorBox is downloading the video…", "");
        var started = Date.now();
        for (;;) {
          await delay(created.cached ? 600 : 1500);
          if (job.cancelRequested) throw cancelErr();
          var j = await getJobWithRetry(job, myId);
          if (job.cancelRequested) throw cancelErr();
          if (j.status === "ready") { showJobReady(job, j); return; }
          if (j.status === "error") throw new Error("TorBox failed: " + (j.error || "unknown error"));
          var bits = [];
          if (j.size) bits.push((j.size / 1e6).toFixed(1) + " MB");
          if (j.speed) bits.push((j.speed / 1e6).toFixed(1) + " MB/s");
          if (j.eta) bits.push("eta " + j.eta + "s");
          job.fillEl.style.width = "10%";
          jobStatus(job, "TorBox: " + (j.status || "working") + (bits.length ? " · " + bits.join(" · ") : "") + " · " + Math.round((Date.now() - started) / 1000) + "s", "");
          if (Date.now() - started > 15 * 60 * 1000) throw new Error("This is taking unusually long. Try again in a bit.");
        }
      } catch (e) {
        if (isCancelErr(e) || job.cancelRequested) {
          if (myId || job.id) { try { await api("/api/jobs/" + (myId || job.id), { method: "DELETE", quiet: true }); } catch (e2) {} job.id = 0; }
          finishJobCancelled(job);
          return;
        }
        lastErr = e;
        if (myId || job.id) { try { await api("/api/jobs/" + (myId || job.id), { method: "DELETE", quiet: true }); } catch (e2) {} job.id = 0; }
        if (attempt >= 3) {
          if (job.fillEl) job.fillEl.style.width = "0%";
          jobStatus(job, "Failed: " + e.message, "err");
          finishJob(job);
          return;
        }
        jobStatus(job, "Failed (" + e.message + ") — retrying in " + (attempt * 2) + "s (" + attempt + "/3)…", "err");
        await delay(attempt * 2000);
        if (job.cancelRequested) { finishJobCancelled(job); return; }
      }
    }
    if (lastErr) {
      if (job.fillEl) job.fillEl.style.width = "0%";
      jobStatus(job, "Failed: " + lastErr.message, "err");
      finishJob(job);
    }
  }
  function showJobReady(job, j) {
    job.url = j.url;
    job.path = j.path || ("/api/file/" + job.id);
    job.title = j.title || j.filename || job.title || "Video";
    job.filename = j.filename || j.title || "video.webm";
    job.size = j.size || 0;
    job.videoId = j.videoId || job.videoId || "";
    job.titleEl.textContent = job.title;
    var bits = [];
    if (j.uploadDate) bits.push("Uploaded " + fmtDate(j.uploadDate));
    else if (j.published) bits.push("Uploaded " + j.published);
    if (j.views) bits.push(fmtCount(j.views) + " views");
    if (j.size) bits.push(fmtSize(j.size));
    job.metaEl.textContent = bits.join(" · ");
    if (bits.length) job.metaEl.classList.remove("hidden");
    job.fillEl.style.width = "100%";
    jobStatus(job, "Ready — " + job.filename, "ok");
    job.actionsEl.classList.remove("hidden");
    job.actionsEl.innerHTML = "";
    var sel = document.createElement("select");
    sel.className = "fmt";
    sel.setAttribute("aria-label", "Download format");
    [["original", "Original (.webm)"], ["mp4", "MP4"], ["m4a", "M4A"], ["mp3", "MP3"]].forEach(function (o) {
      var opt = document.createElement("option");
      opt.value = o[0];
      opt.textContent = o[1];
      sel.appendChild(opt);
    });
    var dl = document.createElement("a");
    dl.className = "btn primary";
    dl.href = job.path;
    dl.setAttribute("download", job.filename);
    dl.textContent = isIosStandalone() ? "Download in Safari" : "Download";
    sel.onchange = function () { updateJobDlLabel(job); };
    dl.onclick = function (ev) { ev.preventDefault(); handleJobDownload(job); };
    var cp = document.createElement("button");
    cp.type = "button";
    cp.textContent = "Copy link";
    cp.onclick = async function () {
      try {
        await navigator.clipboard.writeText(location.origin + job.path);
        cp.textContent = "Copied";
        setTimeout(function () { cp.textContent = "Copy link"; }, 1200);
      } catch (e) {}
    };
    var sh = document.createElement("button");
    sh.type = "button";
    sh.textContent = "Share";
    if (!navigator.share) sh.classList.add("hidden");
    sh.onclick = async function () {
      var url = location.origin + job.path;
      try { await navigator.share({ title: job.title || "Video", url: url }); } catch (e) {}
    };
    var rm = document.createElement("button");
    rm.type = "button";
    rm.className = "danger";
    rm.textContent = "Remove from TorBox";
    rm.onclick = async function () { await removeJob(job); };
    job.actionsEl.appendChild(sel);
    job.actionsEl.appendChild(dl);
    job.actionsEl.appendChild(cp);
    job.actionsEl.appendChild(sh);
    job.actionsEl.appendChild(rm);
    job.dlEl = dl;
    job.fmtEl = sel;
    finishJob(job);
    updateJobDlLabel(job);
    loadRecent();
  }
  function updateJobDlLabel(job) {
    if (!job || !job.dlEl || !job.fmtEl) return;
    var fmt = job.fmtEl.value || "original";
    var ios = isIosStandalone();
    if (fmt === "original") job.dlEl.textContent = ios ? "Download in Safari" : "Download";
    else job.dlEl.textContent = ios ? "Convert in Safari" : "Convert & Save";
  }
  function handleJobDownload(job) {
    var fmt = job.fmtEl ? job.fmtEl.value : "original";
    var outName = fmt === "original" ? (job.filename || "video.webm") : outputName(job.filename, fmt);
    if (isIosStandalone()) {
      if (fmt === "original") iosOpenSafari(job.path);
      else iosOpenConvert(job.path, fmt, outName);
      return;
    }
    if (fmt === "original") { window.location.href = job.path; return; }
    inlineConvert(job, fmt, outName);
  }
  function cancelJob(job) {
    if (!job || job.done) return;
    job.cancelRequested = true;
    if (job.id) {
      var id = job.id;
      job.id = 0;
      api("/api/jobs/" + id, { method: "DELETE", quiet: true }).catch(function () {});
    }
    jobStatus(job, "Cancelling…", "");
  }
  async function removeJob(job) {
    job.cancelRequested = true;
    if (job.conv) destroyConvertPanel(job);
    if (job.id) {
      try { await api("/api/jobs/" + job.id, { method: "DELETE", quiet: true }); } catch (e) {}
      job.id = 0;
    }
    if (job.el && job.el.parentNode) job.el.parentNode.removeChild(job.el);
    jobs = jobs.filter(function (x) { return x !== job; });
    loadRecent();
  }

  async function loadRecent() {
    try {
      var j = await api("/api/recent", { quiet: true });
      recent = j.recent || [];
      renderRecent();
    } catch (e) {}
  }

  function renderRecent() {
    var box = $("#recent");
    box.innerHTML = "";
    if (!recent.length) { box.appendChild(div("muted", "Nothing yet — finished downloads show up here.")); return; }
    recent.forEach(function (r) {
      var item = div("rec");
      if (r.videoId) {
        var img = document.createElement("img");
        img.loading = "lazy"; img.alt = "";
        img.src = "https://i.ytimg.com/vi/" + r.videoId + "/mqdefault.jpg";
        item.appendChild(img);
      }
      var info = div("ri");
      info.appendChild(div("rt", r.title || r.filename || "Video"));
      var bits = [];
      if (r.uploadDate) bits.push(fmtDate(r.uploadDate)); else if (r.published) bits.push(r.published);
      if (r.views) bits.push(fmtCount(r.views) + " views");
      if (r.size) bits.push(fmtSize(r.size));
      if (r.author) bits.push(r.author);
      info.appendChild(div("rm", bits.join(" · ")));
      item.appendChild(info);
      var acts = div("ra");
      if (r.path) {
        var sel = document.createElement("select");
        sel.className = "fmt"; sel.setAttribute("aria-label", "Download format");
        [["original", "Original (.webm)"], ["mp4", "MP4"], ["m4a", "M4A"], ["mp3", "MP3"]].forEach(function (o) {
          var opt = document.createElement("option"); opt.value = o[0]; opt.textContent = o[1]; sel.appendChild(opt);
        });
        acts.appendChild(sel);
        var a = document.createElement("a");
        a.className = "btn primary"; a.textContent = isIosStandalone() ? "Download in Safari" : "Download";
        a.href = r.path;
        a.setAttribute("download", r.filename || r.title || "video.webm");
        a.dataset.act = "dl"; a.dataset.id = r.id; a.dataset.path = r.path;
        a.dataset.name = r.filename || r.title || "video.webm";
        acts.appendChild(a);
        var cp = document.createElement("button");
        cp.type = "button"; cp.className = "btn"; cp.textContent = "Copy link";
        cp.dataset.act = "copy"; cp.dataset.url = location.origin + r.path;
        acts.appendChild(cp);
      } else if (r.videoId) {
        var again = document.createElement("button");
        again.type = "button"; again.className = "btn primary"; again.textContent = "Fetch again";
        again.dataset.act = "again"; again.dataset.id = r.id; again.dataset.videoId = r.videoId;
        acts.appendChild(again);
      }
      var rm = document.createElement("button");
      rm.type = "button"; rm.className = "btn danger"; rm.textContent = "✕"; rm.title = "Remove";
      rm.dataset.act = "del"; rm.dataset.id = r.id;
      acts.appendChild(rm);
      item.appendChild(acts);
      box.appendChild(item);
    });
  }

  $("#recent").addEventListener("click", async function (ev) {
    var t = ev.target && ev.target.closest ? ev.target.closest("[data-act]") : null;
    if (!t) return;
    var act = t.dataset.act;
    if (act === "dl") {
      ev.preventDefault();
      var sel = t.parentNode && t.parentNode.querySelector ? t.parentNode.querySelector("select.fmt") : null;
      var fmt = sel ? sel.value : "original";
      var rid = t.dataset.id;
      var owner = recentOwners[rid] || (recentOwners[rid] = { key: "rec-" + rid, conv: null });
      startOwnerDownload(owner, t.dataset.path, t.dataset.name, fmt);
      return;
    }
    if (act === "copy") {
      try {
        await navigator.clipboard.writeText(t.dataset.url || "");
        t.textContent = "Copied";
        setTimeout(function () { t.textContent = "Copy link"; }, 1200);
      } catch (e) {}
      return;
    }
    if (act === "del") {
      var id = Number(t.dataset.id);
      try { await api("/api/jobs/" + id, { method: "DELETE" }); } catch (e) {}
      var delOwner = recentOwners[t.dataset.id];
      if (delOwner && delOwner.conv) destroyConvertPanel(delOwner);
      delete recentOwners[t.dataset.id];
      setStatus("Removed from TorBox.", "");
      loadRecent();
      return;
    }
    if (act === "again") {
      var oid = Number(t.dataset.id);
      var vid = t.dataset.videoId;
      try { await api("/api/jobs/" + oid, { method: "DELETE" }); } catch (e) {}
      loadRecent();
      if (vid) startJob("https://www.youtube.com/watch?v=" + vid, null);
    }
  });

  init();
})();
</script>
</body>
</html>
`;
