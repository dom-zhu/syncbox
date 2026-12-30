// Unplayed songs are deleted, and only those. Runs its own copy of the site where a month is 25 seconds.
// usage: node test/cleanup.js [folder with existing local data to copy]
const fs = require("fs"), os = require("os"), path = require("path"), { spawn } = require("child_process");
const root = path.join(__dirname, ".."), tmp = fs.mkdtempSync(path.join(os.tmpdir(), "syncbox-cleanup-")), PORT = 8791, B = `http://localhost:${PORT}`;
let bad = 0;
const ok = (c, l, x = "") => { if (!c) bad++; console.log(c ? "PASS" : "FAIL", l, x); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (const f of ["src", "public", "build.mjs", "package.json", "wrangler.toml"]) fs.cpSync(path.join(root, f), path.join(tmp, f), { recursive: true });
fs.symlinkSync(path.join(root, "node_modules"), path.join(tmp, "node_modules"));
let src = fs.readFileSync(tmp + "/src/index.js", "utf8");
for (const [name, v] of [["UNPLAYED_MS", 25000], ["WARN_MS", 12000], ["SWEEP_MS", 1000], ["PENDING_MS", 2000]]) {
  const re = new RegExp(`const ${name} = [^;]+;`);
  if (!re.test(src)) throw new Error(name + " not found");
  src = src.replace(re, `const ${name} = ${v};`);
}
fs.writeFileSync(tmp + "/src/index.js", src);
if (process.argv[2]) fs.cpSync(process.argv[2], tmp + "/data", { recursive: true });
const dev = spawn(path.join(root, "node_modules/.bin/wrangler"), ["dev", "--local", "--port", PORT, "--inspector-port", "9391", "--persist-to", tmp + "/data", "--var", "LEGACY_CODE:4321", "--var", "ADMIN_PASSWORD:test-password"], { cwd: tmp, detached: true, stdio: ["ignore", fs.openSync(tmp + "/log", "w"), "ignore"] });
const J = async (p, b) => { const r = await fetch(B + p, b ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) } : {}); return r.json(); };
const there = async (id) => (await fetch(B + "/api/song/" + id)).status === 200;
const up = async (room, name) => {
  const id = crypto.randomUUID(), size = 1000;
  await fetch(`${B}/api/upload/chunk?room=${room}&id=${id}&i=0&n=1&size=${size}&type=audio/mpeg`, { method: "PUT", body: Buffer.alloc(size, 7) });
  await J("/api/upload/done", { id, n: 1, size, room, name, type: "audio/mpeg" });
  return id;
};
const join = (room) => new Promise((done) => {
  const ws = new WebSocket(`${B.replace("http", "ws")}/api/ws?room=${room}&name=T`), me = { say: (m) => ws.send(JSON.stringify(m)), track: (id) => me.state.tracks.find((t) => t.id === id) };
  ws.onopen = () => me.say({ type: "hello" });
  ws.onmessage = (m) => { try { const d = JSON.parse(m.data); if (d.state) { me.state = d.state; done(me); } } catch {} };
});
(async () => {
  for (let i = 0; i < 120; i++) { if (await fetch(B).then((r) => r.ok, () => false)) break; await sleep(250); }
  const t0 = Date.now(), at = (s) => sleep(Math.max(0, t0 + s * 1000 - Date.now()));
  const u0 = (await J("/api/storage")).used, old = await join("4321"), oldFiles = old.state.tracks.filter((t) => t.kind !== "youtube").map((t) => t.id);
  const X = (await J("/api/rooms", {})).code, Y = (await J("/api/rooms", {})).code, x = await join(X), y = await join(Y);
  const id = {};
  for (const n of ["first", "kept", "unused", "played", "shared", "keptThere", "unkept", "last"]) id[n] = await up(X, n);
  const send = await J("/api/send", { from: X, to: Y, ids: [id.shared, id.keptThere] }).catch((e) => e);
  await sleep(500);
  ok(y.state.tracks.length === 2, "two songs sent to another room", JSON.stringify(send));
  x.say({ type: "keep", ids: [id.kept, id.unkept], on: true });
  y.say({ type: "keep", ids: [id.keptThere], on: true });
  const half = crypto.randomUUID();
  await fetch(`${B}/api/upload/chunk?room=${X}&id=${half}&i=0&n=1&size=1000&type=audio/mpeg`, { method: "PUT", body: Buffer.alloc(1000) });
  await sleep(300);
  ok(x.track(id.kept).keep && !x.track(id.keptThere).keep, "Keep shows in the room it was tapped in");
  await at(8);
  ok(!(await there(half)), "an unfinished upload is still cleaned up");
  ok(!x.track(id.unused).goes, "no warning early on");
  await at(17);
  ok(x.track(id.unused).goes > Date.now() && !x.track(id.kept).goes && !x.track(id.keptThere).goes, "a warning before the end, but not on kept songs");
  ok((await Promise.all([...Object.values(id), ...oldFiles].map(there))).every(Boolean), "nothing deleted yet", `${oldFiles.length} songs from before`);
  x.say({ type: "load", id: id.played }); await sleep(300); x.say({ type: "pause" });
  y.say({ type: "load", id: id.shared }); await sleep(300); y.say({ type: "pause" });
  x.say({ type: "keep", ids: [id.unkept], on: false });
  await sleep(300);
  ok(!x.track(id.played).goes, "playing a song takes its warning away");
  await at(34);
  const alive = Object.fromEntries(await Promise.all(Object.entries(id).map(async ([n, i]) => [n, await there(i)])));
  ok(!alive.first && !alive.unused && !alive.last, "unplayed songs are deleted", JSON.stringify(alive));
  ok(alive.kept && alive.played, "kept and played songs stay");
  ok(alive.shared && alive.keptThere && !x.track(id.shared).gone, "played or kept in another room: stays in both");
  ok(alive.unkept, "no longer kept: a full month from then");
  ok(x.state.tracks.length === 8 && x.track(id.unused).gone && x.track(id.unused).name === "unused", "the titles stay in the list");
  ok(oldFiles.length === 0 || !(await Promise.all(oldFiles.map(there))).some(Boolean), "songs from before go after a full month too", oldFiles.length);
  ok((await J("/api/storage")).used === 5 * 1000, "their space is free again", `${u0} -> ${(await J("/api/storage")).used}`);

  x.say({ type: "load", id: id.unused }); await sleep(300);
  ok(x.state.current === id.played && !x.state.playing, "a deleted song can't be started");
  x.say({ type: "load", id: id.kept }); await sleep(200); x.say({ type: "next" }); await sleep(300);
  ok(x.state.current === id.played, "next skips deleted songs", x.track(x.state.current).name);
  x.say({ type: "prev" }); await sleep(300);
  ok(x.state.current === id.kept, "previous skips deleted songs", x.track(x.state.current).name);
  x.say({ type: "repeat", mode: "all" }); x.say({ type: "load", id: id.unkept }); await sleep(300);
  x.say({ type: "ended", playId: x.state.playId }); await sleep(300);
  ok(x.state.current === id.kept && x.state.playing, "the end of the list wraps to the first song that's left", x.track(x.state.current).name);
  x.say({ type: "repeat", mode: "off" }); x.say({ type: "load", id: id.unkept }); await sleep(300);
  x.say({ type: "ended", playId: x.state.playId }); await sleep(300);
  ok(!x.state.playing, "stops when only deleted songs are left");
  await J("/api/send", { from: X, to: Y, ids: [id.unused, id.kept] }); await sleep(300);
  ok(y.track(id.kept) && !y.track(id.unused) && !y.track(id.kept).keep, "a deleted song isn't sent; Keep isn't copied");
  const again = await up(X, "Unused"); await sleep(300);
  ok(x.state.tracks.length === 8 && x.state.tracks[2].id === again && !x.state.tracks[2].gone && await there(again), "adding it again puts it back in its place");
  x.say({ type: "remove", ids: [id.first, id.last] }); await sleep(500);
  ok(x.state.tracks.length === 6, "deleted titles can be removed");
  const login = await fetch(B + "/api/admin/login", { method: "POST", headers: { origin: B, "content-type": "application/json" }, body: '{"password":"test-password"}' });
  const seen = await (await fetch(B + "/api/admin/overview", { headers: { cookie: (login.headers.get("set-cookie") || "").split(";")[0] } })).json();
  ok(seen.rooms?.find((r) => r.code === X)?.tracks.map((t) => t.name).join() === "kept,Unused,played,shared,keptThere,unkept", "the admin page lists only songs that still exist");
  // nobody touches anything: everything but the kept songs goes, even the current one
  await at(66);
  ok(x.state.tracks.filter((t) => !t.gone).map((t) => t.name).join() === "kept,keptThere" && x.state.current === id.kept && !x.state.playing, "later only kept songs are left, and one of them is up next", x.state.tracks.map((t) => t.name + (t.gone ? "(gone)" : "")).join());
  ok(await there(id.kept) && await there(id.keptThere) && !(await there(id.shared)), "their files too");
  const log = fs.readFileSync(tmp + "/log", "utf8");
  ok(!/uncaught|\[ERROR\]|sweep: (no|couldn)/i.test(log), "no errors in the log", (log.match(/.*(uncaught|\[ERROR\]|sweep: (no|couldn)).*/i) || [""])[0]);
})().catch((e) => { bad++; console.log("FAIL", e); }).finally(() => {
  try { process.kill(-dev.pid); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(bad ? bad + " FAILED" : "ALL OK");
  process.exit(bad ? 1 : 0);
});
