// the admin page's requests: sign-in, limits on wrong passwords, and closing rooms / removing people / managing songs
// usage: start the local server with a password ("npx wrangler dev --var ADMIN_PASSWORD:test-password"), then: node test/admin.js [address] [password]
// Use the local server for the last part: the limit per connection only shows if your address stays the same.
// It uses up the wrong tries for 15 minutes, so sign in to the page first if you want to use it as well.
const B = process.argv[2] || "http://localhost:8787", PW = process.argv[3] || "test-password", crypto = require("crypto");
let bad = 0, jar = "";
const ok = (c, label, x = "") => { if (!c) bad++; console.log(c ? "PASS" : "FAIL", label, x); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = async (path, body, headers = {}) => {
  const r = await fetch(B + path, { method: "POST", headers: { "content-type": "application/json", origin: B, ...(jar && { cookie: jar }), ...headers }, body: JSON.stringify(body) });
  return { status: r.status, cookie: r.headers.get("set-cookie") || "", ...(await r.json().catch(() => ({}))) };
};
const admin = (what, body, headers) => post("/api/admin/" + what, body, headers);
const look = async () => { const r = await fetch(B + "/api/admin/overview", { headers: jar ? { cookie: jar } : {} }); return { status: r.status, ...(await r.json()) }; };
const newRoom = async () => (await post("/api/rooms", {})).code;
const upload = async (room, name) => {
  const id = crypto.randomUUID(), body = crypto.randomBytes(5000);
  const r = await fetch(`${B}/api/upload/chunk?room=${room}&id=${id}&i=0&n=1&size=5000`, { method: "PUT", body });
  const d = await post("/api/upload/done", { id, n: 1, size: 5000, room, name });
  if (r.status !== 200 || d.status !== 200) throw new Error("upload " + r.status + " " + d.status);
  return id;
};
const file = async (id) => { const r = await fetch(`${B}/api/song/${id}`); await r.arrayBuffer(); return r.status; };
const join = (room, name) => new Promise((done, fail) => {
  const ws = new WebSocket(`${B.replace("http", "ws")}/api/ws?room=${room}&name=${name}&cid=${crypto.randomBytes(5).toString("hex")}`);
  const p = { ws, got: [], state: null, code: 0, gone: new Promise((r) => { ws.onclose = (e) => { p.code = e.code; r(); }; }) };
  ws.onopen = () => ws.send('{"type":"hello"}');
  ws.onerror = () => fail(new Error("couldn't join " + room));
  ws.onmessage = (m) => { const d = JSON.parse(m.data); p.got.push(d.type); if (d.state) p.state = d.state; if (d.type === "welcome") done(p); };
});

(async () => {
  // sign-in
  ok((await look()).status === 401, "not signed in: can't look");
  for (const w of ["close", "pause", "kick", "remove", "add"]) ok((await admin(w, { codes: ["1000"], ids: [], people: [] })).status === 401, `not signed in: can't ${w}`);
  ok((await admin("login", { password: PW }, { origin: "https://elsewhere.example" })).status === 403, "another site can't sign in");
  ok((await admin("login", { password: PW + "x" })).status === 401, "wrong password");
  const r = await admin("login", { password: PW });
  ok(r.status === 200 && /HttpOnly/.test(r.cookie) && /Secure/.test(r.cookie) && /SameSite=Strict/.test(r.cookie), "right password", r.error || "");
  jar = r.cookie.split(";")[0];
  ok((await look()).status === 200, "signed in: can look");
  ok((await admin("close", { codes: [] }, { origin: "https://elsewhere.example" })).status === 403, "another site can't use the sign-in");

  // what it shows
  const [a, b, c] = [await newRoom(), await newRoom(), await newRoom()];
  const both = await upload(a, "in both"), only = await upload(a, "only in a"), third = await upload(a, "third");
  await post("/api/send", { from: a, to: b, ids: [both] });
  const ann = await join(a, "Ann"), bob = await join(a, "Bob"), cat = await join(b, "Cat");
  let o = await look(), ra = o.rooms.find((x) => x.code === a);
  ok(ra && ra.members.map((m) => m.name).join() === "Ann,Bob" && ra.tracks.length === 3 && Date.now() - ra.seen < 60000, "room shows its people and songs");
  ok(o.files.find((f) => f.id === both).refs.length === 2 && o.used >= 15000, "files know which rooms use them");

  // people and playback
  ann.ws.send('{"type":"play"}'); await sleep(300);
  ok((await admin("pause", { codes: [a, b] })).paused === 1 && (await sleep(200), ann.state.playing === false), "pause a room");
  const id = ra.members.find((m) => m.name === "Bob").id;
  ok((await admin("kick", { people: [{ room: a, id }, { room: b, id }] })).removed === 1, "remove a person");
  await bob.gone;
  ok(bob.code === 4003 && bob.got.includes("kicked") && (await look()).rooms.find((x) => x.code === a).members.length === 1, "they're told, and gone", bob.code);

  // songs
  let m = await admin("add", { to: c, songs: [{ id: only, room: a }, { id: both, room: b }] });
  ok(m.added === 2 && m.already === 0, "add songs from different rooms to one", JSON.stringify(m));
  m = await admin("add", { to: c, songs: [{ id: only, room: a }, { id: third, room: a }] });
  ok(m.added === 1 && m.already === 1, "songs already there aren't doubled");
  await admin("remove", { ids: [both], room: a });
  ok((await file(both)) === 200 && !(await look()).rooms.find((x) => x.code === a).tracks.some((t) => t.id === both), "remove from one room: other rooms keep it");
  await admin("remove", { ids: [both, only] });
  o = await look();
  ok((await file(both)) === 404 && (await file(only)) === 404 && !o.rooms.some((x) => x.tracks.some((t) => t.id === both || t.id === only)) && !o.files.some((f) => f.id === both), "delete everywhere: off every list, files gone");
  const loose = crypto.randomUUID();
  await fetch(`${B}/api/upload/chunk?room=${a}&id=${loose}&i=0&n=1&size=5000`, { method: "PUT", body: Buffer.alloc(5000) });
  await admin("remove", { ids: [loose] });
  ok(!(await look()).files.some((f) => f.id === loose), "delete an unfinished upload");

  // closing
  const last = await upload(a, "last");
  ok((await admin("close", { codes: [a, "0000"] })).closed === 1, "close a room");
  await ann.gone;
  ok(ann.code === 4004 && ann.got.includes("closed"), "people inside are told", ann.code);
  ok((await fetch(`${B}/api/room?room=${a}`)).status === 404 && !(await look()).rooms.some((x) => x.code === a), "its code no longer works");
  ok((await file(last)) === 404 && (await file(third)) === 200, "its songs are gone, except the ones another room uses");
  ok((await post("/api/upload/done", { id: crypto.randomUUID(), n: 1, size: 5000, room: a })).status === 404 && (await post("/api/send", { from: c, to: a, ids: [third] })).status === 404, "nothing can be added to it");
  ok(cat.ws.readyState === 1 && (await look()).rooms.find((x) => x.code === b), "other rooms carry on");
  await admin("close", { codes: [b, c] });
  o = await look();
  ok(![a, b, c].some((x) => o.rooms.some((y) => y.code === x)) && !o.files.some((f) => [both, only, third, last].includes(f.id)), "nothing left behind");

  // the limit on wrong passwords, then signing out
  let codes = [];
  for (let i = 0; i < 12; i++) codes.push((await admin("login", { password: "guess" + i })).status);
  ok(codes.filter((x) => x === 401).length <= 5 && codes.at(-1) === 429, "too many wrong passwords: locked", codes.join());
  ok((await admin("login", { password: PW })).status === 429, "even the right one has to wait then");
  ok((await look()).status === 200, "but whoever is signed in stays signed in");
  const old = jar;
  await admin("logout", {}); jar = old;
  ok((await look()).status === 401, "signing out ends it for good");
  console.log(bad ? bad + " FAILED" : "ALL OK");
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
