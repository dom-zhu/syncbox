(() => {
  "use strict";

  const $ = (s) => document.querySelector(s);
  const qs = new URLSearchParams(location.search);
  const SKEW = Number(qs.get("debugskew")) || 0; // testing only: pretend this phone's clock is off
  const MAX_BYTES = 100 * 1024 * 1024; // per song
  const CHUNK = 20 * 1024 * 1024;      // uploaded in 20 MB pieces
  const STORAGE_CAP = 9 * 1000 * 1000 * 1000; // storage limit, shared by all rooms
  const IS_IOS_DEVICE = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  // download big songs only when they're current/next (saves phone memory; iPhones have less to spare)
  const PREFETCH_MAX = (IS_IOS_DEVICE ? 15 : 30) * 1024 * 1024;
  const PREFETCH_TOTAL = (IS_IOS_DEVICE ? 80 : 250) * 1024 * 1024;
  const RESYNC_MS = 20; // if this phone drifts more than this from the shared timeline, it re-locks
  // Songs that would unpack to more than this are played a piece at a time (see longplay.js).
  // Unpacked sound is ~10x the size of an MP3, and iPhones refuse big ones.
  const LONG_AT = (IS_IOS_DEVICE ? 160 : 600) * 1024 * 1024;
  const FORCE_LONG = qs.get("longplay") === "1"; // testing only

  let ctx = null;
  let ws = null;
  let room = "";  // 4-digit code of the room we're in
  let myId = null;
  let myName = localStorage.getItem("name") || "";
  let state = null;
  let members = [];
  let latencyMs = Number(localStorage.getItem("latencyMs")) || 0;

  const isYT = (t) => !!t && t.kind === "youtube";
  const trackById = (id) => state && state.tracks.find((t) => t.id === id);

  // ---------------------------------------------------------------------------
  // Shared clock: estimate (server time - this phone's time) NTP-style over the
  // WebSocket, keeping the fastest round trips, which have the least error.
  // ---------------------------------------------------------------------------
  const clock = { samples: [], offset: 0, rtt: null, ready: false };
  const nowLocal = () => performance.timeOrigin + performance.now() + SKEW;
  const serverNow = () => nowLocal() + clock.offset;
  const serverToPerf = (s) => s - clock.offset - SKEW - performance.timeOrigin;
  const perfToServer = (p) => p + performance.timeOrigin + SKEW + clock.offset;

  function onPong(m) {
    const t1 = nowLocal();
    const rtt = t1 - m.t0;
    if (!(rtt >= 0 && rtt < 5000)) return;
    clock.samples.push({ rtt, off: m.s - (m.t0 + t1) / 2, at: t1 });
    clock.samples = clock.samples.filter((x) => x.at > t1 - 120000).slice(-60);
    const best = [...clock.samples].sort((a, b) => a.rtt - b.rtt)
      .slice(0, Math.max(1, Math.ceil(clock.samples.length / 4)));
    clock.offset = best.reduce((a, b) => a + b.off, 0) / best.length;
    clock.rtt = best[0].rtt;
    if (!clock.ready && clock.samples.length >= 6) {
      clock.ready = true;
      reconcile();
    }
  }

  let pingTimer = null;
  function startPinging() {
    clearTimeout(pingTimer);
    let n = 0;
    const tick = () => {
      send({ type: "ping", t0: nowLocal() });
      n++;
      pingTimer = setTimeout(tick, n < 15 ? 100 : 2000);
    };
    tick();
  }

  // ---------------------------------------------------------------------------
  // Audio timing. getOutputTimestamp() says which audio-clock time is coming
  // out of the speaker at which moment, so output latency is accounted for.
  // ---------------------------------------------------------------------------
  function outTS() {
    if (ctx.getOutputTimestamp) {
      const t = ctx.getOutputTimestamp();
      if (t && t.performanceTime > 0 && t.contextTime > 0) return { c: t.contextTime, p: t.performanceTime };
    }
    const lat = ctx.outputLatency || ctx.baseLatency || 0;
    return { c: ctx.currentTime, p: performance.now() + lat * 1000 };
  }

  // Audio-clock time at which to schedule a sample so it is HEARD at server time S.
  function ctxAtServer(S) {
    const t = outTS();
    return t.c + (serverToPerf(S) - latencyMs - t.p) / 1000;
  }

  let player = null; // { src, startCtx, offset, id, playId }
  let errWin = [];
  let lastRestart = 0;
  let lastErr = null;
  let resyncs = 0;

  // Start a song (a whole AudioBuffer, or a long one played a piece at a time)
  // at audio-clock time c, x seconds in. Both kinds stop()/disconnect() alike.
  function playSong(buf, c, x) {
    if (buf.isLong) return buf.play(ctx, router.bus, c, x);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(router.bus);
    src.start(c, x);
    return src;
  }

  function stopPlayer() {
    if (!player) return;
    player.src.onended = null;
    try { player.src.stop(); } catch {}
    try { player.src.disconnect(); } catch {}
    player = null;
  }

  function startPlayer() {
    const buf = buffers.get(state.current);
    let S = Math.max(state.startAt, serverNow() + 120);
    let c = ctxAtServer(S);
    const minC = ctx.currentTime + 0.06;
    if (c < minC) { S += (minC - c) * 1000; c = minC; }
    const x = (S - state.startAt) / 1000;
    if (x >= buf.duration - 0.05) { stopPlayer(); return; }

    const src = playSong(buf, c, x);
    // swap over at exactly the same instant so a re-lock is a tiny jump, not a gap
    if (player) {
      try { player.src.stop(c); } catch {}
    }
    player = { src, startCtx: c, offset: x, id: state.current, playId: state.playId };
    src.onended = () => { if (player && player.src === src) player = null; };
    errWin = [];
    lastRestart = performance.now();
  }

  // ---------------------------------------------------------------------------
  // Stereo split: a 2x2 mixer. Left phones send the song's LEFT channel to both
  // of their speakers, right phones the RIGHT channel. No added delay.
  // ---------------------------------------------------------------------------
  let router = null;
  function makeRouter() {
    const bus = ctx.createGain();
    bus.channelCount = 2;
    bus.channelCountMode = "explicit";
    bus.channelInterpretation = "speakers"; // mono files get copied to both sides
    const split = ctx.createChannelSplitter(2);
    const merge = ctx.createChannelMerger(2);
    bus.connect(split);
    const g = {};
    // g.XY = input channel X -> output channel Y
    for (const [k, from, to] of [["LL", 0, 0], ["RL", 1, 0], ["LR", 0, 1], ["RR", 1, 1]]) {
      g[k] = ctx.createGain();
      split.connect(g[k], from);
      g[k].connect(merge, 0, to);
    }
    const master = ctx.createGain(); // room-wide master volume
    merge.connect(master);
    master.connect(ctx.destination);
    router = { bus, g, master, side: null };
    applyRouting();
    applyVolume(true);
  }
  const roomVolume = () => (state && typeof state.volume === "number" ? state.volume : 1);
  function applyVolume(instant) {
    if (!router) return;
    const v = volDragging ? Number($("#vol").value) / 100 : roomVolume();
    const gain = v * v; // feels more even than a straight line
    if (instant) router.master.gain.value = gain;
    else router.master.gain.setTargetAtTime(gain, ctx.currentTime, 0.03);
  }
  let volDragging = false;
  const SIDE_MIX = {
    L: { LL: 1, RL: 0, LR: 1, RR: 0 },
    R: { LL: 0, RL: 1, LR: 0, RR: 1 },
    full: { LL: 1, RL: 0, LR: 0, RR: 1 },
  };
  const me = () => members.find((m) => m.id === myId);
  function rememberSide() {
    const m = me();
    if (m && m.side) { lastSide = m.side; sessionStorage.setItem("side", m.side); }
  }
  function effectiveSide() {
    if (!state || !state.stereo || members.length < 2) return "full";
    const m = me();
    return m && (m.side === "L" || m.side === "R") ? m.side : "full";
  }
  function applyRouting() {
    if (!router) return;
    const side = effectiveSide();
    if (side === router.side) return;
    router.side = side;
    const mix = SIDE_MIX[side];
    for (const k in mix) router.g[k].gain.setTargetAtTime(mix[k], ctx.currentTime, 0.02);
  }

  // The next song is queued on the audio clock to start the instant this one ends.
  // That way it plays on time even if the phone's screen is off and the page's
  // code is paused.
  let preNext = null; // { src, id, startAt, startCtx }
  function cancelPreNext() {
    if (!preNext) return;
    try { preNext.src.stop(); } catch {}
    try { preNext.src.disconnect(); } catch {}
    preNext = null;
  }
  function schedulePreNext() {
    if (!ctx || !state || !state.playing || ctx.state !== "running" || !clock.ready || isYT(curTrack())) { cancelPreNext(); return; }
    const ids = state.tracks.map((t) => t.id);
    const nextId = ids[ids.indexOf(state.current) + 1];
    const d = curDuration();
    const buf = nextId && buffers.get(nextId);
    if (!buf || !d) { cancelPreNext(); return; }
    const at = state.startAt + d * 1000;
    if (preNext && preNext.id === nextId && Math.abs(preNext.startAt - at) < 2) {
      if (ctx.currentTime > preNext.startCtx - 0.3) return; // already (about to be) playing: leave it alone
      // still right; re-aim only if this phone's clock estimate moved noticeably
      if (Math.abs(ctxAtServer(at) - preNext.startCtx) < 0.01) return;
    }
    cancelPreNext();
    const c = ctxAtServer(at);
    if (c < ctx.currentTime + 0.2) return; // too close / already past; normal path will handle it
    const src = playSong(buf, c, 0);
    preNext = { src, id: nextId, startAt: at, startCtx: c };
  }

  // ---------------------------------------------------------------------------
  // YouTube: the official embedded player, steered onto the shared timeline.
  // The player only reports its position now and then, so we timestamp each
  // new report and keep the least-delayed ones (same trick as the clock sync).
  // After a seek a video takes a moment to restart, so we aim a little ahead
  // and learn how far ahead works on this phone.
  // ---------------------------------------------------------------------------
  let yt = null, ytReady = false, ytApi = null, ytLoadedId = null, ytState = -1, ytError = null;
  let ytBlocked = false, ytLastVol = -1, ytLastErr = null, ytRelocks = 0, ytSamples = [], ytLastV = null;
  let ytLockKey = "", ytLocked = false, ytFixes = 0, ytFarSince = 0;
  let ytSeekLead = 0.15;  // learned per phone: how long after "play" the video actually starts
  let ytPrime = 1.3;      // seconds a phone gets to load the right spot before a lined-up start
  let ytPlan = null;      // a lined-up start in progress: { phase, fireAt (server ms), pos, timer, firedAt }
  let ytWeMuted = false, ytPrimeAskedAt = 0, ytVerifyAfter = 0, ytHoldUntil = 0, ytHoldTimer = null;
  const ytDurSent = new Set();
  // what the player should REPORT at server time S (it reports a little ahead of what you hear)
  const ytOutLat = () => (ctx ? ctx.outputLatency || ctx.baseLatency || 0 : 0) + latencyMs / 1000;
  const ytPosAt = (S) => (S - state.startAt) / 1000 + ytOutLat();

  function loadYTApi() {
    if (window.YT && window.YT.Player) return Promise.resolve();
    if (!ytApi) ytApi = new Promise((res, rej) => {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { if (prev) prev(); res(); };
      const sc = document.createElement("script");
      sc.src = "https://www.youtube.com/iframe_api";
      sc.onerror = () => { ytApi = null; rej(new Error("YouTube didn't load")); };
      document.head.appendChild(sc);
    });
    return ytApi;
  }
  function ensureYT() {
    if (yt) return;
    yt = "loading";
    loadYTApi().then(() => {
      const el = document.createElement("div");
      $("#ytBox").replaceChildren(el);
      yt = new YT.Player(el, {
        width: "100%", height: "100%",
        playerVars: { playsinline: 1, controls: 1, rel: 0, fs: 0, iv_load_policy: 3, disablekb: 1 },
        events: {
          onReady: () => { ytReady = true; ytTick(); },
          onStateChange: (e) => {
            ytState = e.data;
            if (e.data !== 1) { ytSamples = []; ytLastV = null; }
            if (e.data === 1) { ytBlocked = false; ytPrimeAskedAt = 0; }
            if (e.data === 1 && ytPlan && ytPlan.phase === "fired" && !ytPlan.startedIn) {
              // how long did "play" take? much longer than usual = it wasn't done loading: allow more next time
              ytPlan.startedIn = (performance.now() - ytPlan.firedAt) / 1000;
              if (ytPlan.startedIn > ytSeekLead + 0.3) {
                ytPlan.slow = true;
                ytPrime = Math.min(5, ytPrime + (ytPlan.startedIn - ytSeekLead) + 0.3);
              }
            }
            if (ytPlan && ytPlan.phase !== "armed" && ytPlan.phase !== "fired") ytPlanStep();
            ytTick(); updateStatus();
          },
          onError: (e) => { ytError = e.data; updateStatus(); },
        },
      });
    }).catch(() => { yt = null; ytError = "load"; updateStatus(); });
  }
  function ytCancelPlan() {
    if (ytPlan) clearTimeout(ytPlan.timer);
    ytPlan = null;
    clearTimeout(ytHoldTimer);
    ytHoldUntil = 0;
  }
  function resetYT() {
    ytCancelPlan();
    try { if (yt && yt.destroy) yt.destroy(); } catch {}
    yt = null; ytReady = false; ytLoadedId = null; ytState = -1; ytError = null;
    ytSamples = []; ytBlocked = false; ytPrimeAskedAt = 0; ytLastVol = -1; ytLockKey = ""; ytWeMuted = false;
    if (isYT(curTrack())) ensureYT();
  }
  // record each time the reported position changes
  setInterval(() => {
    if (!ytReady || ytState !== 1) return;
    const v = yt.getCurrentTime();
    if (v !== ytLastV) {
      ytLastV = v;
      ytSamples.push({ v, t: performance.now() });
      if (ytSamples.length > 40) ytSamples.shift();
    }
  }, 20);
  // the reports arrive late by varying amounts; the least-late ones are the truth
  function ytEstimate() {
    if (ytSamples.length < 3) return null;
    let best = -Infinity;
    for (const s of ytSamples) best = Math.max(best, s.v - s.t / 1000);
    return best + performance.now() / 1000;
  }

  // ---- lined-up start: pause -> jump to the right spot (silently) -> press play at the exact moment ----
  function ytAlign() {
    if (!state || !state.playing) return;
    ytCancelPlan();
    ytSamples = []; ytLastV = null;
    ytPlan = { phase: null, fireAt: Math.max(state.startAt, serverNow() + ytPrime * 1000), pos: 0, timer: null };
    ytPlanStep();
  }
  function ytPlanStep() {
    const p = ytPlan;
    if (!p || !ytReady) return;
    if (ytState === 5 || ytState === -1) { // never started: play it muted so it loads, then pause it
      if (p.phase !== "priming") {
        p.phase = "priming";
        yt.mute(); ytWeMuted = true;
        yt.playVideo();
        if (!ytPrimeAskedAt) ytPrimeAskedAt = performance.now();
      }
      return;
    }
    if (ytState === 1 || ytState === 3) { // playing/loading: pause first
      if (p.phase !== "pausing" && !(p.phase === "priming" && ytState === 3)) { p.phase = "pausing"; yt.pauseVideo(); }
      return;
    }
    if (ytState === 2 || ytState === 0) { // paused: jump (stays paused and loads) and arm the start
      if (ytWeMuted) { yt.unMute(); ytWeMuted = false; }
      if (p.fireAt - serverNow() < 400) p.fireAt = serverNow() + ytPrime * 1000; // took too long: new start time
      p.pos = ytPosAt(p.fireAt);
      yt.seekTo(Math.max(0, p.pos), true);
      p.phase = "armed";
      clearTimeout(p.timer);
      p.timer = setTimeout(ytFire, Math.max(0, p.fireAt - serverNow() - ytSeekLead * 1000));
    }
  }
  function ytFire() {
    const p = ytPlan;
    if (!p || p.phase !== "armed") return;
    p.phase = "fired";
    p.firedAt = performance.now();
    yt.playVideo();
    ytVerifyAfter = performance.now() + Math.max(0, p.fireAt - serverNow()) + 1200;
  }

  function ytStatus() {
    const t = curTrack();
    if (ytError) return "error";
    if (!ytReady || ytLoadedId !== t.videoId) return "loading";
    if (state.playing && clock.ready && serverNow() > state.startAt + 500) {
      const d = curDuration();
      if (!d || serverNow() < state.startAt + d * 1000) {
        if (ytBlocked) return "needtap";
        if ((ytPlan && ytPlan.phase !== "fired") || performance.now() < ytHoldUntil) return "lining";
        if (ytState === 1) return ytFarSince ? "ad" : "playing";
        if (ytState === 3) return "loading";
        return "stuck";
      }
    }
    return "ready";
  }

  function ytTick() {
    const t = state && curTrack();
    const active = isYT(t);
    $("#ytWrap").classList.toggle("hidden", !active);
    if (!active) {
      ytCancelPlan();
      if (ytReady && (ytState === 1 || ytState === 3)) yt.pauseVideo();
      return;
    }
    ensureYT();
    if (!ytReady) return;
    if (ytLoadedId !== t.videoId) {
      ytCancelPlan();
      ytLoadedId = t.videoId;
      ytError = null; ytSamples = []; ytLastErr = null; ytPrimeAskedAt = 0; ytBlocked = false; ytLockKey = "";
      yt.cueVideoById({ videoId: t.videoId, startSeconds: 0 });
      return;
    }
    const vol = Math.round(roomVolume() ** 2 * 100);
    if (vol !== ytLastVol) { yt.setVolume(vol); ytLastVol = vol; }
    const d = yt.getDuration();
    if (d > 0 && !t.duration && !ytDurSent.has(t.id)) { ytDurSent.add(t.id); send({ type: "duration", id: t.id, duration: d }); }

    const now = performance.now();
    if (!state.playing || !clock.ready) {
      ytCancelPlan();
      ytLocked = false; ytLastErr = null; ytBlocked = false; ytPrimeAskedAt = 0; ytLockKey = ""; ytFarSince = 0;
      if (ytState === 1 || ytState === 3) yt.pauseVideo();
      else if (ytState === 2 && Math.abs(yt.getCurrentTime() - state.pausePos) > 0.5) yt.seekTo(state.pausePos, true); // stays paused, ready to go
      return;
    }
    const dur = t.duration || d;
    if (dur && (serverNow() - state.startAt) / 1000 >= dur - 0.3) return; // finishing; room moves on

    // new start / seek / song: do a lined-up start
    const key = t.id + ":" + state.playId;
    if (key !== ytLockKey) { ytLockKey = key; ytLocked = false; ytFixes = 0; ytFarSince = 0; ytAlign(); return; }

    // phones (mostly iPhones) won't play a video until it's been tapped once
    if (ytPrimeAskedAt && now - ytPrimeAskedAt > 3500 && ytState !== 1) ytBlocked = true;
    if (ytPlan && ytPlan.phase === "fired" && now - ytPlan.firedAt > 2500 && (ytState === 2 || ytState === 5)) ytBlocked = true;

    if (ytPlan && ytPlan.phase !== "fired") { if (ytPlan.phase !== "armed") ytPlanStep(); return; }
    if (now < ytHoldUntil) return; // short pause in progress
    if (ytState === 2 || ytState === 5 || ytState === 0 || ytState === -1) {
      // stopped when it should be playing (someone tapped pause on the video, etc.)
      if (!ytBlocked && (!ytPlan || now - ytPlan.firedAt > 2500)) ytAlign();
      return;
    }
    if (ytState !== 1 || now < ytVerifyAfter) return;
    const est = ytEstimate();
    if (est == null) return;
    const err = est - ytPosAt(serverNow());
    ytLastErr = err;
    const a = Math.abs(err);

    if (ytPlan && ytPlan.phase === "fired") { // first check after a lined-up start: learn this phone's start delay
      if (a < 1 && !ytPlan.slow) ytSeekLead = Math.min(1.5, Math.max(0, ytSeekLead - err * 0.8));
      ytPlan = null;
    }
    if (a > 5) { // probably an ad: give it time before touching anything
      if (!ytFarSince) ytFarSince = now;
      if (now - ytFarSince < 8000) return;
    }
    ytFarSince = 0;
    if (ytLocked) { // locked in: leave it alone unless it's clearly out (> 1 s)
      if (a > 1) { ytLocked = false; ytFixes = 1; ytRelocks++; ytAlign(); }
      return;
    }
    if (a <= 0.035 || ytFixes >= 3) { ytLocked = true; return; }
    ytFixes++;
    ytRelocks++;
    if (err > 0 && err < 1.5) { // ahead: pause for exactly that long, then carry on
      yt.pauseVideo();
      ytHoldUntil = now + err * 1000 + 1400;
      clearTimeout(ytHoldTimer);
      ytHoldTimer = setTimeout(() => { yt.playVideo(); ytVerifyAfter = performance.now() + 1200; }, err * 1000);
    } else {
      ytAlign(); // behind: line up again while paused
    }
  }
  setInterval(() => { if (state) ytTick(); }, 250);

  function reconcile() {
    if (!ctx || !state) return;
    ytTick();
    if (isYT(curTrack())) { stopPlayer(); cancelPreNext(); return; }
    const want = state.playing && state.current && buffers.has(state.current) &&
      ctx.state === "running" && clock.ready;
    if (!want) { stopPlayer(); cancelPreNext(); return; }
    if (player && player.id === state.current && player.playId === state.playId) { schedulePreNext(); return; }
    // the song we queued in advance is the one that should be playing now: adopt it
    if (preNext && preNext.id === state.current && Math.abs(preNext.startAt - state.startAt) < 5) {
      const p = preNext;
      preNext = null;
      if (player) { player.src.onended = null; try { player.src.stop(p.startCtx); } catch {} }
      player = { src: p.src, startCtx: p.startCtx, offset: 0, id: p.id, playId: state.playId, queued: true };
      p.src.onended = () => { if (player && player.src === p.src) player = null; };
      errWin = [];
      lastRestart = performance.now();
      schedulePreNext();
      return;
    }
    // this song is already over: the queued next one (if any) is playing; wait for the room to catch up
    const d = curDuration();
    if (d && serverNow() >= state.startAt + d * 1000 - 100) { schedulePreNext(); return; }
    cancelPreNext();
    startPlayer();
    schedulePreNext();
  }

  // Keep checking: is what this speaker is playing right now where the shared
  // timeline says it should be? If not (clock drift, phone hiccup), re-lock.
  setInterval(() => {
    if (!player || !state || !state.playing || !ctx || ctx.state !== "running") return;
    const t = outTS();
    if (t.c < player.startCtx + 0.3) return;
    const actual = player.offset + (t.c - player.startCtx);
    const expected = (perfToServer(t.p + latencyMs) - state.startAt) / 1000;
    const err = actual - expected;
    lastErr = err;
    errWin.push(err);
    if (errWin.length > 5) errWin.shift();
    if (errWin.length >= 3 && performance.now() - lastRestart > 2000) {
      const med = [...errWin].sort((a, b) => a - b)[errWin.length >> 1];
      if (Math.abs(med) * 1000 > RESYNC_MS) {
        resyncs++;
        startPlayer();
        schedulePreNext();
      }
    }
  }, 400);

  // ---------------------------------------------------------------------------
  // Songs: download every song in the background; decode the current + next.
  // ---------------------------------------------------------------------------
  const raw = new Map();      // id -> Promise<ArrayBuffer>
  const buffers = new Map();  // id -> AudioBuffer
  const decoding = new Map(); // id -> Promise<AudioBuffer>
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function fetchRaw(id) {
    if (!raw.has(id)) {
      const p = (async () => {
        for (let i = 0; i < 40; i++) {
          try {
            const r = await fetch("/api/song/" + id);
            if (r.ok) return await r.arrayBuffer();
            if (r.status !== 404) throw new Error(`download failed (HTTP ${r.status})`);
          } catch (e) {
            if (i > 5) throw new Error(/download/.test(e.message) ? e.message : `download failed (${e.message || e.name})`);
          }
          await sleep(1500);
        }
        throw new Error("song file is missing on the server");
      })();
      p.catch(() => raw.delete(id));
      raw.set(id, p);
    }
    return raw.get(id);
  }

  // Each audio engine gets a number; work started by an engine that has since
  // been replaced (Fix sound) is ignored instead of being reported as an error.
  let engineGen = 0;
  function decodeOn(c, buf) {
    return new Promise((res, rej) => {
      let done = false;
      const ok = (b) => { if (!done) { done = true; b ? res(b) : rej(new Error("decoder returned nothing")); } };
      const bad = (e) => { if (!done) { done = true; rej(e || new Error("decode failed")); } };
      try {
        const r = c.decodeAudioData(buf, ok, bad);
        if (r && r.then) r.then(ok, bad);
      } catch (e) { bad(e); }
    });
  }
  async function decodeBytes(ab, type) {
    const info = window.LongPlay && LongPlay.probe(ab);
    const unpacked = info ? info.duration * ctx.sampleRate * info.channels * 4 : 0;
    if (info && (FORCE_LONG || unpacked > LONG_AT)) return LongPlay.open(ab, info);
    try {
      return await decodeOn(ctx, ab.slice(0));
    } catch (e1) {
      // most likely out of memory: play it a piece at a time instead
      if (info) { try { return await LongPlay.open(ab, info); } catch (e) { console.error(e); } }
      // backup: decode in a separate, offline engine (works around some iPhone audio-engine states)
      const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (OAC) {
        try { return await decodeOn(new OAC(2, 1, ctx.sampleRate), ab.slice(0)); } catch {}
      }
      const name = (e1 && (e1.name || e1.message)) || "error";
      const mbs = (ab.byteLength / 1e6).toFixed(0);
      // (iPhones report "out of memory" and "can't read this" with the same error)
      throw new Error(`this phone couldn't unpack this song (${type || "unknown type"}, ${mbs} MB). If it's long, try it as an MP3`);
    }
  }
  function ensureDecoded(id) {
    if (buffers.has(id)) return Promise.resolve(buffers.get(id));
    const cur = decoding.get(id);
    if (cur && cur.gen === engineGen) return cur.p;
    const gen = engineGen;
    const entry = { gen, p: null };
    entry.p = (async () => {
      const ab = await fetchRaw(id);
      const t = trackById(id);
      const b = await decodeBytes(ab, t && t.type);
      if (gen === engineGen) buffers.set(id, b);
      return b;
    })();
    entry.p.finally(() => { if (decoding.get(id) === entry) decoding.delete(id); }).catch(() => {});
    decoding.set(id, entry);
    return entry.p;
  }

  async function loadCurrent() {
    if (!ctx || !state) return;
    const ids = state.tracks.map((t) => t.id);
    const id = state.current;
    const next = ids[ids.indexOf(id) + 1];
    const keep = new Set([id, next]);
    for (const k of [...buffers.keys()]) if (!keep.has(k)) buffers.delete(k);
    for (const k of [...raw.keys()]) {
      const tk = trackById(k);
      if (!tk || (!keep.has(k) && (tk.size || 0) > PREFETCH_MAX)) raw.delete(k);
    }
    if (preNext && !keep.has(preNext.id)) cancelPreNext();
    lastLoadTry = performance.now();
    if (!id) { updateStatus(); return; }
    const nextIsAudio = next && !isYT(trackById(next));
    if (isYT(trackById(id))) {
      ensureYT();
      ytTick();
      updateStatus();
      if (nextIsAudio) ensureDecoded(next).catch(() => {});
      return;
    }
    loadError = false;
    updateStatus();
    const gen = engineGen;
    try {
      const b = await ensureDecoded(id);
      if (gen !== engineGen || !state || state.current !== id) return;
      loadError = false;
      loadErrorWhy = "";
      const t = state.tracks.find((t) => t.id === id);
      if (t && !t.duration) send({ type: "duration", id, duration: b.duration });
      reconcile();
      updateStatus();
      if (nextIsAudio) ensureDecoded(next).then(() => schedulePreNext()).catch(() => {});
    } catch (e) {
      console.error(e);
      if (gen === engineGen && state && state.current === id && !buffers.has(id)) {
        loadError = true;
        loadErrorWhy = (e && e.message) || "unknown error";
        updateStatus();
      }
    }
  }

  let prefetching = false;
  async function prefetchAll() {
    if (prefetching) return;
    prefetching = true;
    try {
      for (;;) {
        let cached = 0;
        for (const k of raw.keys()) cached += (trackById(k) || {}).size || 0;
        if (cached > PREFETCH_TOTAL) break;
        const t = state && state.tracks.find((t) => !isYT(t) && !raw.has(t.id) && (t.size || 0) <= PREFETCH_MAX);
        if (!t) break;
        await fetchRaw(t.id).catch(() => {});
        if (!raw.has(t.id)) break; // failed; try again on next update
      }
    } finally {
      prefetching = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Connection
  // ---------------------------------------------------------------------------
  function send(m) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(m));
  }

  let retry = 0;
  let lastMsgAt = 0;
  let connectedAt = 0;
  let reconnectTimer = null;
  const CID = sessionStorage.getItem("cid") || Math.random().toString(36).slice(2, 10);
  sessionStorage.setItem("cid", CID);
  let lastSide = sessionStorage.getItem("side") || "";
  function connect() {
    clearTimeout(reconnectTimer);
    const proto = location.protocol === "https:" ? "wss" : "ws";
    ws = new WebSocket(`${proto}://${location.host}/api/ws?room=${room}&name=${encodeURIComponent(myName)}&cid=${CID}&side=${lastSide}`);
    connectedAt = lastMsgAt = performance.now();
    let opened = false;
    ws.onopen = () => {
      opened = true;
      retry = 0;
      $("#conn").textContent = "Connected";
      send({ type: "hello" });
      startPinging();
      sentStatus = null;
      updateStatus();
    };
    ws.onmessage = (ev) => {
      lastMsgAt = performance.now();
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === "pong") onPong(m);
      else if (m.type === "welcome") { myId = m.you; members = m.members || []; rememberSide(); applyState(m.state); renderMembers(); applyRouting(); renderStereo(); }
      else if (m.type === "closed" || m.type === "kicked") sentAway(m.type);
      else if (m.type === "state") applyState(m.state);
      else if (m.type === "members") { members = m.members || []; rememberSide(); renderMembers(); applyRouting(); renderStereo(); }
    };
    ws.onclose = (ev) => {
      if (ev.code === 4003 || ev.code === 4004) { sentAway(ev.code === 4004 ? "closed" : "kicked"); return; }
      $("#conn").textContent = "Reconnecting…";
      clearTimeout(pingTimer);
      // can't get in at all: was the room closed while this phone was away?
      if (!opened) fetch("/api/room?room=" + room).then((r) => { if (r.status === 404) sentAway("closed"); }).catch(() => {});
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, Math.min(4000, 300 * 2 ** retry++));
    };
  }
  // the room was closed, or this phone was removed from it: back to the start page, which says why
  let leaving = false;
  function sentAway(why) {
    if (leaving) return;
    leaving = true;
    clearTimeout(reconnectTimer);
    clearTimeout(pingTimer);
    if (ws) ws.onclose = ws.onmessage = null;
    if (why === "closed") forgetRoom(room);
    sessionStorage.setItem("away", JSON.stringify([why, room]));
    location.href = "/" + location.search;
  }
  function reconnectNow() {
    if (leaving) return;
    if (ws) {
      ws.onclose = ws.onmessage = ws.onopen = null;
      try { ws.close(); } catch {}
    }
    clearTimeout(pingTimer);
    $("#conn").textContent = "Reconnecting…";
    connect();
  }

  function updateMediaSession() {
    if (!("mediaSession" in navigator) || !state) return;
    const t = curTrack();
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: t ? t.name : "SyncBox", artist: "SyncBox", album: t && t.by ? "added by " + t.by : "" });
      navigator.mediaSession.playbackState = state.playing ? "playing" : "paused";
    } catch {}
  }
  if ("mediaSession" in navigator) {
    const h = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch {} };
    h("play", () => send({ type: "play" }));
    h("pause", () => send({ type: "pause" }));
    h("nexttrack", () => send({ type: "next" }));
    h("previoustrack", () => send({ type: "prev" }));
  }

  function applyState(s) {
    state = s;
    renderStorage();
    applyVolume();
    if (!volDragging) $("#vol").value = Math.round(roomVolume() * 100);
    updateMediaSession();
    applyRouting();
    renderStereo();
    renderTracks();
    loadCurrent();
    prefetchAll();
    reconcile();
  }

  let myStatus = "joining";
  let sentStatus = null;
  let loadError = false;
  let loadErrorWhy = "";
  let lastLoadTry = 0;
  let stalled = false;
  function computeStatus() {
    if (!ctx || ctx.state !== "running" || stalled) return "muted";
    if (!state || !state.current) return "idle";
    if (isYT(curTrack())) return ytStatus();
    if (loadError) return "error";
    if (!buffers.has(state.current)) return "loading";
    if (state.playing && clock.ready && serverNow() > state.startAt + 500) {
      const d = curDuration();
      if (!d || serverNow() < state.startAt + d * 1000) return player ? "playing" : "stuck";
    }
    return "ready";
  }
  function updateStatus() {
    const s = computeStatus();
    const changed = s !== myStatus;
    myStatus = s;
    if (s !== sentStatus && ws && ws.readyState === 1) {
      sentStatus = s;
      send({ type: "status", status: s });
    }
    if (changed) renderMembers();
  }

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------
  const fmt = (sec) => {
    sec = Math.max(0, Math.floor(sec || 0));
    return Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
  };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const curTrack = () => state && state.tracks.find((t) => t.id === state.current);
  const curDuration = () => {
    const t = curTrack();
    return (t && t.duration) || (buffers.get(state && state.current) || {}).duration ||
      (isYT(t) && ytReady && ytLoadedId === t.videoId ? yt.getDuration() || 0 : 0);
  };
  const curPos = () => {
    if (!state) return 0;
    const p = state.playing ? (serverNow() - state.startAt) / 1000 : state.pausePos;
    const d = curDuration();
    return Math.max(0, d ? Math.min(p, d) : p);
  };

  // The song list. Its order is the play order, shared by everyone; sorting,
  // filtering and searching only change what this phone shows.
  const view = { sort: "order", filter: "all", q: "", selecting: false, picked: new Set() };
  let drag = null;     // { li, id, y, timer } while a song is being dragged
  let listSig = "";
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  // exact once a phone has loaded the song; until then the file's own claim (never used for timing)
  const lengthOf = (t) => t.duration || t.about || 0;
  const SORTS = {
    name: byName,
    new: (a, b) => (b.added || 0) - (a.added || 0) || b.i - a.i,
    long: (a, b) => lengthOf(b) - lengthOf(a),
    short: (a, b) => (lengthOf(a) || Infinity) - (lengthOf(b) || Infinity) || 0, // unknown lengths last
    big: (a, b) => (b.size || 0) - (a.size || 0),
    by: (a, b) => (a.by || "").localeCompare(b.by || "") || byName(a, b),
  };
  function shownTracks() {
    const words = view.q.toLowerCase().split(/\s+/).filter(Boolean);
    const list = state.tracks.map((t, i) => ({ ...t, i })).filter((t) => {
      if (view.filter === "up" && isYT(t)) return false;
      if (view.filter === "yt" && !isYT(t)) return false;
      if (view.filter.startsWith("by:") && (t.by || "") !== view.filter.slice(3)) return false;
      const text = `${t.name} ${t.by || ""} ${t.author || ""}`.toLowerCase();
      return words.every((w) => text.includes(w));
    });
    return SORTS[view.sort] ? list.sort(SORTS[view.sort]) : list;
  }
  function renderFilter() {
    const people = [...new Set(state.tracks.map((t) => t.by).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    if (view.filter.startsWith("by:") && !people.includes(view.filter.slice(3))) view.filter = "all";
    const opts = [["all", "All songs"], ["up", "Uploads"], ["yt", "YouTube"], ...people.map((p) => ["by:" + p, "By " + p])];
    const html = opts.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join("");
    const sel = $("#filter");
    if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; }
    sel.value = view.filter;
  }
  const GRIP = '<svg viewBox="0 0 24 24" aria-hidden="true"><path stroke="currentColor" stroke-width="2.5" stroke-linecap="round" d="M5 9h14M5 15h14"/></svg>';
  const TICK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" d="m5 13 5 5 9-11"/></svg>';
  function renderTracks() {
    if (!state || drag) return; // (redrawn when the drag ends)
    for (const id of view.picked) if (!trackById(id)) view.picked.delete(id);
    // state arrives often (e.g. while someone slides the volume): only redraw real changes
    const sig = JSON.stringify([state.tracks, state.current, view, [...view.picked]]);
    if (sig === listSig) return;
    listSig = sig;
    const total = state.tracks.length;
    renderFilter();
    const list = shownTracks();
    $("#songCount").textContent = total ? `(${total})` : "";
    $("#noTracks").classList.toggle("hidden", !!total);
    $("#noMatch").classList.toggle("hidden", !total || !!list.length);
    $("#tools").classList.toggle("hidden", !total);
    $("#selectBtn").classList.toggle("hidden", view.selecting);
    $("#useOrder").classList.toggle("hidden", view.sort === "order" || view.filter !== "all" || !!view.q.trim() || view.selecting);
    $("#selBar").classList.toggle("hidden", !view.selecting);
    const n = view.picked.size;
    $("#selSend").textContent = n ? `Send ${n}…` : "Send…";
    $("#selSend").disabled = $("#selDel").disabled = !n;
    $("#selAll").textContent = list.length && list.every((t) => view.picked.has(t.id)) ? "None" : "All";
    const canDrag = !view.selecting && view.sort === "order" && view.filter === "all" && !view.q.trim() && total > 1;
    const ul = $("#tracks");
    ul.innerHTML = "";
    for (const t of list) {
      const li = document.createElement("li");
      li.dataset.id = t.id;
      li.className = "track" + (t.id === state.current ? " active" : "") + (view.picked.has(t.id) ? " picked" : "");
      const facts = [lengthOf(t) ? fmt(lengthOf(t)) : "–:––"];
      if (view.sort === "big" && t.size) facts.push(mb(t.size));
      if (t.by) facts.push("added by " + esc(t.by));
      li.innerHTML = `${view.selecting ? `<span class="check">${TICK}</span>` : canDrag ? `<span class="grip" title="Drag to rearrange">${GRIP}</span>` : ""}
        <div class="meta"><div class="name">${esc(t.name)}</div>
        <div class="muted small">${isYT(t) ? '<span class="ytBadge">YouTube</span> ' : ""}${facts.join(" · ")}</div></div>
        ${view.selecting ? "" : '<button class="del" aria-label="Remove">×</button>'}`;
      if (view.selecting) {
        li.setAttribute("role", "checkbox");
        li.setAttribute("aria-checked", String(view.picked.has(t.id)));
        li.onclick = () => { if (!view.picked.delete(t.id)) view.picked.add(t.id); renderTracks(); };
      } else {
        li.onclick = () => send({ type: "load", id: t.id });
        li.querySelector(".del").onclick = (e) => {
          e.stopPropagation();
          if (confirm(`Remove "${t.name}" from this room for everyone?`)) send({ type: "remove", id: t.id });
        };
        const grip = li.querySelector(".grip");
        if (grip) { grip.onclick = (e) => e.stopPropagation(); grip.onpointerdown = (e) => startDrag(e, li); }
      }
      ul.appendChild(li);
    }
  }

  // Drag to rearrange. The other rows are moved around the dragged one, which
  // itself stays put in the page: phones drop the touch if its element is moved.
  function startDrag(e, li) {
    if (drag || (e.pointerType === "mouse" && e.button !== 0)) return;
    e.preventDefault();
    drag = { li, id: li.dataset.id, y: e.clientY, pointer: e.pointerId };
    li.classList.add("dragging");
    drag.timer = setInterval(() => { // near the top/bottom of the screen: scroll
      const edge = 90, y = drag.y;
      const by = y < edge ? y - edge : y > innerHeight - edge ? y - (innerHeight - edge) : 0;
      if (by) { scrollBy(0, by / 6); placeDrag(); }
    }, 16);
  }
  function placeDrag() {
    const { li, y } = drag;
    const mid = (el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
    let el;
    while ((el = li.previousElementSibling) && y < mid(el)) li.after(el);
    while ((el = li.nextElementSibling) && y > mid(el)) li.before(el);
  }
  document.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.pointer) return;
    drag.y = e.clientY;
    placeDrag();
  });
  function endDrag(e) {
    if (!drag || e.pointerId !== drag.pointer) return;
    const { li, id, timer } = drag;
    clearInterval(timer);
    drag = null;
    const next = li.nextElementSibling;
    const before = next ? next.dataset.id : null;
    const from = state.tracks.findIndex((t) => t.id === id);
    if (e.type === "pointerup" && from >= 0 && (state.tracks[from + 1] || { id: null }).id !== before) {
      const [t] = state.tracks.splice(from, 1); // show it right away; the room's answer follows
      const at = before ? state.tracks.findIndex((x) => x.id === before) : -1;
      state.tracks.splice(at < 0 ? state.tracks.length : at, 0, t);
      send({ type: "move", id, before });
    }
    listSig = "";
    renderTracks();
  }
  document.addEventListener("pointerup", endDrag);
  document.addEventListener("pointercancel", endDrag);

  $("#q").addEventListener("input", () => { view.q = $("#q").value; renderTracks(); });
  $("#sort").onchange = () => { view.sort = $("#sort").value; renderTracks(); };
  $("#filter").onchange = () => { view.filter = $("#filter").value; renderTracks(); };
  $("#useOrder").onclick = () => {
    send({ type: "reorder", ids: shownTracks().map((t) => t.id) });
    view.sort = $("#sort").value = "order";
    renderTracks();
  };
  const setSelecting = (on) => { view.selecting = on; view.picked.clear(); renderTracks(); };
  $("#selectBtn").onclick = () => setSelecting(true);
  $("#selDone").onclick = () => setSelecting(false);
  $("#selAll").onclick = () => {
    const list = shownTracks();
    const all = list.every((t) => view.picked.has(t.id));
    for (const t of list) all ? view.picked.delete(t.id) : view.picked.add(t.id);
    renderTracks();
  };
  const songs = (n) => `${n} song${n === 1 ? "" : "s"}`;
  $("#selDel").onclick = () => {
    if (!confirm(`Remove ${songs(view.picked.size)} from this room for everyone?`)) return;
    send({ type: "remove", ids: [...view.picked] });
    setSelecting(false);
  };
  function foldSongs(folded) {
    $("#songsToggle").setAttribute("aria-expanded", String(!folded));
    $("#songsBody").classList.toggle("hidden", folded);
    localStorage.setItem("songsFolded", folded ? "1" : "");
  }
  $("#songsToggle").onclick = () => foldSongs($("#songsToggle").getAttribute("aria-expanded") === "true");
  foldSongs(!!localStorage.getItem("songsFolded"));

  // Rooms this phone has been in, newest first
  const recentRooms = () => { try { return JSON.parse(localStorage.getItem("rooms")) || []; } catch { return []; } };
  const rememberRoom = (code) => localStorage.setItem("rooms", JSON.stringify([code, ...recentRooms().filter((c) => c !== code)].slice(0, 5)));
  const forgetRoom = (code) => localStorage.setItem("rooms", JSON.stringify(recentRooms().filter((c) => c !== code)));
  function renderRecent(el, codes, pick) {
    el.classList.toggle("hidden", !codes.length);
    el.innerHTML = "<span>Recent rooms</span>";
    for (const c of codes) {
      const b = document.createElement("button");
      b.className = "pill";
      b.textContent = c;
      b.onclick = () => pick(c);
      el.appendChild(b);
    }
  }
  const digitsOnly = (el) => el.addEventListener("input", () => { el.value = el.value.replace(/\D/g, "").slice(0, 4); });

  // Send the selected songs to another room
  digitsOnly($("#sendCode"));
  const sendMsg = (text, ok) => {
    $("#sendMsg").textContent = text || "";
    $("#sendMsg").classList.toggle("hidden", !text);
    $("#sendMsg").classList.toggle("ok", !!ok);
  };
  const closeSend = () => $("#send").classList.add("hidden");
  $("#selSend").onclick = () => {
    $("#sendTitle").textContent = `Send ${songs(view.picked.size)} to another room`;
    $("#sendCode").value = "";
    sendMsg("");
    renderRecent($("#sendRecent"), recentRooms().filter((c) => c !== room), (c) => { $("#sendCode").value = c; sendMsg(""); });
    $("#send").classList.remove("hidden");
  };
  $("#sendClose").onclick = closeSend;
  $("#sendCode").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#sendGo").click(); });
  $("#sendGo").onclick = async () => {
    const to = $("#sendCode").value;
    if (to.length !== 4) return sendMsg("Type the other room's 4-digit code");
    if (to === room) return sendMsg("That's the room you're in");
    const btn = $("#sendGo");
    btn.disabled = true;
    try {
      const r = await fetch("/api/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: room, to, ids: [...view.picked] }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) sendMsg(j.error || "Couldn't send them");
      else {
        sendMsg((j.added ? `Sent ${songs(j.added)} to room ${to}` : "Nothing to send") + (j.already ? ` (${j.already} already there)` : ""), true);
        setSelecting(false);
        setTimeout(closeSend, 1600);
      }
    } catch { sendMsg("Couldn't send them. Check your connection."); }
    btn.disabled = false;
  };

  const statusText = { lining: "Lining up…", needtap: "Needs a tap on the video", ad: "Catching up (ad?)", playing: "Playing", stuck: "Not playing!", ready: "Ready", loading: "Loading song…", error: "Couldn't load this song", muted: "No sound — needs Fix sound", idle: "Waiting for a song", joining: "Joining…" };
  function renderMembers() {
    const ul = $("#members");
    ul.innerHTML = "";
    $("#count").textContent = members.length ? `(${members.length})` : "";
    for (const m of members) {
      const li = document.createElement("li");
      const st = m.id === myId ? myStatus : m.status;
      const tag = state && state.stereo ? `<span class="tag ${esc(m.side)}">${esc(m.side === "C" ? "MID" : m.side)}</span>` : "";
      li.innerHTML = `<span class="dot ${esc(st)}"></span>${tag}<span style="flex:1">${esc(m.name)}${m.id === myId ? ' <span class="muted">(you)</span>' : ""}</span><span class="muted small">${esc(statusText[st] || st)}</span>`;
      ul.appendChild(li);
    }
  }

  const SIDE_INFO = {
    L: ["L", "LEFT", "Put this phone on the left (your left as you face the phones)."],
    R: ["R", "RIGHT", "Put this phone on the right (your right as you face the phones)."],
    C: ["M", "MIDDLE", "Put this phone in the middle. It plays the full song."],
  };
  const nextSide = (s) => (s === "L" ? "R" : s === "R" ? "C" : "L");
  function renderStereo() {
    const on = !!(state && state.stereo);
    const t = $("#stereoToggle");
    t.setAttribute("aria-checked", String(on));
    $("#stereoBody").classList.toggle("hidden", !on);
    if (!on) return;
    const mine = me();
    const side = mine ? mine.side : "L";
    const [letter, title, help] = SIDE_INFO[side] || SIDE_INFO.C;
    $("#sideCard").className = "side " + (side === "C" ? "C" : side);
    $("#sideLetter").textContent = letter;
    $("#sideTitle").textContent = title;
    $("#sideHelp").textContent = members.length < 2 ? "You're the only phone here, so it plays the full song until someone else joins." : help;
    for (const k of ["L", "C", "R"]) {
      const col = $("#col" + k);
      col.innerHTML = "";
      for (const m of members.filter((m) => m.side === k)) {
        const b = document.createElement("button");
        b.className = "chip" + (m.id === myId ? " me" : "");
        b.textContent = m.name + (m.id === myId ? " (you)" : "");
        b.onclick = () => send({ type: "side", id: m.id, side: nextSide(m.side) });
        col.appendChild(b);
      }
    }
    $("#colCWrap").classList.toggle("hidden", !members.some((m) => m.side === "C"));
    renderMembers();
  }
  $("#stereoToggle").onclick = () => send({ type: "stereo", on: !(state && state.stereo) });
  $("#sideSwitch").onclick = () => { const m = me(); if (m) send({ type: "side", id: m.id, side: nextSide(m.side) }); };
  $("#rebalance").onclick = () => send({ type: "rebalance" });

  let dragging = false;
  function frame() {
    requestAnimationFrame(frame);
    if (!state) return;
    const t = curTrack();
    const d = curDuration();
    const p = curPos();
    $("#title").textContent = t ? t.name : "Nothing yet";
    $("#sub").textContent = t ? (t.by ? "added by " + t.by : "") : "Upload a song below to get started";
    $("#playIcon").classList.toggle("hidden", state.playing);
    $("#pauseIcon").classList.toggle("hidden", !state.playing);
    $("#play").disabled = !t;
    const seek = $("#seek");
    seek.disabled = !t || !d;
    if (!dragging) {
      seek.value = d ? Math.round((p / d) * 1000) : 0;
      $("#cur").textContent = fmt(p);
    }
    $("#dur").textContent = fmt(d);

    const ls = $("#localStatus");
    let txt = "", cls = "status small";
    if (ctx && (ctx.state !== "running" || stalled)) { txt = "Audio is off on this phone — tap Fix sound"; cls += " bad"; }
    else if (!ws || ws.readyState !== 1) { txt = "Reconnecting…"; cls += " warn"; }
    else if (!clock.ready) { txt = "Syncing clock…"; cls += " warn"; }
    else if (myStatus === "loading") { txt = "Loading song on this phone…"; cls += " warn"; }
    else if (myStatus === "error") { txt = `This phone couldn't load this song: ${loadErrorWhy || "unknown error"}. Retrying…`; cls += " bad"; }
    else if (myStatus === "stuck") { txt = "Not playing — tap Fix sound"; cls += " bad"; }
    else if (myStatus === "lining") { txt = "Lining up the video…"; cls += " warn"; }
    else if (myStatus === "needtap") { txt = "Tap the video once to start it on this phone"; cls += " warn"; }
    else if (myStatus === "ad") { txt = "Way out of time (YouTube may be showing an ad) — will rejoin after"; cls += " warn"; }
    else if (state.playing && roomVolume() < 0.15 && (player || isYT(t))) { txt = `Master volume is very low (${Math.round(roomVolume() * 100)}%) — slide it up`; cls += " warn"; }
    else if (isYT(t) && myStatus === "playing") { txt = "● Playing in sync (YouTube)"; cls += " ok"; }
    else if (state.playing && player) {
      const es = effectiveSide();
      txt = "● Playing in sync" + (es === "L" ? " · LEFT side" : es === "R" ? " · RIGHT side" : "");
      cls += " ok";
    }
    else if (state.playing && serverNow() < state.startAt) { txt = "Starting…"; }
    ls.textContent = txt;
    ls.className = cls;

    $("#syncInfo").textContent = clock.rtt == null ? "" :
      `clock ±${Math.max(1, Math.round(clock.rtt / 2))}ms · drift ${lastErr == null ? "–" : (lastErr * 1000).toFixed(1) + "ms"} · relocks ${resyncs} · auto-fixes ${autoFixes}` +
      (isYT(t) && ytLastErr != null ? `${ytLocked ? " · 🔒 locked" : " · syncing"} · video off by ${(ytLastErr * 1000).toFixed(0)}ms (start delay ${Math.round(ytSeekLead * 1000)}ms, load time ${ytPrime.toFixed(1)}s) · video relocks ${ytRelocks}` : "");
    $("#stereoYTNote").classList.toggle("hidden", !(state.stereo && isYT(t)));

    // first phone to see the song end asks for the next one (server ignores duplicates)
    if (state.playing && clock.ready && d && serverNow() > state.startAt + d * 1000 + 250 && endedSent !== state.playId) {
      endedSent = state.playId;
      send({ type: "ended", playId: state.playId });
    }
  }
  let endedSent = null;

  $("#seek").addEventListener("input", () => {
    dragging = true;
    $("#cur").textContent = fmt(($("#seek").value / 1000) * curDuration());
  });
  $("#seek").addEventListener("change", () => {
    dragging = false;
    send({ type: "seek", pos: ($("#seek").value / 1000) * curDuration() });
  });
  // Master volume: everyone's phones follow it
  let volSendTimer = null;
  const sendVol = () => send({ type: "volume", value: Number($("#vol").value) / 100 });
  $("#vol").addEventListener("input", () => {
    volDragging = true;
    applyVolume();
    if (!volSendTimer) volSendTimer = setTimeout(() => { volSendTimer = null; sendVol(); }, 120);
  });
  $("#vol").addEventListener("change", () => {
    clearTimeout(volSendTimer); volSendTimer = null;
    sendVol();
    volDragging = false;
  });

  $("#play").onclick = () => send({ type: state && state.playing ? "pause" : "play" });
  $("#next").onclick = () => send({ type: "next" });
  $("#prev").onclick = () => send({ type: "prev" });

  function renderLatency() {
    $("#latVal").textContent = `${latencyMs} ms`;
    localStorage.setItem("latencyMs", latencyMs);
  }
  const nudge = (d) => {
    latencyMs = Math.max(-500, Math.min(1000, latencyMs + d));
    renderLatency();
    if (player) { startPlayer(); schedulePreNext(); }
  };
  $("#latUp").onclick = () => nudge(10);
  $("#latDown").onclick = () => nudge(-10);
  renderLatency();

  // Invite: a big QR code friends can scan, plus share (AirDrop etc.) and copy
  let inviteUrl = "";
  $("#shareBtn").onclick = () => {
    inviteUrl = `${location.origin}/${room}`;
    $("#inviteCode").textContent = room;
    if (!$("#qr").firstChild && window.qrcode) {
      const q = qrcode(0, "M");
      q.addData(inviteUrl);
      q.make();
      $("#qr").innerHTML = q.createSvgTag({ cellSize: 8, margin: 2, scalable: true });
    }
    $("#inviteUrl").textContent = inviteUrl.replace(/^https?:\/\//, "");
    $("#inviteShare").classList.toggle("hidden", !navigator.share);
    $("#invite").classList.remove("hidden");
  };
  $("#inviteShare").onclick = () => { navigator.share({ title: "SyncBox", text: `Join me on SyncBox, room ${room}`, url: inviteUrl }).catch(() => {}); };
  $("#inviteCopy").onclick = async () => {
    try { await navigator.clipboard.writeText(inviteUrl); $("#inviteCopy").textContent = "Copied"; }
    catch { $("#inviteCopy").textContent = "Couldn't copy"; }
    setTimeout(() => ($("#inviteCopy").textContent = "Copy link"), 1500);
  };
  $("#inviteClose").onclick = () => $("#invite").classList.add("hidden");
  $("#invite").onclick = (e) => { if (e.target.id === "invite") $("#invite").classList.add("hidden"); };

  // Upload (big files go up in 20 MB pieces)
  const roomUsed = () => (state ? state.tracks.reduce((a, t) => a + (t.size || 0), 0) : 0);
  const mb = (b) => b >= 1e9 ? (b / 1e9).toFixed(1).replace(".0", "") + " GB" : (b / 1e6 >= 100 ? Math.round(b / 1e6) : (b / 1e6).toFixed(1)) + " MB";
  function putPiece(url, blob, type, onProgress) {
    return new Promise((res, rej) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", url);
      xhr.setRequestHeader("content-type", type);
      xhr.upload.onprogress = (ev) => ev.lengthComputable && onProgress(ev.loaded);
      xhr.onload = () => {
        if (xhr.status === 200) return res();
        let msg = xhr.responseText;
        try { msg = JSON.parse(msg).error; } catch {}
        const err = new Error(msg || "HTTP " + xhr.status);
        err.fatal = xhr.status >= 400 && xhr.status < 500 || xhr.status === 507;
        rej(err);
      };
      xhr.onerror = () => rej(new Error("connection problem"));
      xhr.send(blob);
    });
  }
  // A song's length as its file describes it, or 0
  function readLength(file) {
    return new Promise((res) => {
      const a = document.createElement("audio"), url = URL.createObjectURL(file);
      const done = () => { clearTimeout(timer); const d = a.duration; a.removeAttribute("src"); URL.revokeObjectURL(url); res(d > 0 && isFinite(d) ? d : 0); };
      const timer = setTimeout(done, 4000);
      a.onloadedmetadata = a.onerror = done;
      a.preload = "metadata";
      a.src = url;
    });
  }
  async function uploadSong(f, opts = {}) {
    const bad = (m) => { const e = new Error(m); e.preflight = true; return e; };
    if (f.size > MAX_BYTES) throw bad(`That file is ${mb(f.size)}. Songs can be up to 100 MB — try an MP3 or M4A version.`);
    await refreshStorage();
    if (allUsed + f.size > STORAGE_CAP) throw bad(`Not enough storage left (${mb(Math.max(0, STORAGE_CAP - allUsed))} free across all rooms). Remove some songs first.`);
    const name = (opts.name || f.name.replace(/\.[^.]+$/, "")).slice(0, 120);
    const type = opts.type || f.type || "audio/mpeg";
    const id = opts.id || (crypto.randomUUID ? crypto.randomUUID()
      : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));
    const n = Math.ceil(f.size / CHUNK);
    const length = readLength(f);
    const onProgress = opts.onProgress || (() => {});
    onProgress(0, f.size);
    for (let i = 0; i < n; i++) {
      const piece = f.slice(i * CHUNK, Math.min(f.size, (i + 1) * CHUNK));
      const url = `/api/upload/chunk?room=${room}&id=${id}&i=${i}&n=${n}&size=${f.size}&type=${encodeURIComponent(type)}`;
      for (let attempt = 1; ; attempt++) {
        try { await putPiece(url, piece, type, (loaded) => onProgress(i * CHUNK + loaded, f.size)); break; }
        catch (err) { if (err.fatal || attempt >= 3) throw err; await sleep(1500 * attempt); }
      }
    }
    const r = await fetch("/api/upload/done", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ room, id, n, size: f.size, name, by: myName, about: await length }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "upload didn't finish");
    if (!raw.has(id)) raw.set(id, f.arrayBuffer()); // no need to download what we just sent
    return { id, name, size: f.size, type };
  }
  $("#file").onchange = async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    const name = f.name.replace(/\.[^.]+$/, "");
    const bar = $("#progress");
    let shown = false;
    const setBar = (done) => {
      if (!shown) { shown = true; bar.classList.remove("hidden"); }
      bar.querySelector("div").style.width = Math.round((done / f.size) * 100) + "%";
      bar.querySelector("span").textContent = `Uploading ${name} — ${mb(done)} of ${mb(f.size)}`;
    };
    try {
      await uploadSong(f, { onProgress: setBar });
    } catch (err) {
      alert(err.preflight ? err.message : "Upload failed: " + err.message);
    }
    bar.classList.add("hidden");
  };

  // YouTube: search/paste → TorBox download → client-side audio conversion →
  // upload into the room's song list (or save the audio file to this device).
  const YT_FMT = { m4a: { ext: "m4a", mime: "audio/mp4", label: "M4A" }, mp3: { ext: "mp3", mime: "audio/mpeg", label: "MP3" } };
  let ytLibPromise = null;
  function ensureYtConvertLib() {
    if (window.YTConvert) return Promise.resolve(window.YTConvert);
    if (!ytLibPromise) {
      ytLibPromise = new Promise((res, rej) => {
        const s = document.createElement("script");
        s.src = "/convert.js";
        s.onload = () => window.YTConvert ? res(window.YTConvert) : rej(new Error("converter didn't load"));
        s.onerror = () => rej(new Error("converter didn't load"));
        document.head.appendChild(s);
      });
    }
    return ytLibPromise;
  }
  function ytParseId(text) {
    text = String(text || "").trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(text)) return text;
    try {
      const u = new URL(/^https?:\/\//i.test(text) ? text : "https://" + text);
      const host = u.hostname.replace(/^www\.|^m\.|^music\./, "");
      let id = "";
      if (host === "youtu.be") id = u.pathname.slice(1).split("/")[0];
      else if (host === "youtube.com" || host === "youtube-nocookie.com") {
        if (u.pathname === "/watch") id = u.searchParams.get("v") || "";
        else { const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/); if (m) id = m[1]; }
      }
      return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    } catch { return null; }
  }
  const ytLooksLikeLink = (s) => /^https?:\/\//i.test(s) || /(?:youtube\.com|youtu\.be)\//i.test(s) || /^[A-Za-z0-9_-]{11}$/.test(s);
  const fmtYtViews = (n) => {
    n = Number(String(n || "").replace(/[^\d]/g, ""));
    if (!n) return "";
    if (n >= 1e9) return (n / 1e9).toFixed(1).replace(".0", "") + "B views";
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(".0", "") + "M views";
    if (n >= 1e3) return (n / 1e3).toFixed(1).replace(".0", "") + "K views";
    return n + " views";
  };
  const fmtYtDate = (iso) => {
    if (!iso) return "";
    const d = new Date(iso + "T00:00:00Z");
    return isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
  };
  let ytResults = [], ytBusy = false, ytCancelRequested = false, ytSearchSeq = 0;
  function ytSetProgress(frac, text, cls) {
    $("#ytBar").style.width = Math.round(Math.max(0, Math.min(1, frac)) * 100) + "%";
    const st = $("#ytJobStatus");
    st.textContent = text || "";
    st.className = "muted small ytJobStatus" + (cls ? " " + cls : "");
  }
  function ytSetJobTitle(title) { $("#ytJobTitle").textContent = title || "YouTube video"; }
  function ytPaintResults() {
    const box = $("#ytResults");
    box.innerHTML = "";
    for (const item of ytResults) {
      const row = document.createElement("div");
      row.className = "ytRes";
      const img = document.createElement("img");
      img.loading = "lazy"; img.alt = "";
      img.src = `https://i.ytimg.com/vi/${item.id}/mqdefault.jpg`;
      img.onerror = () => { img.style.visibility = "hidden"; };
      const info = document.createElement("div");
      info.className = "ytInfo";
      const title = document.createElement("div");
      title.className = "ytTitle";
      title.textContent = item.title || "YouTube video";
      const meta = document.createElement("div");
      meta.className = "ytMeta";
      const bits = [];
      if (item.author) bits.push(item.author);
      if (item.uploadDate) bits.push(fmtYtDate(item.uploadDate));
      else if (item.published) bits.push(item.published);
      const views = fmtYtViews(item.views);
      if (views) bits.push(views);
      if (item.duration) bits.push(item.duration);
      meta.textContent = bits.join(" · ");
      info.append(title, meta);
      const btns = document.createElement("div");
      btns.className = "ytBtns";
      const add = document.createElement("button");
      add.type = "button"; add.className = "pill accent"; add.textContent = "Add";
      add.title = "Convert to audio and add it to this room";
      const save = document.createElement("button");
      save.type = "button"; save.className = "pill"; save.textContent = "Save";
      save.title = "Convert and save the audio file to this device";
      add.disabled = save.disabled = ytBusy;
      add.onclick = () => ytStart(item, "add");
      save.onclick = () => ytStart(item, "save");
      btns.append(add, save);
      row.append(img, info, btns);
      box.appendChild(row);
    }
  }
  function ytApplyMeta(item, m) {
    if (!m) return false;
    let changed = false;
    if (m.title && item.title !== m.title) { item.title = m.title; changed = true; }
    if (m.author && item.author !== m.author) { item.author = m.author; changed = true; }
    if (m.uploadDate && item.uploadDate !== m.uploadDate) { item.uploadDate = m.uploadDate; changed = true; }
    if (m.views && String(item.views) !== String(m.views)) { item.views = m.views; changed = true; }
    return changed;
  }
  async function ytSearch(q) {
    q = q.trim();
    if (!q || ytBusy) return;
    const seq = ++ytSearchSeq;
    ytResults = [];
    $("#ytResults").innerHTML = "";
    $("#ytJob").classList.add("hidden");
    try {
      if (ytLooksLikeLink(q)) {
        const id = ytParseId(q);
        if (!id) throw new Error("That doesn't look like a YouTube video link.");
        ytResults = [{ id, title: "", author: "", duration: "", views: "", published: "", uploadDate: "" }];
        ytPaintResults();
        const item = ytResults[0];
        fetch("/api/youtube/meta?id=" + id).then((r) => r.json()).then((m) => {
          if (seq !== ytSearchSeq || !m || m.error) return;
          if (ytApplyMeta(item, m)) ytPaintResults();
        }).catch(() => {});
        return;
      }
      const r = await fetch("/api/youtube/search?q=" + encodeURIComponent(q));
      const j = await r.json().catch(() => ({}));
      if (seq !== ytSearchSeq) return;
      if (!r.ok) throw new Error(j.error || "Search failed");
      ytResults = (j.results || []).map((x) => ({ ...x }));
      if (!ytResults.length) { $("#ytResults").innerHTML = '<p class="muted small">No results.</p>'; return; }
      ytPaintResults();
      const queue = [...ytResults];
      const worker = async () => {
        while (queue.length) {
          const item = queue.shift();
          try {
            const mr = await fetch("/api/youtube/meta?id=" + item.id);
            const m = await mr.json().catch(() => ({}));
            if (seq !== ytSearchSeq) return;
            if (mr.ok && ytApplyMeta(item, m)) ytPaintResults();
          } catch {}
        }
      };
      Promise.all(Array.from({ length: 4 }, worker)).catch(() => {});
    } catch (e) {
      if (seq === ytSearchSeq) $("#ytResults").innerHTML = `<p class="muted small">${esc(e.message)}</p>`;
    }
  }
  async function ytStart(item, action) {
    if (ytBusy) return;
    const fmtKey = $("#ytFmt").value === "mp3" ? "mp3" : "m4a";
    const fmt = YT_FMT[fmtKey];
    ytBusy = true; ytCancelRequested = false;
    ytPaintResults();
    const jobBox = $("#ytJob"), cancelBtn = $("#ytCancel");
    jobBox.classList.remove("hidden");
    cancelBtn.classList.remove("hidden");
    cancelBtn.disabled = false;
    cancelBtn.textContent = "Cancel";
    ytSetJobTitle(item.title || "YouTube video");
    ytSetProgress(0.02, "Starting…");
    let jobId = null;
    let converted = null;
    try {
      const jr = await fetch("/api/youtube/job", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ videoId: item.id, room, by: myName }),
      });
      const j = await jr.json().catch(() => ({}));
      if (!jr.ok) throw new Error(j.error || "Couldn't start the download");
      jobId = j.id;
      ytSetProgress(0.05, j.cached ? "TorBox has it cached — almost ready…" : "TorBox is fetching the video from YouTube…");
      const started = Date.now();
      let ready = null;
      for (;;) {
        await sleep(j.cached ? 600 : 1500);
        if (ytCancelRequested) throw Object.assign(new Error("cancelled"), { cancelled: true });
        const r = await fetch("/api/youtube/job?id=" + encodeURIComponent(jobId));
        const s = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(s.error || "Download failed");
        if (s.status === "ready") { ready = s; break; }
        if (s.status === "error") throw new Error(s.error || "TorBox couldn't fetch this video");
        const bits = [String(s.status || "working")];
        if (s.size) bits.push(mb(s.size));
        if (s.speed) bits.push((s.speed / 1e6).toFixed(1) + " MB/s");
        if (s.eta) bits.push("eta " + s.eta + "s");
        bits.push(Math.round((Date.now() - started) / 1000) + "s");
        ytSetProgress(0.08, "TorBox: " + bits.join(" · "));
        if (Date.now() - started > 15 * 60 * 1000) throw new Error("Timed out waiting for TorBox");
      }
      if (ytCancelRequested) throw Object.assign(new Error("cancelled"), { cancelled: true });
      const title = String(ready.title || item.title || "YouTube video").replace(/\s+/g, " ").trim();
      const base = title.replace(/[\\/:*?"<>|]/g, "_").replace(/\.+$/, "").slice(0, 100) || "YouTube audio";
      const outName = base + "." + fmt.ext;
      ytSetJobTitle(title);
      ytSetProgress(0.1, "Loading converter…");
      const lib = await ensureYtConvertLib();
      if (ytCancelRequested) throw Object.assign(new Error("cancelled"), { cancelled: true });
      let last = 0;
      converted = await lib.run({
        url: location.origin + ready.path,
        format: fmtKey,
        filename: outName,
        onProgress: (p, bytes) => {
          const now = Date.now();
          if (p < 1 && now - last < 120) return;
          last = now;
          ytSetProgress(0.1 + p * 0.55, `Converting to ${fmt.label}… ${Math.round(p * 100)}%` + (bytes ? " · " + mb(bytes) : ""));
        },
      });
      if (ytCancelRequested) throw Object.assign(new Error("cancelled"), { cancelled: true });
      await fetch("/api/youtube/job?id=" + encodeURIComponent(jobId), { method: "DELETE" }).catch(() => {});
      jobId = null;
      if (action === "save") {
        ytSetProgress(0.68, "Starting download…");
        const a = document.createElement("a");
        a.href = converted.blobUrl;
        a.download = converted.filename || outName;
        a.rel = "noopener";
        document.body.appendChild(a);
        a.click();
        a.remove();
        ytSetProgress(1, `Saved ${outName} (${mb(converted.size)}) — check your Downloads. It wasn't added to this room.`, "ok");
      } else {
        ytSetProgress(0.68, "Uploading to SyncBox…");
        const up = await uploadSong(converted.file, {
          name: base,
          type: fmt.mime,
          onProgress: (done, total) => ytSetProgress(0.68 + 0.32 * (done / total), `Uploading to SyncBox… ${mb(done)} of ${mb(total)}`),
        });
        if (converted.cleanup) converted.cleanup();
        converted = null;
        ytSetProgress(1, `Added "${up.name}" to Songs — it plays in sync like any upload.`, "ok");
      }
    } catch (e) {
      if (e.cancelled || ytCancelRequested) ytSetProgress(0, "Cancelled.");
      else ytSetProgress(0, "Error: " + (e && e.message ? e.message : String(e)), "bad");
      if (jobId) fetch("/api/youtube/job?id=" + encodeURIComponent(jobId), { method: "DELETE" }).catch(() => {});
    } finally {
      ytBusy = false;
      cancelBtn.classList.add("hidden");
      ytPaintResults();
    }
  }
  const ytOpen = () => { $("#yt").classList.remove("hidden"); setTimeout(() => $("#ytSearchInput").focus(), 50); };
  const ytHide = () => { if (ytBusy) return; $("#yt").classList.add("hidden"); };
  $("#ytAddBtn").onclick = ytOpen;
  $("#ytClose").onclick = ytHide;
  $("#yt").onclick = (e) => { if (e.target.id === "yt") ytHide(); };
  $("#ytSearchForm").onsubmit = async (e) => {
    e.preventDefault();
    if (ytBusy) return;
    const q = $("#ytSearchInput").value.trim();
    if (!q) return;
    const btn = $("#ytSearchBtn");
    btn.disabled = true; btn.textContent = "Searching…";
    try { await ytSearch(q); }
    finally { btn.disabled = false; btn.textContent = "Search"; }
  };
  $("#ytCancel").onclick = () => {
    if (!ytBusy) return;
    ytCancelRequested = true;
    const b = $("#ytCancel");
    b.disabled = true; b.textContent = "Cancelling…";
    try { if (window.YTConvert) window.YTConvert.cancel(); } catch {}
  };

  // Storage is shared by all rooms, so ask the server for the total when ours changes
  let allUsed = 0, storageFor = -1;
  async function refreshStorage() {
    try { allUsed = (await (await fetch("/api/storage")).json()).used || 0; } catch {}
    showStorage();
  }
  function showStorage() {
    $("#storage").textContent = `This room: ${mb(roomUsed())} · All rooms: ${mb(Math.max(allUsed, roomUsed()))} of ${mb(STORAGE_CAP)} · songs up to 100 MB`;
  }
  function renderStorage() {
    if (roomUsed() === storageFor) return;
    storageFor = roomUsed();
    refreshStorage();
  }

  // Keep audio + screen alive
  let wakeLock = null;
  async function requestWakeLock() {
    try {
      if ("wakeLock" in navigator && document.visibilityState === "visible") wakeLock = await navigator.wakeLock.request("screen");
    } catch {}
  }
  // ---------------------------------------------------------------------------
  // Watchdog: every second, check this phone is connected, its audio is alive,
  // the song is loaded, and that it is actually playing when it should be.
  // ---------------------------------------------------------------------------
  let lastCt = -1;
  let lastOutCt = 0, outStallTicks = 0, outSeenMoving = false;
  let stallTicks = 0;
  let autoFixes = 0;
  setInterval(() => {
    if (!ctx) return;
    const visible = document.visibilityState === "visible";
    const now = performance.now();

    // 1) connection silently dead (common after the screen dims)? Pings come back every 2s.
    if (ws && ws.readyState === 1 && now - lastMsgAt > 6000) { autoFixes++; reconnectNow(); }
    else if (ws && ws.readyState === 0 && now - connectedAt > 8000) { autoFixes++; reconnectNow(); }

    // 2) audio engine says "running" but its clock has stopped = no sound coming out
    // ...or the engine runs but nothing is reaching the speaker any more
    let outStalled = false;
    if (ctx.getOutputTimestamp && visible && ctx.state === "running") {
      const oc = ctx.getOutputTimestamp().contextTime || 0;
      if (oc !== lastOutCt && lastOutCt > 0) outSeenMoving = true;
      outStallTicks = outSeenMoving && oc === lastOutCt && ctx.currentTime !== lastCt ? outStallTicks + 1 : 0;
      lastOutCt = oc;
      outStalled = outStallTicks >= 2;
    }
    if (visible && ctx.state === "running") {
      stallTicks = ctx.currentTime === lastCt ? stallTicks + 1 : 0;
    } else stallTicks = 0;
    lastCt = ctx.currentTime;
    const wasStalled = stalled;
    stalled = stallTicks >= 2 || outStalled;
    if (keepAlive && keepAlive.paused && visible) { const p = keepAlive.play(); if (p && p.catch) p.catch(() => {}); }
    if (visible && (ctx.state !== "running" || stalled)) ctx.resume().catch(() => {});
    if (wasStalled && !stalled) { stopPlayer(); }
    $("#unlock").classList.toggle("hidden", ctx.state === "running" && !stalled);

    // 3) song failed or got stuck loading -> try again
    if (state && state.current && !isYT(curTrack()) && !buffers.has(state.current) && now - lastLoadTry > 5000) loadCurrent();

    // 4) should be playing but isn't -> start it
    if (state && state.playing && !player) reconcile();

    updateStatus();
  }, 1000);

  // Full reset of this phone's audio (needs a tap, which is why it's a button)
  // Build a fresh audio engine. Must run inside a tap. Never waits on resume():
  // on iPhones that promise can hang, which used to leave the phone silent.
  function newAudioEngine() {
    const old = ctx;
    if (old) {
      old.onstatechange = null;
      try { old.close(); } catch {} // free the phone's audio for the new one FIRST
    }
    try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch {} // iPhone: play even on silent
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC({ latencyHint: "interactive" });
    engineGen++;
    makeRouter();
    unlockOutput();
    startKeepAlive();
    ctx.onstatechange = onCtxState;
    try { const r = ctx.resume(); if (r && r.catch) r.catch(() => {}); } catch {}
  }

  let fixCheckTimer = null;
  function fixSound() {
    const btn = $("#fixBtn");
    btn.textContent = "Fixing…";
    resetYT();
    stopPlayer();
    cancelPreNext();
    newAudioEngine();
    chime();
    // decode songs again inside the new engine (downloads are kept, so this is quick)
    buffers.clear();
    decoding.clear();
    loadError = false;
    loadErrorWhy = "";
    stalled = false; stallTicks = 0; lastCt = -1; lastOutCt = 0; outStallTicks = 0; outSeenMoving = false;
    errWin = []; lastErr = null;
    clock.samples = []; clock.ready = false; // re-measure the clock from scratch
    reconnectNow();
    requestWakeLock();
    lastLoadTry = 0;
    loadCurrent();
    $("#unlock").classList.toggle("hidden", ctx.state === "running");
    autoFixes++;
    // still not right after 6s? fall back to what always works: reload the page
    clearTimeout(fixCheckTimer);
    fixCheckTimer = setTimeout(() => {
      btn.textContent = "Fix sound";
      const healthy = ctx.state === "running" && !stalled &&
        ["playing", "ready", "idle", "loading", "needtap", "ad", "lining"].includes(myStatus);
      if (!healthy) {
        sessionStorage.setItem("rejoin", "1");
        location.reload();
      }
    }, 6000);
  }
  $("#fixBtn").onclick = fixSound;

  function onCtxState() {
    $("#unlock").classList.toggle("hidden", ctx.state === "running");
    updateStatus();
    if (ctx.state === "running" && player && state && state.playing && clock.ready && buffers.has(state.current)) {
      cancelPreNext();
      startPlayer(); // jump back onto the shared timeline without a gap
      schedulePreNext();
    } else reconcile();
  }
  $("#unlockBtn").onclick = fixSound;
  function onWake() {
    if (document.visibilityState !== "visible" || !ctx) return;
    clock.samples = []; // the phone may have slept; re-measure the clock
    if (!ws || ws.readyState !== 1) reconnectNow(); else startPinging();
    requestWakeLock();
    ctx.resume().catch(() => {}).finally(() => {
      onCtxState();
    });
  }
  document.addEventListener("visibilitychange", onWake);
  window.addEventListener("pageshow", onWake);
  window.addEventListener("online", () => { if (ctx) reconnectNow(); });

  // iPhones: a silent looping <audio> keeps the page registered as a music player,
  // so iOS doesn't quietly cut the sound (and the silent switch doesn't mute it).
  const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  let keepAlive = null;
  function silentWavUrl() {
    const n = 8000, buf = new ArrayBuffer(44 + n), v = new DataView(buf);
    const w = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
    w(0, "RIFF"); v.setUint32(4, 36 + n, true); w(8, "WAVE"); w(12, "fmt "); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true); v.setUint32(28, 8000, true);
    v.setUint16(32, 1, true); v.setUint16(34, 8, true); w(36, "data"); v.setUint32(40, n, true);
    for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
    return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  }
  function startKeepAlive() {
    if (!IS_IOS) return;
    if (!keepAlive) {
      keepAlive = document.createElement("audio");
      keepAlive.src = silentWavUrl();
      keepAlive.loop = true;
      keepAlive.setAttribute("playsinline", "");
      keepAlive.setAttribute("webkit-playsinline", "");
    }
    const p = keepAlive.play();
    if (p && p.catch) p.catch(() => {});
  }
  // short soft chime so you can hear that this phone's sound works
  function chime() {
    const t0 = ctx.currentTime + 0.05;
    [[880, 0], [1320, 0.14]].forEach(([f, dt]) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0, t0 + dt);
      g.gain.linearRampToValueAtTime(0.18, t0 + dt + 0.01);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + dt + 0.25);
      o.connect(g); g.connect(ctx.destination);
      o.start(t0 + dt); o.stop(t0 + dt + 0.3);
    });
  }

  function unlockOutput() {
    const b = ctx.createBuffer(1, 1, ctx.sampleRate);
    const s = ctx.createBufferSource();
    s.buffer = b;
    s.connect(ctx.destination);
    s.start(0);
  }

  // Join. The room is in the address (/1234), so links, QR codes and reloads keep it.
  const urlRoom = (location.pathname.match(/^\/(\d{4})$/) || [])[1] || "";
  $("#name").value = myName;
  $("#code").value = urlRoom || recentRooms()[0] || "";
  digitsOnly($("#code"));
  $("#name").addEventListener("keydown", (e) => { if (e.key === "Enter") ($("#code").value.length === 4 ? $("#joinBtn").click() : $("#code").focus()); });
  $("#code").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#joinBtn").click(); });
  renderRecent($("#recent"), recentRooms().filter((c) => c !== $("#code").value), (c) => { $("#code").value = c; $("#joinBtn").click(); });
  if (sessionStorage.getItem("rejoin") && myName) {
    sessionStorage.removeItem("rejoin");
    $("#join h1").textContent = "Almost there";
    $("#join p.muted").textContent = "One more tap to get the sound back.";
    $("#joinBtn").textContent = "Get sound back";
    $("#newRoomBtn").classList.add("hidden");
    $("#recent").classList.add("hidden");
  }
  const joinErr = (text) => { $("#joinErr").textContent = text; $("#joinErr").classList.toggle("hidden", !text); };
  try {
    const [why, code] = JSON.parse(sessionStorage.getItem("away"));
    sessionStorage.removeItem("away");
    joinErr(why === "closed" ? `Room ${code} has been closed.` : `You were removed from room ${code}.`);
  } catch {}
  let entering = false;
  async function enter(findCode) {
    if (entering) return;
    entering = true;
    joinErr("");
    $("#joinBtn").disabled = $("#newRoomBtn").disabled = true;
    myName = $("#name").value.trim().slice(0, 24) || "Guest";
    localStorage.setItem("name", myName);
    newAudioEngine(); // must happen inside the tap, before waiting for anything
    try {
      room = await findCode();
      rememberRoom(room);
      history.replaceState(null, "", "/" + room + location.search);
      document.title = `SyncBox ${room}`;
      $("#roomCode").textContent = room;
      $("#join").classList.add("hidden");
      $("#app").classList.remove("hidden");
      $("#unlock").classList.toggle("hidden", ctx.state === "running");
      requestWakeLock();
      connect();
      requestAnimationFrame(frame);
    } catch (e) {
      joinErr(e.friendly ? e.message : "Couldn't connect. Check your internet and try again.");
    }
    entering = false;
    $("#joinBtn").disabled = $("#newRoomBtn").disabled = false;
  }
  const friendly = (text) => Object.assign(new Error(text), { friendly: true });
  $("#joinBtn").onclick = () => {
    const code = $("#code").value;
    if (code.length !== 4) { joinErr("Type the room's 4-digit code, or start a new room"); $("#code").focus(); return; }
    enter(async () => {
      const r = await fetch("/api/room?room=" + code);
      if (r.status === 404) { forgetRoom(code); throw friendly(`There's no room ${code}. Check the code, or start a new room.`); }
      if (!r.ok) throw new Error("HTTP " + r.status);
      return code;
    });
  };
  $("#newRoomBtn").onclick = () => enter(async () => {
    const r = await fetch("/api/rooms", { method: "POST" });
    const j = await r.json();
    if (!r.ok) throw friendly(j.error || "Couldn't start a room");
    return j.code;
  });
  $("#leaveBtn").onclick = () => { location.href = "/" + location.search; };

  window.__debug = { get yt() { return yt; }, get ytLead() { return ytSeekLead; }, get ctx() { return ctx; }, get ws() { return ws; }, stopPlayer: () => stopPlayer() };
  // test hook: song position this phone is sounding at wall-clock time W (ms)
  window.__sync = (W) => {
    if (!player) return null;
    const t = outTS();
    const q = W - performance.timeOrigin;
    const c = t.c + (q - t.p) / 1000;
    return { pos: player.offset + (c - player.startCtx), offset: clock.offset, rtt: clock.rtt, lastErr, resyncs, track: player.id, vol: router.master.gain.value, queued: !!player.queued, long: player.src.song ? { pieces: [...player.src.song.segs.keys()], nodes: player.src.nodes.length, shift: player.src.song.shift } : null, side: router.side, gains: Object.fromEntries(Object.entries(router.g).map(([k, g]) => [k, g.gain.value])) };
  };
})();
