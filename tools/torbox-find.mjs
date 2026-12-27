#!/usr/bin/env node
// Prototype: find a song on torrent trackers, check whether TorBox has it cached,
// and (with --grab) pull the matching audio file out of TorBox.
//
//   node tools/torbox-find.mjs "mitski nobody" --search
//   TORBOX_TOKEN=... node tools/torbox-find.mjs "mitski nobody"        # list cached matches
//   TORBOX_TOKEN=... node tools/torbox-find.mjs "mitski nobody" --grab  # download best match
//
// What it does:
//   1. iTunes Search API (free, no key) turns "mitski nobody" into
//      artist / track / album so we can also search for the album (albums are
//      far better seeded on public trackers than single tracks).
//   2. Torrent search: Bitsearch + Knaben + torrents-csv + apibay, deduped by hash.
//   3. TorBox checkcached?list_files=true keeps only cached torrents and shows
//      their files, so we know the audio file is actually there before adding.
//   4. --grab: add only-if-cached torrent, pick the audio file whose name
//      matches the track, request the CDN link, download it, delete the torrent.
//
// Env: TORBOX_TOKEN (or ~/.config/torbox/token), OUT_DIR (default ./downloads)
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const query = args.filter((a) => !a.startsWith("--")).join(" ").trim();
if (!query) {
  console.error('usage: node tools/torbox-find.mjs "<song or artist - title>" [--search] [--grab] [--limit N]');
  process.exit(2);
}
const OUT_DIR = process.env.OUT_DIR || "downloads";
const UA = { "user-agent": "syncbox-song-finder/0.1" };

const getToken = async () => {
  if (process.env.TORBOX_TOKEN) return process.env.TORBOX_TOKEN.trim();
  for (const p of [join(homedir(), ".config/torbox/token"), join(homedir(), ".torbox/token")]) {
    if (existsSync(p)) return (await readFile(p, "utf8")).trim();
  }
  return "";
};

const norm = (s) => String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  .toLowerCase().replace(/&amp;/g, "&").replace(/[^a-z0-9]+/g, " ").trim();
const tokens = (s) => norm(s).split(" ").filter((w) => w.length > 1);
const looksAudio = (name) => /\.(mp3|m4a|aac|flac|ogg|opus|wav|webm|mp4|alac|wma)$/i.test(name || "");

