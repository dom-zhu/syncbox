(() => {
  const $ = (s) => document.querySelector(s);
  // names come from anyone who joins a room, so everything goes in as text, never as HTML
  const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids.filter((k) => k !== null && k !== undefined && k !== "")); return e; };
  const many = (n, one, more = one + "s") => `${n.toLocaleString()} ${n === 1 ? one : more}`;
  const size = (b) => (b >= 1e9 ? (b / 1e9).toFixed(2) + " GB" : b >= 1e6 ? (b / 1e6).toFixed(1) + " MB" : Math.ceil(b / 1e3) + " KB");
  const length = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  const ago = (t) => {
    const s = Math.max(0, (data.now - t) / 1000);
    if (s < 90) return "just now";
    if (s < 5400) return Math.round(s / 60) + " min ago";
    if (s < 129600) return many(Math.round(s / 3600), "hour") + " ago";
    return many(Math.round(s / 86400), "day") + " ago";
  };
  const STATUS = { playing: "Playing", ready: "Ready", loading: "Loading song", idle: "Waiting for a song", joining: "Joining", lining: "Lining up", stuck: "Not playing", muted: "No sound", error: "Couldn't load the song", needtap: "Needs a tap on the video", ad: "Catching up", asleep: "Asleep" };
  const SIDE = { L: "left", R: "right", C: "middle" };

  let data = null, lastText = "", tab = "rooms", busy = false;
  let rooms = [], people = [], songs = [];
  const picked = { rooms: new Set(), people: new Set(), songs: new Set() };
  const view = { rooms: { q: "", filter: "all", sort: "busy" }, people: { q: "", filter: "all", sort: "room" }, songs: { q: "", filter: "all", sort: "new" } };

  // ---------------------------------------------------------------- server
  async function api(what, body) {
    const r = await fetch("/api/admin/" + what, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && what !== "login") showLogin();
    if (!r.ok) throw Object.assign(new Error(j.error || "Something went wrong. Try again."), { status: r.status });
    return j;
  }

  let loading = null;
  function load() {
    return (loading ||= (async () => {
      try {
        const next = await api("overview");
        const text = JSON.stringify({ ...next, now: 0 });
        data = next;
        $("#login").classList.add("hidden");
        $("#app").classList.remove("hidden");
        $("#fresh").textContent = "Updated " + new Date().toLocaleTimeString();
        if (text !== lastText) { lastText = text; digest(); render(); }
      } catch (e) {
        if (e.status !== 401) $("#fresh").textContent = "Couldn't update. Trying again soon.";
      }
      loading = null;
    })());
  }

  function digest() {
    rooms = data.rooms.map((r) => ({ ...r, key: r.code, used: Math.max(r.at, r.seen, ...r.tracks.map((t) => t.added)), size: r.tracks.reduce((n, t) => n + t.size, 0), song: r.tracks.find((t) => t.id === r.current) }));
    people = rooms.flatMap((r) => r.members.map((m) => ({ ...m, key: r.code + "/" + m.id, room: r.code, stereo: r.stereo })));
    const all = new Map();
    for (const r of rooms) for (const t of r.tracks) {
      const s = all.get(t.id);
      if (s) { s.rooms.push(r.code); s.added = Math.min(s.added, t.added); } else all.set(t.id, { ...t, key: t.id, rooms: [r.code] });
    }
    // stored, but on no room's list: an upload that is still going or was given up
    for (const f of data.files) if (!all.has(f.id)) all.set(f.id, { key: f.id, id: f.id, name: "Unfinished upload", size: f.size, added: f.at, rooms: [], duration: 0, loose: true });
    songs = [...all.values()];
    for (const [k, list] of [["rooms", rooms], ["people", people], ["songs", songs]]) {
      const there = new Set(list.map((x) => x.key));
      for (const x of picked[k]) if (!there.has(x)) picked[k].delete(x);
    }
  }

  // ---------------------------------------------------------------- lists
  const has = (text, q) => (text || "").toLowerCase().includes(q);
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
  const LISTS = {
    rooms: {
      items: () => rooms, one: "room", search: "Search rooms, people or songs", none: "No rooms yet.",
      filters: () => [["all", "All rooms"], ["on", "Someone in it"], ["off", "Nobody in it"], ["old", "Not used for 7 days"]],
      match: (r, f) => f === "all" || (f === "on" ? r.members.length > 0 : r.members.length === 0 && (f === "off" || data.now - r.used > 7 * 864e5)),
      find: (r, q) => r.code.includes(q) || r.members.some((m) => has(m.name, q)) || r.tracks.some((t) => has(t.name, q)),
      sorts: { busy: ["Most people", (a, b) => b.members.length - a.members.length || b.used - a.used], used: ["Last used", (a, b) => b.used - a.used], size: ["Most storage", (a, b) => b.size - a.size], code: ["Code", (a, b) => a.code.localeCompare(b.code)] },
      title: (r) => el("b", { className: "code", textContent: r.code }),
      lines: (r) => [
        el("span", { className: "small" + (r.members.length ? " live" : " muted"), textContent: r.members.length ? many(r.members.length, "person", "people") + ": " + r.members.map((m) => m.name).join(", ") : "Nobody in it" }),
        el("span", { className: "small muted", textContent: [many(r.tracks.length, "song"), r.size ? size(r.size) : "", r.used ? "last used " + ago(r.used) : ""].filter(Boolean).join(" · ") }),
        r.song && el("span", { className: "small muted", textContent: (r.playing ? "Playing: " : "Paused: ") + r.song.name }),
      ],
      buttons: (r) => [
        r.tracks.length ? button("Songs", () => show("songs", "in:" + r.code)) : null,
        el("a", { className: "pill", textContent: "Open", href: "/" + r.code, target: "_blank", rel: "noopener" }),
        r.playing ? button("Pause", () => pause([r])) : null,
        button("Close", () => closeRooms([r]), "bad"),
      ],
      actions: (l) => [button("Pause", () => pause(l), "", !l.some((r) => r.playing)), button("Close rooms", () => closeRooms(l), "bad", !l.length)],
    },
    people: {
      items: () => people, one: "person", more: "people", search: "Search names", none: "Nobody is connected right now.",
      filters: () => [["all", "All rooms"], ...rooms.filter((r) => r.members.length).map((r) => ["in:" + r.code, "Room " + r.code])],
      match: (p, f) => f === "all" || f === "in:" + p.room,
      find: (p, q) => has(p.name, q),
      sorts: { room: ["Room", (a, b) => a.room.localeCompare(b.room) || a.joined - b.joined], name: ["Name", byName], new: ["Newest", (a, b) => b.joined - a.joined] },
      title: (p) => el("b", { textContent: p.name }),
      lines: (p) => [el("span", { className: "small muted", textContent: [`Room ${p.room}`, STATUS[p.status] || p.status, p.stereo ? "plays the " + SIDE[p.side] : "", "connected " + ago(p.joined)].filter(Boolean).join(" · ") })],
      buttons: (p) => [button("Remove", () => kick([p]), "bad")],
      actions: (l) => [button("Remove from room", () => kick(l), "bad", !l.length)],
    },
    songs: {
      items: () => songs, one: "song", search: "Search songs or who added them", none: "No songs yet.",
      filters: () => [["all", "All rooms"], ...rooms.filter((r) => r.tracks.length).map((r) => ["in:" + r.code, "Room " + r.code]), ...(songs.some((s) => s.loose) ? [["loose", "Unfinished uploads"]] : [])],
      match: (s, f) => f === "all" || (f === "loose" ? !!s.loose : s.rooms.includes(f.slice(3))),
      find: (s, q) => has(s.name, q) || has(s.by, q),
      sorts: { new: ["Newest", (a, b) => b.added - a.added], old: ["Oldest", (a, b) => a.added - b.added], size: ["Biggest", (a, b) => b.size - a.size], name: ["Name", byName] },
      title: (s) => el("b", { textContent: s.name }),
      lines: (s) => [el("span", { className: "small muted", textContent: [s.kind === "youtube" ? "YouTube" : size(s.size), s.duration ? length(s.duration) : "", s.by ? "added by " + s.by : "", s.added ? ago(s.added) : ""].filter(Boolean).join(" · ") }),
        s.rooms.length ? el("span", { className: "small muted", textContent: (s.rooms.length > 1 ? "Rooms " : "Room ") + s.rooms.join(", ") }) : null],
      buttons: () => [],
      actions: (l) => {
        const here = view.songs.filter.startsWith("in:") ? view.songs.filter.slice(3) : "";
        return [button("Add to room…", () => addTo(l), "", !l.some((s) => !s.loose)), here ? button("Remove from " + here, () => removeSongs(l, here), "bad", !l.length) : null, button(here ? "Delete everywhere" : "Delete", () => removeSongs(l), "bad", !l.length)];
      },
    },
  };

  function button(text, run, cls = "", disabled = false) {
    return el("button", { type: "button", className: "pill " + cls, textContent: text, disabled: disabled || busy, onclick: run });
  }
  const shown = () => {
    const L = LISTS[tab], v = view[tab], q = v.q.trim().toLowerCase();
    return L.items().filter((x) => L.match(x, v.filter) && (!q || L.find(x, q))).sort(L.sorts[v.sort][1]);
  };
  // only what you can see gets acted on, so a search never hides something you're about to delete
  const chosen = () => shown().filter((x) => picked[tab].has(x.key));

  function options(select, list, value) {
    const want = JSON.stringify(list);
    if (select.dataset.list !== want) { select.dataset.list = want; select.replaceChildren(...list.map(([v, t]) => el("option", { value: v, textContent: t }))); }
    select.value = value;
  }

  function render() {
    if (!data) return;
    const L = LISTS[tab], v = view[tab];
    for (const [k, n] of [["rooms", rooms.length], ["people", people.length], ["songs", songs.length]]) {
      $("#tab-" + k).setAttribute("aria-selected", String(k === tab));
      $(`#tab-${k} span`).textContent = n.toLocaleString();
    }
    $("#panel").setAttribute("aria-labelledby", "tab-" + tab);
    const share = data.used / data.cap;
    $("#storageText").textContent = `${size(data.used)} of ${data.cap / 1e9} GB`;
    $("#storageBar").style.width = Math.min(100, share * 100) + "%";
    $("#storageBar").classList.toggle("high", share > 0.85);

    const filters = L.filters();
    if (!filters.some(([k]) => k === v.filter)) v.filter = "all";
    options($("#filter"), filters, v.filter);
    options($("#sort"), Object.entries(L.sorts).map(([k, [t]]) => [k, t]), v.sort);
    $("#q").placeholder = L.search;
    $("#q").setAttribute("aria-label", L.search);
    if ($("#q").value !== v.q) $("#q").value = v.q;

    const list = shown();
    const focus = document.activeElement?.dataset?.key;
    $("#list").replaceChildren(...list.map((x) => {
      const box = el("input", { type: "checkbox", checked: picked[tab].has(x.key), onchange: () => { picked[tab][box.checked ? "add" : "delete"](x.key); renderBulk(); } });
      box.dataset.key = x.key;
      box.setAttribute("aria-label", "Select " + (x.name && tab !== "rooms" ? x.name : "room " + x.code));
      return el("li", {}, box, el("div", { className: "what", onclick: () => box.click() }, L.title(x), ...L.lines(x)), el("div", { className: "do" }, ...L.buttons(x)));
    }));
    if (focus) document.querySelector(`#list [data-key="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
    $("#empty").textContent = L.items().length ? "Nothing matches." : L.none;
    $("#empty").classList.toggle("hidden", list.length > 0);
    renderBulk();
  }

  function renderBulk() {
    const L = LISTS[tab], list = shown(), sel = chosen();
    $("#bulk").classList.toggle("hidden", !list.length);
    $("#all").checked = sel.length > 0 && sel.length === list.length;
    $("#all").indeterminate = sel.length > 0 && sel.length < list.length;
    const bytes = sel.reduce((n, x) => n + (x.size || 0), 0);
    $("#count").textContent = sel.length ? `${sel.length.toLocaleString()} selected${bytes ? " · " + size(bytes) : ""}` : `Select all (${many(list.length, L.one, L.more)})`;
    $("#actions").replaceChildren(...L.actions(sel).filter(Boolean));
  }

  function show(name, filter) {
    tab = name;
    if (filter) { view[name].filter = filter; view[name].q = ""; picked[name].clear(); }
    render();
  }

  // ---------------------------------------------------------------- actions
  function toast(text, bad) {
    const t = $("#toast");
    t.textContent = text;
    t.className = "toast" + (bad ? " bad" : "");
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.add("hidden"), 5000);
  }
  function ask({ title, text, yes, danger, rooms: choices }) {
    $("#askTitle").textContent = title;
    $("#askText").textContent = text;
    $("#askYes").textContent = yes;
    $("#askYes").classList.toggle("danger", !!danger);
    $("#askRoom").classList.toggle("hidden", !choices);
    $("#askRoom").replaceChildren(...(choices || []).map((c) => el("option", { value: c, textContent: "Room " + c })));
    const d = $("#ask");
    d.returnValue = "no";
    d.showModal();
    return new Promise((done) => d.addEventListener("close", () => done(d.returnValue === "yes" && (choices ? $("#askRoom").value : true)), { once: true }));
  }
  async function act(what, body, said) {
    if (busy) return;
    busy = true;
    render();
    toast("Working…");
    try { toast(said(await api(what, body))); } catch (e) { toast(e.message, true); }
    busy = false;
    await loading; // one that started before the change would show the old lists
    lastText = "";
    await load();
    render();
  }

  async function closeRooms(list) {
    const codes = list.map((r) => r.code), inside = list.reduce((n, r) => n + r.members.length, 0);
    const gone = songs.filter((s) => s.rooms.length && s.rooms.every((c) => codes.includes(c))).length;
    const text = [inside ? `${many(inside, "person", "people")} will be sent out.` : "Nobody is in " + (list.length === 1 ? "it." : "them."),
      gone ? `${many(gone, "song")} not used in any other room will be deleted.` : "", "This can't be undone."].filter(Boolean).join(" ");
    if (await ask({ title: list.length === 1 ? `Close room ${codes[0]}?` : `Close ${list.length} rooms?`, text, yes: "Close", danger: true })) {
      await act("close", { codes }, (r) => `Closed ${many(r.closed, "room")}`);
    }
  }
  const pause = (list) => act("pause", { codes: list.filter((r) => r.playing).map((r) => r.code) }, (r) => `Paused ${many(r.paused, "room")}`);
  async function kick(list) {
    if (list.length > 1 && !(await ask({ title: `Remove ${list.length} people?`, text: "They can come back with the room's code. To keep people out, close the room.", yes: "Remove", danger: true }))) return;
    await act("kick", { people: list.map((p) => ({ room: p.room, id: p.id })) }, (r) => `Removed ${many(r.removed, "person", "people")}. They can come back with the code.`);
  }
  async function removeSongs(list, room) {
    const what = list.length === 1 ? `“${list[0].name}”` : many(list.length, "song");
    const gone = room ? list.filter((s) => s.rooms.length === 1).length : list.length;
    const one = list.length === 1;
    const text = !room ? `This removes ${one ? "it" : "them"} from every room and deletes the ${one ? "file" : "files"}. This can't be undone.`
      : !gone ? `Other rooms keep ${one ? "it" : "them"}.`
      : `${one ? "It isn't" : gone === list.length ? "They aren't" : many(gone, "song") + (gone === 1 ? " isn't" : " aren't")} in any other room, so the ${gone === 1 ? "file" : "files"} will be deleted too. This can't be undone.`;
    if (await ask({ title: room ? `Remove ${what} from room ${room}?` : `Delete ${what}?`, text, yes: room ? "Remove" : "Delete", danger: true })) {
      await act("remove", { ids: list.map((s) => s.id), ...(room && { room }) }, () => `${room ? "Removed" : "Deleted"} ${many(list.length, "song")}`);
    }
  }
  async function addTo(list) {
    list = list.filter((s) => !s.loose);
    const to = await ask({ title: `Add ${many(list.length, "song")} to a room`, text: "They stay in the rooms they're in now, and use no extra storage.", yes: "Add", rooms: rooms.map((r) => r.code).sort() });
    if (to) await act("add", { to, songs: list.map((s) => ({ id: s.id, room: s.rooms.includes(to) ? to : s.rooms[0] })) }, (r) => `Added ${many(r.added, "song")} to room ${to}` + (r.already ? ` (${r.already} already there)` : ""));
  }

  // ---------------------------------------------------------------- page
  for (const b of document.querySelectorAll("[data-tab]")) b.onclick = () => show(b.dataset.tab);
  $("#q").oninput = () => { view[tab].q = $("#q").value; render(); };
  $("#filter").onchange = () => { view[tab].filter = $("#filter").value; render(); };
  $("#sort").onchange = () => { view[tab].sort = $("#sort").value; render(); };
  $("#all").onchange = () => { for (const x of shown()) picked[tab][$("#all").checked ? "add" : "delete"](x.key); render(); };
  $("#refresh").onclick = async () => { await loading; await load(); };
  $("#logout").onclick = async () => { await api("logout", {}).catch(() => {}); showLogin(); };

  function showLogin() {
    data = null;
    lastText = "";
    $("#list").replaceChildren();
    if ($("#ask").open) $("#ask").close("no");
    $("#app").classList.add("hidden");
    $("#login").classList.remove("hidden");
    $("#password").focus();
  }
  $("#loginForm").onsubmit = async (e) => {
    e.preventDefault();
    $("#loginBtn").disabled = true;
    const err = (t) => { $("#loginErr").textContent = t; $("#loginErr").classList.toggle("hidden", !t); };
    err("");
    try {
      await api("login", { password: $("#password").value });
      $("#password").value = "";
      await loading;
      await load();
    } catch (x) { err(x.status ? x.message : "Couldn't connect. Check your internet and try again."); }
    $("#loginBtn").disabled = false;
  };

  // Every look wakes all the rooms, so only while someone is actually using this page.
  let lastUse = Date.now();
  for (const t of ["pointerdown", "keydown", "scroll"]) addEventListener(t, () => { lastUse = Date.now(); }, { passive: true });
  const watching = () => data && !busy && !document.hidden;
  setInterval(() => { if (watching() && Date.now() - lastUse < 10 * 6e4) load(); }, 10000);
  document.addEventListener("visibilitychange", () => { lastUse = Date.now(); if (watching()) load(); });
  load();
})();
