#!/usr/bin/env node
// Grab a video's file with TorBox Web Downloads (debrid) — no yt-dlp, no proxy.
//
//   TORBOX_TOKEN=... node tools/torbox-yt.mjs "<youtube url>" [--out DIR] [--keep] [--timeout SEC]
//
// TorBox fetches the link on its own servers and serves it from its CDN, so any
// machine (or a Cloudflare Worker) can download it. Poll /webdl/myitem for live
// state: /webdl/mylist is snapshot-cached for up to 10 minutes and will lie to you.
//
// Env: TORBOX_TOKEN (or ~/.config/torbox/token), OUT_DIR (default ~/Downloads)
import { readFile, writeFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { homedir } from "node:os";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => !a.startsWith("--")));
const opt = (name, fallback) => {
  const i = args.indexOf("--" + name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
};
const link = args.find((a) => /^https?:\/\//.test(a));
if (!link) {
  console.error('usage: node tools/torbox-yt.mjs "<youtube url>" [--out DIR] [--keep] [--timeout SEC]');
  process.exit(2);
}
const OUT_DIR = opt("out", process.env.OUT_DIR || join(homedir(), "Downloads"));
const TIMEOUT = Number(opt("timeout", "600")) * 1000;
const KEEP = flags.has("--keep");

const token = process.env.TORBOX_TOKEN?.trim() || (await (async () => {
  for (const p of [join(homedir(), ".config/torbox/token"), join(homedir(), ".torbox/token")]) {
    if (existsSync(p)) return (await readFile(p, "utf8")).trim();
  }
  return "";
})());
if (!token) { console.error("No TorBox token: set TORBOX_TOKEN or ~/.config/torbox/token"); process.exit(2); }

const base = "https://api.torbox.app/v1/api";
const auth = { authorization: "Bearer " + token };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function jget(url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { ...auth, ...(opts.headers || {}) }, signal: opts.signal || AbortSignal.timeout(30000) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.success === false) throw new Error(`${d.detail || d.error || "HTTP " + r.status}`.slice(0, 300));
  return d;
}

const t0 = Date.now();
const secs = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(5) + "s";

// 1. ask TorBox to fetch the link (instant if cached for anyone)
const form = new FormData();
form.set("link", link);
const created = await jget(base + "/webdl/createwebdownload", { method: "POST", body: form });
const id = created.data.webdownload_id;
console.log(`${secs()} torbox: ${created.detail.trim()} (id ${id})`);

// 2. poll the single item (fresh) — not mylist (cached 10 min)
let item;
const deadline = Date.now() + TIMEOUT;
while (Date.now() < deadline) {
  const d = await jget(`${base}/webdl/myitem?id=${id}&bypass_cache=true&files=true`);
  item = d.data;
  const state = (item?.download_state || "?").toLowerCase();
  const bits = [];
  if (item?.size) bits.push((item.size / 1e6).toFixed(1) + " MB");
  if (item?.download_speed) bits.push((item.download_speed / 1e6).toFixed(1) + " MB/s");
  if (item?.eta) bits.push("eta " + item.eta + "s");
  console.log(`${secs()} ${state}${bits.length ? " | " + bits.join(" | ") : ""}`);
  if (item?.files?.length && (state === "cached" || state === "completed" || item.download_present || item.download_finished)) break;
  if (/error|failed|missing/.test(state)) throw new Error("TorBox: " + state + " " + (item?.error || ""));
  await sleep(1500);
}
if (!item?.files?.length) throw new Error("timed out waiting for TorBox");

// 3. download the file from TorBox's CDN
const file = item.files.find((f) => f.mimetype?.startsWith("audio") || f.mimetype?.startsWith("video")) || item.files[0];
const dl = await jget(`${base}/webdl/requestdl?token=${encodeURIComponent(token)}&web_id=${id}&file_id=${file.id}`);
const url = typeof dl.data === "string" ? dl.data : dl.data?.url;
if (!url) throw new Error("requestdl: no url");
console.log(`${secs()} file: ${file.name} (${(file.size / 1e6).toFixed(1)} MB, ${file.mimetype || "?"}) → downloading`);

const r = await fetch(url, { signal: AbortSignal.timeout(10 * 60 * 1000) });
if (!r.ok) throw new Error("CDN HTTP " + r.status);
const ext = extname(file.name || "") || extname(new URL(link).pathname) || ".bin";
const safe = String(item.name || basename(file.name || "download")).replace(/[\/\\:*?"<>|？]/g, "").trim().slice(0, 100) || "download";
let out = join(OUT_DIR, safe + ext);
for (let n = 1; existsSync(out); n++) out = join(OUT_DIR, `${safe} (${n})${ext}`);
const chunks = [];
let got = 0, lastLog = Date.now();
for await (const c of r.body) {
  chunks.push(c);
  got += c.length;
  if (Date.now() - lastLog > 4000) {
    console.log(`${secs()} ${(got / 1e6).toFixed(1)} / ${(file.size / 1e6).toFixed(1)} MB`);
    lastLog = Date.now();
  }
}
const buf = Buffer.concat(chunks);
if (!OUT_DIR) throw new Error("no output dir");
await writeFile(out, buf);
const size = (await stat(out)).size;
console.log(`${secs()} saved ${out} (${(size / 1e6).toFixed(2)} MB)`);

// 4. tidy up TorBox
if (!KEEP) {
  await jget(base + "/webdl/controlwebdownload", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ operation: "delete", webdl_id: id }),
  });
  console.log(`${secs()} removed TorBox entry`);
}