async function jget(url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { ...UA, ...(opts.headers || {}) }, signal: AbortSignal.timeout(25000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url.slice(0, 80)}`);
  return r.json();
}

// ---- 1. metadata (iTunes) ----
async function resolveMeta(q) {
  try {
    const d = await jget("https://itunes.apple.com/search?" + new URLSearchParams({ term: q, entity: "song", limit: "5", country: "US" }).toString());
    const x = (d.results || [])[0];
    if (x && x.trackName) return { track: x.trackName, artist: x.artistName, album: x.collectionName || "", year: (x.releaseDate || "").slice(0, 4) };
  } catch {}
  return null;
}

// ---- 2. torrent search sources ----
const sources = {
  async bitsearch(q, limit) {
    const d = await jget("https://bitsearch.eu/api/v1/search?" + new URLSearchParams({ q, limit: String(limit) }).toString());
    return (d.results || []).map((h) => ({
      title: h.title, hash: (h.infohash || "").toUpperCase(), bytes: h.size || 0,
      seeders: h.seeders || 0, src: "bitsearch", files: null,
    }));
  },
  async knaben(q, limit) {
    const p = new URLSearchParams({ q, o: "seeders", d: "desc", s: String(limit), c: "1000000" });
    const d = await jget("https://api.knaben.org/v2/search?" + p.toString());
    return (d.hits || []).map((h) => ({
      title: h.title, hash: (h.hash || "").toUpperCase(), bytes: h.bytes || 0,
      seeders: h.liveSeeders ?? h.seeders ?? 0, src: "knaben/" + (h.trackerId || "?"), magnet: h.magnetUrl,
    }));
  },
  async apibay(q, limit) {
    const d = await jget("https://apibay.org/q.php?" + new URLSearchParams({ q, cat: "100" }).toString());
    return (d || []).filter((h) => h.id && h.id !== "0").slice(0, limit).map((h) => ({
      title: h.name, hash: (h.info_hash || "").toUpperCase(), bytes: Number(h.size) || 0,
      seeders: Number(h.seeders) || 0, src: "apibay",
    }));
  },
  async torrentscsv(q, limit) {
    const d = await jget("https://torrents-csv.com/service/search?" + new URLSearchParams({ q, size: String(limit) }).toString());
    return (d.torrents || []).map((h) => ({
      title: h.name, hash: (h.infohash || "").toUpperCase(), bytes: h.size_bytes || 0,
      seeders: h.seeders || 0, src: "torrents-csv",
    }));
  },
};

async function searchAll(queries, perQuery = 25) {
  const byHash = new Map();
  for (const q of queries) {
    const results = await Promise.allSettled(Object.values(sources).map((fn) => fn(q, perQuery)));
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      for (const h of r.value) {
        if (!/^[0-9A-F]{40}$/.test(h.hash)) continue;
        const old = byHash.get(h.hash);
        if (!old) byHash.set(h.hash, { ...h, queries: [q] });
        else {
          old.seeders = Math.max(old.seeders, h.seeders);
          if (!old.queries.includes(q)) old.queries.push(q);
          if (h.src.startsWith("knaben") && !old.magnet) old.magnet = h.magnet;
        }
      }
    }
  }
  return [...byHash.values()];
}

// ---- 3. TorBox ----
function tb(token) {
  const base = "https://api.torbox.app/v1/api";
  const auth = { authorization: `Bearer ${token}` };
  return {
    async checkcached(hashes) {
      const out = new Map();
      for (let i = 0; i < hashes.length; i += 100) {
        const chunk = hashes.slice(i, i + 100);
        const p = new URLSearchParams({ hash: chunk.join(","), format: "list", list_files: "true" });
        const d = await jget(`${base}/torrents/checkcached?${p}`, { headers: auth });
        // data is usually [{hash, files:[...]}] (list format) or {HASH: {...}} (object format)
        const data = d.data;
        const items = Array.isArray(data) ? data : data && typeof data === "object" ? Object.entries(data).map(([k, v]) => ({ hash: k, ...(v || {}) })) : [];
        for (const it of items) if (it?.hash) out.set(String(it.hash).toUpperCase(), it);
      }
      return out;
    },
    async addCached(magnet) {
      const form = new FormData();
      form.set("magnet", magnet);
      form.set("seed", "3"); // don't seed
      form.set("allow_zip", "false");
      form.set("add_only_if_cached", "true");
      const r = await fetch(`${base}/torrents/createtorrent`, { method: "POST", headers: { ...UA, ...auth }, body: form });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.success === false) throw new Error(d.detail || d.error || `createtorrent HTTP ${r.status}`);
      return d;
    },
    async item(id) {
      const d = await jget(`${base}/torrents/myitem?${new URLSearchParams({ id: String(id), files: "true" })}`, { headers: auth });
      return d.data;
    },
    async downloadLink(token, torrentId, fileId) {
      const p = new URLSearchParams({ token, torrent_id: String(torrentId), file_id: String(fileId) });
      const d = await jget(`${base}/torrents/requestdl?${p}`);
      if (d.success === false) throw new Error(d.detail || d.error || "requestdl failed");
      const url = typeof d.data === "string" ? d.data : d.data?.url || d.data?.link;
      if (!url) throw new Error("requestdl: no url in " + JSON.stringify(d).slice(0, 200));
      return url;
    },
    async remove(id) {
      await fetch(`${base}/torrents/controltorrent`, {
        method: "POST", headers: { ...UA, ...auth, "content-type": "application/json" },
        body: JSON.stringify({ operation: "delete", torrent_id: Number(id) }),
      }).catch(() => {});
    },
  };
}

// ---- 4. scoring: does this torrent/file look like the song we want? ----
function fileMatch(fileName, want) {
  // want = list of normalized strings (track title, or track + artist)
  const f = norm(fileName.replace(/\.[a-z0-9]+$/i, ""));
  const ft = tokens(f);
  if (!ft.length) return 0;
  let best = 0;
  for (const w of want) {
    const wt = tokens(w);
    if (!wt.length) continue;
    const hit = wt.filter((t) => ft.includes(t)).length;
    const score = hit / wt.length;
    if (hit === wt.length) return 1;
    best = Math.max(best, score * 0.9);
  }
  return best;
}

function candidateScore(c, want, meta) {
  const t = fileMatch(c.title, want);
  // album matches are useful too (we can grab one track from the pack)
  const albumHit = meta?.album ? fileMatch(c.title, [meta.album]) : 0;
  const titleScore = Math.max(t, albumHit * 0.7);
  const sizeMB = c.bytes / 1e6;
  let score = titleScore * 100;
  if (c.cached) score += 40;
  if (c.cached) {
    // best file inside the torrent
    const audioFiles = (c.files || []).filter((f) => looksAudio(f.name || f.short_name));
    const matches = audioFiles.map((f) => ({ f, m: fileMatch(f.name || f.short_name || "", want) }))
      .sort((a, b) => b.m - a.m || (a.f.size || 0) - (b.f.size || 0));
    c.pick = matches[0] || null;
    if (c.pick?.m >= 1) score += 60;
    else if (c.pick?.m >= 0.6) score += 20;
    else if (c.pick) score += 5;
  }
  score += Math.min(20, Math.log10(1 + (c.seeders || 0)) * 8);
  if (sizeMB >= 1 && sizeMB <= 40) score += 12;        // likely a single
  else if (sizeMB > 40 && sizeMB <= 900) score += 4;   // likely an album
  if (sizeMB > 1500) score -= 25;                       // discography box
  if (/(discography|album|ep|single|flac|mp3|320)/i.test(c.title)) score += 3;
  return score;
}

// ---- run ----
console.log(`query: "${query}"`);
const meta = await resolveMeta(query);
if (meta) console.log(`metadata: ${meta.artist} — ${meta.track} (album: ${meta.album || "?"}, ${meta.year || "?"})`);

const queries = [query];
if (meta) {
  queries.push(`${meta.artist} ${meta.track}`);
  if (meta.album) queries.push(`${meta.artist} ${meta.album}`);
  if (!/\b(the|and)\b/i.test(meta.artist)) queries.push(meta.artist.replace(/\s*&\s*/g, " and ") + (meta.album ? " " + meta.album : ""));
  if (meta.album) queries.push(meta.album);
}
const uniqQueries = [...new Set(queries.map((q) => q.trim().replace(/\s+/g, " ")))];
console.log(`searching ${uniqQueries.length} queries across ${Object.keys(sources).length} sources…`);
const found = await searchAll(uniqQueries);
console.log(`found ${found.length} unique torrents`);

const want = [meta ? meta.track : query, meta ? `${meta.artist} ${meta.track}` : query];
let cands = found.map((c) => ({ ...c, score: candidateScore(c, want, meta) }));
cands.sort((a, b) => b.score - a.score);
const top = cands.slice(0, 20);

if (flags.has("--search")) {
  for (const c of top) console.log(` ${(c.score).toFixed(0).padStart(4)} | ${(c.bytes / 1e6).toFixed(1).padStart(7)} MB | s${String(c.seeders).padStart(4)} | ${c.src.padEnd(14)} | ${c.title.slice(0, 90)}`);
  process.exit(0);
}

const token = await getToken();
if (!token) {
  console.error("No TorBox token: set TORBOX_TOKEN or put it in ~/.config/torbox/token (use --search to search only).");
  process.exit(2);
}
const t = tb(token);

// check cache for everything found (up to 200), keep cached + file lists
const checkList = cands.slice(0, 200);
const cached = await t.checkcached(checkList.map((c) => c.hash));
console.log(`cached on TorBox: ${cached.size} of ${checkList.length} checked`);
for (const c of checkList) {
  const info = cached.get(c.hash);
  if (info) {
    c.cached = true;
    c.files = (info.files || []).map((f) => ({ id: f.id ?? f.file_id, name: f.name || f.short_name || "", short_name: f.short_name, size: f.size || 0, mimetype: f.mimetype }));
    c.score = candidateScore(c, want, meta);
  }
}
cands = checkList.filter((c) => c.cached).sort((a, b) => b.score - a.score);
if (!cands.length) { console.log("nothing cached on TorBox for this song"); process.exit(1); }

console.log("\nTop cached matches:");
for (const c of cands.slice(0, 8)) {
  const files = c.files || [];
  console.log(` ${c.score.toFixed(0).padStart(4)} | ${(c.bytes / 1e6).toFixed(1).padStart(7)} MB | ${files.length} files | ${c.src} | ${c.title.slice(0, 70)}`);
  if (c.pick?.f) console.log(`      → pick: ${c.pick.f.name.slice(0, 90)} (${(c.pick.f.size / 1e6).toFixed(1)} MB, match ${c.pick.m.toFixed(2)})`);
}

if (!flags.has("--grab")) {
  console.log("\n(add --grab to download the best match)");
  process.exit(0);
}

const best = cands.find((c) => c.pick?.f && c.pick.m >= 0.5) || cands.find((c) => c.pick?.f);
if (!best) { console.log("no usable cached audio file found"); process.exit(1); }
const magnet = best.magnet || `magnet:?xt=urn:btih:${best.hash}&dn=${encodeURIComponent(best.title)}`;
console.log(`\ngrabbing: ${best.title} (${best.src})`);
const added = await t.addCached(magnet);
let torrentId = added?.data?.torrent_id ?? added?.data?.id ?? added?.data;
if (typeof torrentId === "object" && torrentId) torrentId = torrentId.torrent_id ?? torrentId.id;
if (!torrentId) throw new Error("createtorrent: no torrent_id in " + JSON.stringify(added).slice(0, 300));
console.log(`torrent_id: ${torrentId}`);
try {
  const item = await t.item(torrentId);
  const files = (item?.files || []).filter((f) => looksAudio(f.name || f.short_name));
  console.log(`files: ${(item?.files || []).length} total, ${files.length} audio`);
  // re-pick from the real file list when we have it
  let pick = files.map((f) => ({ f: { id: f.id, name: f.name || f.short_name, size: f.size || 0 }, m: fileMatch(f.name || f.short_name || "", want) }))
    .sort((a, b) => b.m - a.m)[0];
  if (!pick) pick = { f: { id: files[0]?.id, name: files[0]?.name, size: files[0]?.size }, m: 0 };
  if (!pick?.f?.id && pick?.f?.id !== 0) throw new Error("no audio file id in torrent");
  console.log(`picked file: ${pick.f.name} (${(pick.f.size / 1e6).toFixed(1)} MB)`);
  const url = await t.downloadLink(token, torrentId, pick.f.id);
  console.log(`CDN link received, downloading…`);
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(10 * 60 * 1000) });
  if (!r.ok) throw new Error(`download HTTP ${r.status}`);
  const data = Buffer.from(await r.arrayBuffer());
  await mkdir(OUT_DIR, { recursive: true });
  const ext = (pick.f.name.match(/\.[a-z0-9]+$/i) || [".bin"])[0].toLowerCase();
  const safe = (meta ? `${meta.artist} - ${meta.track}` : pathSafe(query)).replace(/[^\w\s.()-]+/g, "").trim().slice(0, 100);
  const outPath = join(OUT_DIR, safe + ext);
  await writeFile(outPath, data);
  console.log(`saved ${outPath} (${(data.length / 1e6).toFixed(2)} MB)`);
} finally {
  await t.remove(torrentId);
  console.log("removed torrent from TorBox");
}
function pathSafe(s) { return String(s).replace(/[^\w\s.()-]+/g, ""); }
