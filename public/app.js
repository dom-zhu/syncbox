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

  // Sleeping when nobody is using the room (see goToSleep)
  const NAP_PING_MS = 60000, NAP_PING = "zzz", NAP_TEXT = "Asleep to save battery. Tap to wake up.";
  let napAfter = 10 * 60000;
  let asleep = false, usedAt = Date.now(), wokeAt = 0;

  // repeating checks, all of which stop while this phone is asleep
  const checks = [];
  function every(ms, fn) { checks.push({ ms, fn, timer: setInterval(fn, ms) }); }

  let pingTimer = null;
  function startPinging() {
    clearTimeout(pingTimer);
    let n = 0;
    const tick = () => {
      if (asleep) { napPing(); return; }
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
      if (t && t.performanceTime > 0 && t.contextTime > 0) {
        // some phones keep giving an old report after a hiccup; using it would put the song seconds off
        const behindBy = ctx.currentTime - (t.contextTime + (performance.now() - t.performanceTime) / 1000);
        if (behindBy > -0.3 && behindBy < 1.5) return { c: t.contextTime, p: t.performanceTime };
      }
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
  const repeatMode = () => (state && (state.repeat === "all" || state.repeat === "one")) ? state.repeat : "off";
  function nextTrackId(idx) {
    if (!state || !state.tracks || !state.tracks.length) return null;
    const mode = repeatMode();
    if (mode === "one" && idx >= 0) return state.tracks[idx].id;
    const after = state.tracks.slice(idx + 1).find((t) => !t.gone);
    if (after) return after.id;
    if (mode === "all") return (state.tracks.find((t) => !t.gone) || { id: null }).id;
    return null;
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
    const nextId = nextTrackId(ids.indexOf(state.current));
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
  every(20, () => {
    if (!ytReady || ytState !== 1) return;
    const v = yt.getCurrentTime();
    if (v !== ytLastV) {
      ytLastV = v;
      ytSamples.push({ v, t: performance.now() });
      if (ytSamples.length > 40) ytSamples.shift();
    }
  });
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
  every(250, () => { if (state) ytTick(); });

  function reconcile() {
    if (!ctx || !state) return;
    ytTick();
    if (isYT(curTrack())) { stopPlayer(); cancelPreNext(); stopStream(); return; }
    if (streamCurrent()) {
      stopPlayer();
      cancelPreNext();
      streamTick();
      return;
    }
    if (streamPlayer && streamPlayer.id !== state.current) stopStream();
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
  every(400, () => {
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
  });

  // ---------------------------------------------------------------------------
  // Songs: download every song in the background; decode the current + next.
  // ---------------------------------------------------------------------------
  const raw = new Map();      // id -> Promise<ArrayBuffer>
  const buffers = new Map();  // id -> AudioBuffer
  const decoding = new Map(); // id -> Promise<AudioBuffer>
  let loadingCurrentId = null; // foreground download/decode in progress
  let loadingNextId = null;    // next-song prefetch/decode in progress
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Streaming playback: start as soon as a couple of seconds are buffered, then
  // keep downloading the rest in the background and stay locked to the room
  // timeline. This avoids waiting for the whole file first on slow connections;
  // songs that are already decoded still use the sample-accurate AudioBuffer path.
  const localStreamUrls = new Map(); // id -> blob: URL for songs uploaded by this phone
  const streamFailed = new Set();    // ids that failed streaming; fall back to full download
  let streamPlayer = null;
  let lastStreamErr = null;
  let streamLag = Number(localStorage.getItem("streamLag")) || 0.04; // play() takes a moment to be heard; measured on this phone
  const wontDecode = new Set();      // songs this phone can only stream
  const STREAM_BUFFER_LEAD = 2.0;    // seconds of audio to have ready before starting

  const coming = new Map(); // id -> { t0, got, size } while a song is downloading
  async function readAll(id, r) {
    const size = Number(r.headers.get("content-length")) || (trackById(id) || {}).size || 0;
    if (!size || !r.body || !r.body.getReader) return r.arrayBuffer();
    const p = { t0: performance.now(), got: 0, size }, rd = r.body.getReader(), parts = [];
    coming.set(id, p);
    try {
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        parts.push(value);
        p.got += value.length;
      }
    } finally { if (coming.get(id) === p) coming.delete(id); }
    const out = new Uint8Array(p.got);
    let o = 0;
    for (const x of parts) { out.set(x, o); o += x.length; }
    return out.buffer;
  }

  function fetchRaw(id) {
    if (!raw.has(id)) {
      const p = (async () => {
        for (let i = 0; i < 40; i++) {
          try {
            const r = await fetch("/api/song/" + id);
            if (r.ok) return await readAll(id, r);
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

  function streamCurrent() {
    return streamPlayer && state && streamPlayer.id === state.current ? streamPlayer : null;
  }
  function streamPlaying() {
    const sp = streamCurrent();
    return !!(sp && !sp.audio.paused && !sp.audio.ended);
  }
  function streamOutLat() {
    return (ctx ? (ctx.outputLatency || ctx.baseLatency || 0) : 0) + latencyMs / 1000;
  }
  function streamUrlFor(t) {
    if (localStreamUrls.has(t.id)) return localStreamUrls.get(t.id);
    const qs = new URLSearchParams();
    if (t.size) qs.set("size", String(t.size));
    if (t.chunks) qs.set("n", String(t.chunks));
    else if (t.size) qs.set("n", String(Math.ceil(t.size / CHUNK)));
    if (t.type) qs.set("type", t.type);
    const q = qs.toString();
    return "/api/song/" + t.id + (q ? "?" + q : "");
  }
  function streamCanUse(t) {
    return !!(t && !isYT(t) && !streamFailed.has(t.id) && ctx);
  }
  function streamBufferedEnd(a, pos) {
    const b = a.buffered;
    for (let i = 0; i < b.length; i++) {
      if (b.start(i) <= pos + 0.3 && b.end(i) >= pos) return b.end(i);
    }
    return -1;
  }
  function streamHasBuffer(a, pos) {
    if (a.readyState >= 4) return true;
    const end = streamBufferedEnd(a, pos);
    if (end < 0) return false;
    const dur = isFinite(a.duration) && a.duration > 0 ? a.duration : 0;
    const remain = dur ? Math.max(0, dur - pos) : STREAM_BUFFER_LEAD;
    const want = Math.min(STREAM_BUFFER_LEAD, Math.max(0.5, remain));
    return end >= pos + want - 0.05;
  }
  function stopStream() {
    const sp = streamPlayer;
    if (!sp) return;
    streamPlayer = null;
    endStream(sp);
  }
  function endStream(sp) {
    sp.stopped = true;
    clearTimeout(sp.timer);
    clearTimeout(sp.swap);
    try { sp.audio.pause(); } catch {}
    try { sp.audio.removeAttribute("src"); sp.audio.load(); } catch {}
    try { sp.source.disconnect(); sp.gain.disconnect(); } catch {}
    try { sp.audio.remove(); } catch {}
  }
  // The song has finished loading: carry on with the exact player, from the same moment.
  // Streaming can't be placed exactly on a phone; the exact player can, and needs no corrections.
  function handOver() {
    const sp = streamCurrent();
    if (!sp || !buffers.has(sp.id)) return;
    clearTimeout(sp.swap);
    const sounding = !sp.audio.paused;
    if (sounding && state.playing && ctx.state === "running") {
      const S = serverNow() + 150, c = ctxAtServer(S);
      const exact = (S - state.startAt) / 1000, streamed = sp.audio.currentTime + (c - ctx.currentTime);
      // a long song is unpacked in sections: have the right one ready first
      const b = buffers.get(sp.id), k = b.isLong && b.segOf((exact + 0.5) * b.sr);
      if (b.isLong && !b.segs.has(k)) { b.want([k, k + 1]); sp.swap = setTimeout(handOver, 300); return; }
      sp.swaps = (sp.swaps || 0) + 1;
      // Far apart although the stream is on time: the phone's report of its audio position is out of date. Ask again shortly.
      if (Math.abs(exact - streamed) > 0.6 && Math.abs(sp.lastErr || 0) < 0.6 && sp.swaps < 12) { sp.swap = setTimeout(handOver, 500); return; }
    }
    streamPlayer = null;
    lastStreamErr = null;
    clearTimeout(sp.timer);
    reconcile();
    if (!sounding || !player) { endStream(sp); return; }
    const c = player.startCtx, g = sp.gain.gain;
    g.setValueAtTime(1, c);
    g.linearRampToValueAtTime(0, c + 0.02);
    sp.stopped = true;
    setTimeout(() => endStream(sp), Math.max(0, c - ctx.currentTime) * 1000 + 150);
  }
  function streamFallback(sp, why) {
    if (streamPlayer !== sp) return;
    if (sp.id) streamFailed.add(sp.id);
    console.warn("streaming failed, falling back to full download:", why);
    lastStreamErr = null;
    stopStream();
    loadError = false;
    loadErrorWhy = "";
    streamTick(); // no-op, clears state
    if (state && state.current === sp.id) loadCurrent();
    updateStatus();
  }
  function ensureStream(t) {
    if (streamPlayer && streamPlayer.id === t.id && streamPlayer.gen === engineGen) return streamPlayer;
    stopStream();
    if (!ctx || !router) return null;
    const audio = document.createElement("audio");
    audio.preload = "auto";
    audio.playsInline = true;
    audio.setAttribute("playsinline", "");
    audio.setAttribute("webkit-playsinline", "");
    audio.style.display = "none";
    audio.dataset.song = t.id;
    audio.className = "stream-audio";
    audio.src = streamUrlFor(t);
    document.body.appendChild(audio);
    let source, gain;
    try {
      source = ctx.createMediaElementSource(audio);
      gain = ctx.createGain();
      source.connect(gain);
      gain.connect(router.bus);
    } catch (e) {
      try { audio.remove(); } catch {}
      streamFailed.add(t.id);
      console.warn("streaming unavailable:", e && e.message ? e.message : e);
      return null;
    }
    const sp = { id: t.id, audio, source, gain, gen: engineGen, stopped: false, lastErr: null, error: null, lead: 0.4, timer: null, errs: [], quietUntil: 0, wait: 2000, playId: null };
    streamPlayer = sp;
    lastStreamErr = null;
    const alive = () => streamPlayer === sp && !sp.stopped;
    audio.addEventListener("loadedmetadata", () => {
      if (!alive()) return;
      const d = audio.duration;
      const track = trackById(t.id);
      if (d > 0 && isFinite(d) && track && !track.duration) send({ type: "duration", id: t.id, duration: d });
      streamTick();
      updateStatus();
    });
    for (const ev of ["canplay", "progress", "seeked", "playing", "pause", "waiting"]) {
      audio.addEventListener(ev, () => {
        if (!alive()) return;
        streamTick();
        updateStatus();
      });
    }
    audio.addEventListener("error", () => {
      if (!alive()) return;
      const err = audio.error;
      streamFallback(sp, err ? `media error ${err.code || ""} ${err.message || ""}`.trim() : "media error");
    });
    return sp;
  }
  function streamTick() {
    const sp = streamPlayer;
    if (!sp || !state || !ctx || ctx.state !== "running" || sp.stopped) return;
    const t = curTrack();
    if (!t || sp.id !== t.id || isYT(t)) return;
    const a = sp.audio;
    if (!state.playing) {
      if (!a.paused) { try { a.pause(); } catch {} }
      const target = Math.max(0, state.pausePos || 0);
      if (a.readyState >= 1 && !a.seeking && Math.abs(a.currentTime - target) > 0.35) {
        try { a.currentTime = target; } catch {}
      }
      return;
    }
    if (!clock.ready) {
      if (!a.paused) { try { a.pause(); } catch {} }
      return;
    }
    const dur = isFinite(a.duration) && a.duration > 0 ? a.duration : (t.duration || 0);
    if (sp.playId !== state.playId) { // new song, play or seek
      sp.playId = state.playId;
      clearTimeout(sp.timer); sp.timer = null;
      sp.errs = []; sp.quietUntil = 0; sp.wait = 2000; sp.lead = 0.4; sp.measured = false;
    }
    // where the song should be right now (below zero: it hasn't started yet)
    const expected = (serverNow() - state.startAt) / 1000 + streamOutLat();
    if (dur && expected >= dur - 0.05) return;
    if (a.seeking) return;
    if (a.paused) {
      if (sp.timer || a.readyState < 2) return;
      // Stop at a spot a little ahead, then press play when the room gets there.
      const ahead = a.currentTime - expected;
      if (ahead < streamLag || (ahead > 4 && a.currentTime > 0.05)) {
        const target = Math.max(0, expected + sp.lead);
        if (dur && target >= dur - 0.1) return;
        if (Math.abs(a.currentTime - target) > 0.02) {
          sp.lead = Math.min(3, sp.lead * 1.6); // slow to jump? aim further ahead next time
          try { a.currentTime = target; } catch {}
          return;
        }
      }
      if (!streamHasBuffer(a, a.currentTime)) return;
      const id = state.playId;
      sp.timer = setTimeout(() => {
        sp.timer = null;
        if (streamPlayer !== sp || sp.stopped || !state || !state.playing || state.playId !== id || ctx.state !== "running") return;
        a.playbackRate = 1;
        sp.quietUntil = performance.now() + 700;
        const p = a.play();
        if (p && p.catch) p.catch((e) => {
          if (e && e.name === "AbortError") return;
          streamFallback(sp, e && e.name ? e.name : "play failed");
        });
      }, Math.max(0, ahead - streamLag) * 1000);
      return;
    }
    // Playing. Every correction can be heard, so leave it alone unless it's clearly out, then wait longer each time.
    // Small differences go away when the exact player takes over.
    const err = a.currentTime - expected;
    sp.lastErr = lastStreamErr = err;
    if (a.readyState < 3) { sp.errs = []; sp.quietUntil = performance.now() + 700; return; } // out of data
    if (performance.now() < sp.quietUntil) return;
    sp.errs.push(err);
    if (sp.errs.length < 5) return;
    const med = [...sp.errs].sort((x, y) => x - y)[2];
    sp.errs = [];
    if (!sp.measured) { sp.measured = true; streamLag = Math.max(0, Math.min(1, streamLag - med)); localStorage.setItem("streamLag", streamLag.toFixed(3)); } // start the next one earlier
    if (Math.abs(med) < 0.6 && !wontDecode.has(sp.id)) return; // the exact player will take over
    if (Math.abs(med) < 0.12) return;
    sp.jumpLag = sp.jumpLag == null ? 0 : Math.max(0, Math.min(1.5, sp.jumpLag - med)); // how late the last jump landed
    const target = expected + sp.jumpLag;
    if (dur && target >= dur - 0.1) return;
    sp.quietUntil = performance.now() + sp.wait;
    sp.wait = Math.min(30000, sp.wait * 2);
    try { a.currentTime = target; } catch {}
  }
  every(250, () => {
    if (streamPlayer) { streamTick(); updateStatus(); }
    else if (behind || (state && wontDecode.has(state.current))) tryStream();
  });

  function prefetchNext(id) {
    if (!id || loadingNextId === id) return;
    if (buffers.has(id)) { schedulePreNext(); return; }
    loadingNextId = id;
    ensureDecoded(id)
      .then(() => schedulePreNext())
      .catch(() => {})
      .finally(() => {
        if (loadingNextId === id) loadingNextId = null;
        prefetchAll();
      });
  }

  // The exact player needs the whole song, so that is always loaded, starting as soon as the song is picked. Streaming
  // is only for when somebody pressed play and the rest of the download would still take a while (big song, slow
  // connection): switching from one to the other is never as smooth as not having to.
  let behind = null; // { id, gen, since, ready }
  function streamInstead(id) {
    if (!state || !state.playing || !clock.ready || buffers.has(id) || streamCurrent()) return false;
    if (wontDecode.has(id)) return true;
    const now = performance.now(), waited = Math.min(now - behind.since, serverNow() - state.startAt);
    const p = coming.get(id);
    if (!p) return waited > 6000; // no answer yet, or unpacking
    const took = now - p.t0;
    if (took < 400) return false;
    return p.got ? (took * (p.size - p.got)) / p.got > 4000 : took > 2000;
  }
  function loadExact(id) {
    if (wontDecode.has(id) || (behind && behind.id === id && behind.gen === engineGen)) return;
    const job = behind = { id, gen: engineGen, since: performance.now() };
    const mine = () => behind === job && job.gen === engineGen && state && state.current === id;
    ensureDecoded(id).then((b) => {
      if (!mine()) return;
      behind = null;
      const t = trackById(id);
      if (t && !t.duration) send({ type: "duration", id, duration: b.duration });
      if (streamCurrent()) handOver(); else reconcile();
      updateStatus();
      const next = nextTrackId(state.tracks.findIndex((x) => x.id === id));
      if (next && !isYT(trackById(next))) prefetchNext(next); else prefetchAll();
    }).catch((e) => {
      if (!mine()) return;
      behind = null;
      console.warn("can't load the whole song, so it will be streamed:", e && e.message);
      wontDecode.add(id);
      loadCurrent();
    });
  }
  // the song isn't ready for the exact player yet
  function tryStream() {
    const t = curTrack();
    if (!t || !streamCanUse(t) || !(behind || wontDecode.has(t.id)) || !streamInstead(t.id)) return;
    stopPlayer();
    cancelPreNext();
    if (ensureStream(t)) streamTick();
    updateStatus();
  }

  async function loadCurrent() {
    if (!ctx || !state) return;
    const ids = state.tracks.map((t) => t.id);
    const id = state.current;
    const next = nextTrackId(ids.indexOf(id));
    const keep = new Set([id, next]);
    for (const k of [...buffers.keys()]) if (!keep.has(k)) buffers.delete(k);
    for (const k of [...raw.keys()]) {
      const tk = trackById(k);
      if (!tk || (!keep.has(k) && (tk.size || 0) > PREFETCH_MAX)) raw.delete(k);
    }
    if (preNext && !keep.has(preNext.id)) cancelPreNext();
    lastLoadTry = performance.now();
    if (!id) { stopStream(); updateStatus(); return; }
    const curT = trackById(id);
    const nextIsAudio = next && !isYT(trackById(next));
    if (isYT(curT)) {
      stopStream();
      loadingCurrentId = null;
      ensureYT();
      ytTick();
      updateStatus();
      if (nextIsAudio) prefetchNext(next);
      return;
    }
    if (!buffers.has(id) && streamCanUse(curT)) {
      if (streamPlayer && streamPlayer.id !== id) stopStream();
      loadingCurrentId = null;
      loadError = false;
      loadErrorWhy = "";
      loadExact(id);
      if (!streamCurrent()) reconcile(); // stops the previous song
      tryStream();
      updateStatus();
      return;
    }
    if (streamCurrent()) { handOver(); updateStatus(); return; } // loaded, but still streaming
    // Exact-buffer path (already decoded, or streaming unavailable/failed).
    stopStream();
    loadError = false;
    updateStatus();
    const gen = engineGen;
    loadingCurrentId = id;
    try {
      const b = await ensureDecoded(id);
      if (gen !== engineGen || !state || state.current !== id) return;
      loadError = false;
      loadErrorWhy = "";
      const t = state.tracks.find((t) => t.id === id);
      if (t && !t.duration) send({ type: "duration", id, duration: b.duration });
      reconcile();
      updateStatus();
      if (nextIsAudio) prefetchNext(next);
    } catch (e) {
      console.error(e);
      if (gen === engineGen && state && state.current === id && !buffers.has(id)) {
        loadError = true;
        loadErrorWhy = (e && e.message) || "unknown error";
        updateStatus();
      }
    } finally {
      if (loadingCurrentId === id) loadingCurrentId = null;
      prefetchAll();
    }
  }

  let prefetching = false;
  async function prefetchAll() {
    if (prefetching || loadingCurrentId || behind || loadingNextId || streamCurrent()) return;
    prefetching = true;
    try {
      for (;;) {
        if (loadingCurrentId || behind || loadingNextId || streamCurrent()) break; // current/next get the bandwidth first
        let cached = 0;
        for (const k of raw.keys()) cached += (trackById(k) || {}).size || 0;
        if (cached > PREFETCH_TOTAL) break;
        if (!state) break;
        // Prefetch in play order starting after the current song, so the next few
        // songs are ready before far-away ones.
        const curIdx = state.tracks.findIndex((t) => t.id === state.current);
        const ordered = curIdx >= 0
          ? [...state.tracks.slice(curIdx + 1), ...state.tracks.slice(0, curIdx)]
          : state.tracks;
        const t = ordered.find((t) => !isYT(t) && !t.gone && !raw.has(t.id) && (t.size || 0) <= PREFETCH_MAX);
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
    else if (Date.now() - wokeAt < 8000 && !["ping", "status", "hello"].includes(m.type)) held.push(m); // pressed while still waking up
  }
  let held = [];

  let retry = 0;
  let lastMsgAt = 0, heardAt = 0; // heardAt is by the wall clock, which keeps counting while the phone is suspended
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
      $("#conn").textContent = asleep ? NAP_TEXT : "Connected";
      send({ type: "hello" });
      startPinging();
      sentStatus = null;
      updateStatus();
    };
    ws.onmessage = (ev) => {
      lastMsgAt = performance.now();
      heardAt = Date.now();
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === "pong") onPong(m);
      else if (m.type === "welcome") { myId = m.you; members = m.members || []; rememberSide(); onState(m.state); renderMembers(); applyRouting(); renderStereo(); held.splice(0).forEach(send); }
      else if (m.type === "closed" || m.type === "kicked") sentAway(m.type);
      else if (m.type === "state") onState(m.state);
      else if (m.type === "members") { members = m.members || []; rememberSide(); renderMembers(); applyRouting(); renderStereo(); }
    };
    ws.onclose = (ev) => {
      if (ev.code === 4003 || ev.code === 4004) { sentAway(ev.code === 4004 ? "closed" : "kicked"); return; }
      if (!asleep) $("#conn").textContent = "Reconnecting…";
      clearTimeout(pingTimer);
      // can't get in at all: was the room closed while this phone was away?
      if (!opened) fetch("/api/room?room=" + room).then((r) => { if (r.status === 404) sentAway("closed"); }).catch(() => {});
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, asleep ? NAP_PING_MS : Math.min(4000, 300 * 2 ** retry++));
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
    if (!asleep) $("#conn").textContent = "Reconnecting…";
    connect();
  }

  function updateMediaSession() {
    if (!("mediaSession" in navigator) || !state || asleep) return;
    const t = curTrack();
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: t ? t.name : "SyncBox", artist: "SyncBox", album: t && t.by ? "added by " + t.by : "" });
      navigator.mediaSession.playbackState = state.playing ? "playing" : "paused";
    } catch {}
  }
  if ("mediaSession" in navigator) {
    const h = (a, f) => { try { navigator.mediaSession.setActionHandler(a, () => { wakeUp(); f(); }); } catch {} };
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
    renderRepeat();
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
    if (asleep) return "asleep";
    if (!ctx || ctx.state !== "running" || stalled) return "muted";
    if (!state || !state.current) return "idle";
    const t = curTrack();
    if (isYT(t)) return ytStatus();
    const sp = streamCurrent();
    if (sp) {
      if (sp.error) return "error";
      const a = sp.audio;
      if (a.readyState < 1) return "loading";
      const streamDur = isFinite(a.duration) && a.duration > 0 ? a.duration : (t.duration || 0);
      if (state.playing && clock.ready) {
        const now = serverNow();
        if (state.startAt > now + 120) return streamHasBuffer(a, 0) ? "ready" : "loading";
        if (streamDur && now >= state.startAt + streamDur * 1000) return "ready";
        if (!a.paused) return "playing";
        const pos = Math.max(0, Math.min(streamDur || Infinity, (now - state.startAt) / 1000 + streamOutLat()));
        return streamHasBuffer(a, pos) ? "ready" : "loading";
      }
      const pos = Math.max(0, state.pausePos || 0);
      return a.readyState >= 2 || streamHasBuffer(a, pos) ? "ready" : "loading";
    }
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
    const sp = streamCurrent();
    const streamDur = sp && sp.audio && isFinite(sp.audio.duration) && sp.audio.duration > 0 ? sp.audio.duration : 0;
    return (t && t.duration) || streamDur || (buffers.get(state && state.current) || {}).duration ||
      (isYT(t) && ytReady && ytLoadedId === t.videoId ? yt.getDuration() || 0 : 0);
  };
  const curPos = () => {
    if (!state) return 0;
    const p = state.playing ? (serverNow() - state.startAt) / 1000 : state.pausePos;
    const d = curDuration();
    return Math.max(0, d ? Math.min(p, d) : p);
  };
  function renderRepeat() {
    const b = $("#repeatBtn");
    if (!b) return;
    const mode = repeatMode();
    b.setAttribute("aria-pressed", String(mode !== "off"));
    b.dataset.mode = mode;
    b.setAttribute("aria-label", mode === "off" ? "Repeat off" : mode === "all" ? "Repeat all songs" : "Repeat current song");
    b.title = mode === "off" ? "Repeat off — tap for repeat all" : mode === "all" ? "Repeat all songs — tap for repeat one" : "Repeat current song — tap to turn repeat off";
    $("#repeatLabel").textContent = mode === "off" ? "Repeat off" : mode === "all" ? "Repeat all" : "Repeat one";
  }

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
  const STAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" d="m12 3.5 2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9L3.5 9.7l5.9-.8z"/></svg>';
  const goesIn = (at) => { const d = Math.round((at - serverNow()) / 864e5); return d < 1 ? "deleted today unless played" : `deleted in ${d} day${d > 1 ? "s" : ""} unless played`; };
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
    $("#selDel").disabled = !n;
    $("#selSend").disabled = ![...view.picked].map(trackById).some((t) => t && !t.gone);
    const files = [...view.picked].map(trackById).filter((t) => t && !isYT(t) && !t.gone);
    $("#selKeep").disabled = !files.length;
    $("#selKeep").textContent = files.length && files.every((t) => t.keep) ? "Unkeep" : "Keep";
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
      if (t.keep) facts.push("kept");
      if (t.goes) facts.push(`<span class="goes">${goesIn(t.goes)}</span>`);
      if (t.gone) { li.classList.add("gone"); facts.splice(0, facts.length, "Deleted: not played for 30 days. Add it again to bring it back."); }
      const canKeep = !isYT(t) && !t.gone;
      li.innerHTML = `${view.selecting ? `<span class="check">${TICK}</span>` : canDrag ? `<span class="grip" title="Drag to rearrange">${GRIP}</span>` : ""}
        <div class="meta"><div class="name">${esc(t.name)}</div>
        <div class="muted small">${isYT(t) ? '<span class="ytBadge">YouTube</span> ' : ""}${facts.join(" · ")}</div></div>
        ${view.selecting ? "" : (canKeep ? `<button class="keep" aria-pressed="${!!t.keep}" aria-label="Keep" title="${t.keep ? "Kept: never deleted" : "Keep: don't delete this song when it isn't played"}">${STAR}</button>` : "") + '<button class="del" aria-label="Remove">×</button>'}`;
      if (view.selecting) {
        li.setAttribute("role", "checkbox");
        li.setAttribute("aria-checked", String(view.picked.has(t.id)));
        li.onclick = () => { if (!view.picked.delete(t.id)) view.picked.add(t.id); renderTracks(); };
      } else {
        if (!t.gone) li.onclick = () => send({ type: "load", id: t.id });
        const keep = li.querySelector(".keep");
        if (keep) keep.onclick = (e) => { e.stopPropagation(); send({ type: "keep", ids: [t.id], on: !t.keep }); };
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
  $("#selKeep").onclick = () => {
    const files = [...view.picked].map(trackById).filter((t) => t && !isYT(t) && !t.gone);
    send({ type: "keep", ids: files.map((t) => t.id), on: !files.every((t) => t.keep) });
    setSelecting(false);
  };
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

  const statusText = { lining: "Lining up…", needtap: "Needs a tap on the video", ad: "Catching up (ad?)", playing: "Playing", stuck: "Not playing!", ready: "Ready", loading: "Loading song…", error: "Couldn't load this song", muted: "No sound — needs Fix sound", idle: "Waiting for a song", joining: "Joining…", asleep: "Asleep" };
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
    if (asleep) return;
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
    else if (state.playing && roomVolume() < 0.15 && (player || streamPlaying() || isYT(t))) { txt = `Master volume is very low (${Math.round(roomVolume() * 100)}%) — slide it up`; cls += " warn"; }
    else if (isYT(t) && myStatus === "playing") { txt = "● Playing in sync (YouTube)"; cls += " ok"; }
    else if (state.playing && (player || streamPlaying())) {
      const es = effectiveSide();
      txt = "● Playing in sync" + (streamPlaying() ? " (streaming)" : "") + (es === "L" ? " · LEFT side" : es === "R" ? " · RIGHT side" : "");
      cls += " ok";
    }
    else if (state.playing && streamCurrent()) { txt = "Starting…"; cls += " warn"; }
    else if (state.playing && serverNow() < state.startAt) { txt = "Starting…"; }
    ls.textContent = txt;
    ls.className = cls;

    $("#syncInfo").textContent = clock.rtt == null ? "" :
      `clock ±${Math.max(1, Math.round(clock.rtt / 2))}ms · drift ${lastErr == null ? "–" : (lastErr * 1000).toFixed(1) + "ms"} · relocks ${resyncs} · auto-fixes ${autoFixes}` +
      (isYT(t) && ytLastErr != null ? `${ytLocked ? " · 🔒 locked" : " · syncing"} · video off by ${(ytLastErr * 1000).toFixed(0)}ms (start delay ${Math.round(ytSeekLead * 1000)}ms, load time ${ytPrime.toFixed(1)}s) · video relocks ${ytRelocks}` : "") +
      (streamCurrent() ? ` · stream ${streamCurrent().audio.paused ? "buffering" : "locked"} · off ${lastStreamErr == null ? "–" : (lastStreamErr * 1000).toFixed(0) + "ms"}` : "");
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
  $("#repeatBtn").onclick = () => {
    const next = { off: "all", all: "one", one: "off" }[repeatMode()];
    send({ type: "repeat", mode: next });
  };

  function renderLatency() {
    $("#latVal").textContent = `${latencyMs} ms`;
    localStorage.setItem("latencyMs", latencyMs);
  }
  const nudge = (d) => {
    latencyMs = Math.max(-500, Math.min(1000, latencyMs + d));
    renderLatency();
    if (player) { startPlayer(); schedulePreNext(); }
    if (streamCurrent()) streamTick();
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
  let uploads = 0;
  async function uploadSong(f, opts) {
    uploads++;
    try { return await uploadSongNow(f, opts); } finally { uploads--; }
  }
  async function uploadSongNow(f, opts = {}) {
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
    // Keep the file we just uploaded in memory before the room announces it, so
    // this phone doesn't re-download it if it becomes the current song.
    const localBuf = f.arrayBuffer();
    localBuf.catch(() => {});
    if (!raw.has(id)) raw.set(id, localBuf);
    let localUrl = null;
    try {
      localUrl = URL.createObjectURL(f);
      localStreamUrls.set(id, localUrl);
    } catch {}
    let r, j;
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          r = await fetch("/api/upload/done", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ room, id, n, size: f.size, name, by: myName, about: await length }),
          });
          j = await r.json().catch(() => ({}));
          if (r.ok || (r.status < 500 && r.status !== 429) || attempt >= 3) break;
        } catch (e) {
          if (attempt >= 3) throw e;
        }
        await sleep(1500 * attempt);
      }
      if (!r.ok) throw new Error(j.error || "upload didn't finish");
    } catch (e) {
      if (raw.get(id) === localBuf) raw.delete(id);
      if (localUrl && localStreamUrls.get(id) === localUrl) {
        localStreamUrls.delete(id);
        URL.revokeObjectURL(localUrl);
      }
      throw e;
    }
    if (!raw.has(id)) raw.set(id, localBuf);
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
  let ytResults = [], ytSearchSeq = 0, ytJobSeq = 0, ytJobs = [];
  const YT_MAX_CONVERSIONS = 3;
  let ytConvActive = 0;
  const ytConvWaiters = [];
  const ytCancelError = () => Object.assign(new Error("cancelled"), { cancelled: true });
  const isYtCancel = (e) => !!(e && (e.cancelled || /cancel/i.test(e.name || "")));
  async function ytFetchJson(url, opts) {
    let r;
    try { r = await fetch(url, opts); }
    catch (e) { const err = new Error("connection problem"); err.retryable = true; throw err; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(j.error || ("HTTP " + r.status));
      err.status = r.status;
      err.retryable = r.status >= 500 || r.status === 429 || r.status === 408;
      throw err;
    }
    return j;
  }
  function ytUpdateAddBtn() {
    const n = ytJobs.filter((j) => !j.done).length;
    const b = $("#ytAddBtn");
    if (b) {
      b.textContent = n ? `+ YouTube (${n})` : "+ YouTube";
      b.title = n ? `${n} YouTube job${n === 1 ? "" : "s"} running — tap to view` : "";
    }
    const chip = $("#ytActive");
    if (chip) {
      chip.textContent = n ? `${n} working` : "";
      chip.classList.toggle("hidden", !n);
    }
  }
  function ytCreateJobCard(job) {
    const el = document.createElement("div");
    el.className = "ytJob";
    const head = document.createElement("div");
    head.className = "ytJobHead";
    const title = document.createElement("div");
    title.className = "ytJobTitle";
    title.textContent = job.title;
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "pill";
    btn.textContent = "Cancel";
    btn.onclick = () => {
      if (!job.done) {
        ytCancelJob(job);
        btn.disabled = true;
        btn.textContent = "Cancelling…";
      } else {
        if (job.cleanup) { try { job.cleanup(); } catch {} job.cleanup = null; }
        el.remove();
        ytJobs = ytJobs.filter((x) => x !== job);
        ytUpdateAddBtn();
      }
    };
    head.append(title, btn);
    const prog = document.createElement("div");
    prog.className = "progress ytProgress";
    const bar = document.createElement("div");
    prog.appendChild(bar);
    const status = document.createElement("div");
    status.className = "muted small ytJobStatus";
    status.textContent = "Starting…";
    el.append(head, prog, status);
    const box = $("#ytJobs");
    if (box) box.appendChild(el);
    const finished = ytJobs.filter((j) => j.done);
    while (finished.length > 8) {
      const old = finished.shift();
      if (old.cleanup) { try { old.cleanup(); } catch {} old.cleanup = null; }
      if (old.el) old.el.remove();
      ytJobs = ytJobs.filter((x) => x !== old);
    }
    job.el = el; job.titleEl = title; job.barEl = bar; job.statusEl = status; job.btnEl = btn;
  }
  function ytSetJob(job, frac, text, cls) {
    job.progress = frac;
    if (!job.el) return;
    job.barEl.style.width = Math.round(Math.max(0, Math.min(1, frac)) * 100) + "%";
    job.statusEl.textContent = text || "";
    job.statusEl.className = "muted small ytJobStatus" + (cls ? " " + cls : "");
  }
  function ytFinishJob(job) {
    job.done = true;
    if (job.btnEl) {
      job.btnEl.disabled = false;
      job.btnEl.textContent = "Dismiss";
    }
    ytUpdateAddBtn();
  }
  function ytDeleteTorBox(job, id) {
    const jid = id !== undefined ? id : job.tbJobId;
    if (!jid) return;
    if (job.tbJobId === jid) job.tbJobId = null;
    fetch("/api/youtube/job?id=" + encodeURIComponent(jid), { method: "DELETE" }).catch(() => {});
  }
  function ytConvSlot(job) {
    return new Promise((resolve, reject) => {
      if (job.cancelRequested) return reject(ytCancelError());
      const grant = () => {
        ytConvActive++;
        job.waitingSlot = null;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          ytConvActive--;
          while (ytConvWaiters.length) {
            const w = ytConvWaiters.shift();
            if (w.job.cancelRequested) { w.reject(ytCancelError()); continue; }
            w.grant();
            break;
          }
        });
      };
      if (ytConvActive < YT_MAX_CONVERSIONS) grant();
      else {
        const waiter = { job, grant, reject };
        job.waitingSlot = waiter;
        ytConvWaiters.push(waiter);
        ytSetJob(job, 0.1, "Waiting for a conversion slot…");
      }
    });
  }
  function ytCancelJob(job) {
    if (!job || job.done) return;
    job.cancelRequested = true;
    if (job.waitingSlot) {
      const w = job.waitingSlot;
      job.waitingSlot = null;
      const i = ytConvWaiters.indexOf(w);
      if (i >= 0) ytConvWaiters.splice(i, 1);
      try { w.reject(ytCancelError()); } catch {}
    }
    if (job.lib && job.lib.cancel) { try { job.lib.cancel(job.libId); } catch {} }
    ytDeleteTorBox(job);
    ytSetJob(job, job.progress || 0, "Cancelling…");
  }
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
    if (!q) return;
    const seq = ++ytSearchSeq;
    ytResults = [];
    $("#ytResults").innerHTML = "";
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
  async function ytGetJobRetry(job, id) {
    let fails = 0;
    for (;;) {
      if (job.cancelRequested) throw ytCancelError();
      try {
        const s = await ytFetchJson("/api/youtube/job?id=" + encodeURIComponent(id));
        fails = 0;
        return s;
      } catch (e) {
        if (isYtCancel(e) || job.cancelRequested) throw ytCancelError();
        fails++;
        if (!e.retryable || fails >= 4) throw e;
        ytSetJob(job, job.progress || 0.08, `Connection issue (${e.message}) — retrying (${fails}/4)…`, "warn");
        await sleep(1000 * fails);
      }
    }
  }
  async function ytFetchTorBox(job) {
    let lastErr = null;
    for (let fetchAttempt = 1; fetchAttempt <= 3; fetchAttempt++) {
      if (job.cancelRequested) throw ytCancelError();
      let jobId = 0;
      try {
        let created = null, createErr = null;
        for (let ca = 1; ca <= 2; ca++) {
          if (job.cancelRequested) throw ytCancelError();
          try {
            created = await ytFetchJson("/api/youtube/job", {
              method: "POST", headers: { "content-type": "application/json" },
              body: JSON.stringify({ videoId: job.itemId, room, by: myName }),
            });
            break;
          } catch (e) {
            if (isYtCancel(e) || job.cancelRequested) throw ytCancelError();
            createErr = e;
            if (!e.retryable || ca >= 2) break;
            ytSetJob(job, 0.03, `Couldn't start (${e.message}) — retrying…`, "warn");
            await sleep(1000);
          }
        }
        if (!created) throw createErr || new Error("Couldn't start the download");
        jobId = job.tbJobId = created.id;
        ytSetJob(job, 0.05, created.cached ? "TorBox has it cached — almost ready…" : "TorBox is fetching the video from YouTube…");
        const started = Date.now();
        for (;;) {
          await sleep(created.cached ? 600 : 1500);
          if (job.cancelRequested) throw ytCancelError();
          const s = await ytGetJobRetry(job, jobId);
          if (s.status === "ready") return { ...s, jobId };
          if (s.status === "error") throw new Error(s.error || "TorBox couldn't fetch this video");
          const bits = [String(s.status || "working")];
          if (s.size) bits.push(mb(s.size));
          if (s.speed) bits.push((s.speed / 1e6).toFixed(1) + " MB/s");
          if (s.eta) bits.push("eta " + s.eta + "s");
          bits.push(Math.round((Date.now() - started) / 1000) + "s");
          ytSetJob(job, 0.08, "TorBox: " + bits.join(" · "));
          if (Date.now() - started > 15 * 60 * 1000) throw new Error("Timed out waiting for TorBox");
        }
      } catch (e) {
        if (isYtCancel(e) || job.cancelRequested) throw ytCancelError();
        lastErr = e;
        if (jobId) ytDeleteTorBox(job, jobId);
        if (fetchAttempt >= 3) throw lastErr;
        const wait = fetchAttempt * 2000;
        ytSetJob(job, 0.05, `Fetch failed: ${e.message} — retrying (${fetchAttempt}/3) in ${wait / 1000}s…`, "warn");
        await sleep(wait);
      }
    }
    throw lastErr || new Error("TorBox couldn't fetch this video");
  }
  async function ytConvertRetry(job, ready, outName) {
    job.lib = await ensureYtConvertLib();
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (job.cancelRequested) throw ytCancelError();
      const release = await ytConvSlot(job);
      let failed = null;
      try {
        if (job.cancelRequested) throw ytCancelError();
        let last = 0;
        return await job.lib.run({
          id: job.libId,
          url: location.origin + ready.path,
          format: job.fmtKey,
          filename: outName,
          onProgress: (p, bytes) => {
            const now = Date.now();
            if (p < 1 && now - last < 120) return;
            last = now;
            ytSetJob(job, 0.1 + p * 0.55, `Converting to ${job.fmt.label}… ${Math.round(p * 100)}%` + (bytes ? " · " + mb(bytes) : ""));
          },
        });
      } catch (e) {
        failed = e;
        if (isYtCancel(e) || job.cancelRequested || /cancel/i.test(e.name || "")) throw ytCancelError();
      } finally {
        release();
      }
      lastErr = failed;
      if (attempt >= 3) break;
      if (job.cancelRequested) throw ytCancelError();
      ytSetJob(job, 0.1, `Conversion failed (${failed.message}) — retrying (${attempt}/3)…`, "warn");
      await sleep(attempt * 1500);
    }
    throw lastErr || new Error("Conversion failed");
  }
  async function ytRunJob(job) {
    let converted = null;
    try {
      if (job.cancelRequested) throw ytCancelError();
      const ready = await ytFetchTorBox(job);
      if (job.cancelRequested) throw ytCancelError();
      const title = String(ready.title || job.title || "YouTube video").replace(/\s+/g, " ").trim().replace(/\.(webm|mp4|m4a|mp3)$/i, "");
      const base = title.replace(/[\\/:*?"<>|]/g, "_").replace(/\.+$/, "").slice(0, 100) || "YouTube audio";
      const outName = base + "." + job.fmt.ext;
      job.title = title;
      if (job.titleEl) job.titleEl.textContent = title;
      ytSetJob(job, 0.1, "Loading converter…");
      converted = await ytConvertRetry(job, ready, outName);
      if (job.cancelRequested) throw ytCancelError();
      ytDeleteTorBox(job, ready.jobId);
      if (job.action === "save") {
        ytSetJob(job, 0.68, "Starting download…");
        const savedSize = converted.size;
        const a = document.createElement("a");
        a.href = converted.blobUrl;
        a.download = converted.filename || outName;
        a.rel = "noopener";
        document.body.appendChild(a);
        a.click();
        a.remove();
        job.cleanup = converted.cleanup || null;
        converted = null;
        ytSetJob(job, 1, `Saved ${outName} (${mb(savedSize)}) — check your Downloads. It wasn't added to this room.`, "ok");
        ytFinishJob(job);
      } else {
        ytSetJob(job, 0.68, "Uploading to SyncBox…");
        const file = converted.file;
        const cleanup = converted.cleanup || null;
        const up = await uploadSong(file, {
          name: base,
          type: job.fmt.mime,
          onProgress: (done, total) => ytSetJob(job, 0.68 + 0.32 * (done / total), `Uploading to SyncBox… ${mb(done)} of ${mb(total)}`),
        });
        if (cleanup) cleanup();
        converted = null;
        ytSetJob(job, 1, `Added "${up.name}" to Songs — it plays in sync like any upload.`, "ok");
        ytFinishJob(job);
      }
    } catch (e) {
      if (converted && converted.cleanup) { try { converted.cleanup(); } catch {} }
      if (job.tbJobId) ytDeleteTorBox(job);
      if (isYtCancel(e) || job.cancelRequested) ytSetJob(job, 0, "Cancelled.");
      else ytSetJob(job, 0, "Error: " + (e && e.message ? e.message : String(e)), "bad");
      ytFinishJob(job);
    }
  }
  function ytStart(item, action) {
    const fmtKey = $("#ytFmt").value === "mp3" ? "mp3" : "m4a";
    const fmt = YT_FMT[fmtKey];
    ytJobSeq++;
    const job = {
      key: ytJobSeq, libId: "ytjob-" + ytJobSeq, itemId: item.id, action, fmtKey, fmt,
      title: item.title || "YouTube video", cancelRequested: false, done: false,
      progress: 0, tbJobId: null, waitingSlot: null, lib: null, cleanup: null,
    };
    ytJobs.push(job);
    ytCreateJobCard(job);
    ytUpdateAddBtn();
    ytRunJob(job);
  }
  let ytSavedScroll = 0;
  function ytLockBody(lock) {
    const b = document.body;
    if (lock) {
      ytSavedScroll = window.scrollY || document.documentElement.scrollTop || 0;
      b.style.position = "fixed";
      b.style.top = `-${ytSavedScroll}px`;
      b.style.left = "0";
      b.style.right = "0";
      b.style.width = "100%";
      b.style.overflow = "hidden";
    } else {
      b.style.position = "";
      b.style.top = "";
      b.style.left = "";
      b.style.right = "";
      b.style.width = "";
      b.style.overflow = "";
      window.scrollTo(0, ytSavedScroll);
    }
  }
  const ytOpen = () => {
    if ($("#yt").classList.contains("hidden")) ytLockBody(true);
    $("#yt").classList.remove("hidden");
    const sc = $("#ytScroll");
    if (sc) sc.scrollTop = 0;
    setTimeout(() => $("#ytSearchInput").focus(), 50);
  };
  const ytHide = () => {
    if ($("#yt").classList.contains("hidden")) return;
    $("#yt").classList.add("hidden");
    ytLockBody(false);
  };
  $("#ytAddBtn").onclick = ytOpen;
  $("#ytClose").onclick = ytHide;
  $("#yt").onclick = (e) => { if (e.target.id === "yt") ytHide(); };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#yt").classList.contains("hidden")) ytHide();
  });
  $("#ytSearchForm").onsubmit = async (e) => {
    e.preventDefault();
    const q = $("#ytSearchInput").value.trim();
    if (!q) return;
    const btn = $("#ytSearchBtn");
    btn.disabled = true; btn.textContent = "Searching…";
    try { await ytSearch(q); }
    finally { btn.disabled = false; btn.textContent = "Search"; }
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

  // Keep the screen on while there's something to stay on for; otherwise let the phone's own auto-lock work.
  const busy = () => !!(state && state.playing) || uploads > 0 || ytJobs.some((j) => !j.done);
  let wakeLock = null, askingForLock = false, lockRefusedAt = 0;
  async function requestWakeLock() {
    if (!busy()) {
      const w = wakeLock;
      wakeLock = null;
      if (w) w.release().catch(() => {});
      return;
    }
    if (askingForLock || Date.now() - lockRefusedAt < 30000 || (wakeLock && !wakeLock.released) || !("wakeLock" in navigator) || document.visibilityState !== "visible") return;
    askingForLock = true;
    try { wakeLock = await navigator.wakeLock.request("screen"); } catch { lockRefusedAt = Date.now(); } // e.g. Low Power Mode
    askingForLock = false;
  }

  // ---------------------------------------------------------------------------
  // Sleep. After 10 minutes with nothing playing and nobody using the room, this phone stops everything that
  // drains it: the silent sound, the audio engine, every repeating check and the 2-second pings. The connection
  // stays open with one tiny message a minute, which Cloudflare answers without waking the room. So a phone that
  // is still running wakes by itself when somebody uses the room. A locked iPhone gets suspended by iOS once
  // the silent sound stops, and wakes when the page is opened.
  // ---------------------------------------------------------------------------
  function napPing() {
    clearTimeout(pingTimer);
    if (Date.now() - heardAt > NAP_PING_MS * 2.5) { reconnectNow(); return; }
    if (ws && ws.readyState === 1) ws.send(NAP_PING);
    pingTimer = setTimeout(napPing, NAP_PING_MS);
  }
  function goToSleep() {
    asleep = true;
    for (const c of checks) clearInterval(c.timer);
    updateStatus(); // tells the others
    requestWakeLock(); // nothing to stay on for: lets go of the screen
    stopPlayer();
    cancelPreNext();
    if (keepAlive) keepAlive.pause();
    ctx.suspend().catch(() => {});
    try { if (navigator.audioSession) navigator.audioSession.type = "auto"; } catch {}
    try { navigator.mediaSession.playbackState = "none"; navigator.mediaSession.metadata = null; } catch {}
    $("#unlock").classList.add("hidden");
    $("#conn").textContent = NAP_TEXT;
    clearTimeout(pingTimer);
    pingTimer = setTimeout(napPing, NAP_PING_MS);
  }
  function wakeUp() {
    usedAt = Date.now();
    if (!asleep) return;
    asleep = false;
    wokeAt = usedAt;
    for (const c of checks) c.timer = setInterval(c.fn, c.ms);
    try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch {}
    startKeepAlive();
    ctx.resume().catch(() => {});
    clock.samples = []; clock.ready = false; // measure the clock again before playing anything
    $("#conn").textContent = "Connected";
    if (ws && ws.readyState === 1 && Date.now() - heardAt < NAP_PING_MS + 10000) {
      lastMsgAt = performance.now(); // it has been quiet on purpose
      startPinging();
    } else reconnectNow();
    if (state) applyState(state);
    updateStatus();
    requestWakeLock();
    requestAnimationFrame(frame);
  }
  // Any change to the room means it's in use.
  function onState(s) {
    const changed = !state || s.v !== state.v;
    if (changed) usedAt = Date.now();
    if (asleep && (changed || s.playing)) { state = s; wakeUp(); return; }
    if (asleep) { state = s; return; }
    applyState(s);
  }
  for (const e of ["pointerdown", "keydown"]) document.addEventListener(e, () => { if (ctx) wakeUp(); }, true);
  // iPhones may only bring the sound back during a tap
  document.addEventListener("click", () => {
    if (!ctx || Date.now() - wokeAt > 60000 || (ctx.state === "running" && !(keepAlive && keepAlive.paused))) return;
    startKeepAlive();
    ctx.resume().catch(() => {});
  }, true);

  // ---------------------------------------------------------------------------
  // Watchdog: every second, check this phone is connected, its audio is alive,
  // the song is loaded, and that it is actually playing when it should be.
  // ---------------------------------------------------------------------------
  let lastCt = -1;
  let lastOutCt = 0, outStallTicks = 0, outSeenMoving = false;
  let stallTicks = 0;
  let autoFixes = 0;
  every(1000, () => {
    if (!ctx) return;
    if (busy()) usedAt = Date.now();
    else if (Date.now() - usedAt > napAfter) { goToSleep(); return; }
    requestWakeLock();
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
    if (state && state.current && !isYT(curTrack()) && !streamCurrent() && !buffers.has(state.current) && now - lastLoadTry > 5000) loadCurrent();

    // 4) should be playing but isn't -> start it
    if (state && state.playing && !player && !streamCurrent()) reconcile();

    updateStatus();
  });

  // Full reset of this phone's audio (needs a tap, which is why it's a button)
  // Build a fresh audio engine. Must run inside a tap. Never waits on resume():
  // on iPhones that promise can hang, which used to leave the phone silent.
  function newAudioEngine() {
    stopStream();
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
    wontDecode.clear();
    const btn = $("#fixBtn");
    btn.textContent = "Fixing…";
    resetYT();
    stopPlayer();
    cancelPreNext();
    stopStream();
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
    if (asleep) return;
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
    if (asleep) { wakeUp(); return; }
    usedAt = Date.now();
    clock.samples = []; // the phone may have slept; re-measure the clock
    if (!ws || ws.readyState > 1) reconnectNow(); else if (ws.readyState === 1) startPinging();
    requestWakeLock();
    ctx.resume().catch(() => {}).finally(() => {
      onCtxState();
    });
  }
  document.addEventListener("visibilitychange", onWake);
  window.addEventListener("pageshow", onWake);
  window.addEventListener("online", () => { if (ctx && !(ws && ws.readyState === 0 && performance.now() - connectedAt < 3000)) reconnectNow(); });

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

  window.__debug = { get asleep() { return asleep; }, set napAfter(ms) { napAfter = ms; }, get keepAlive() { return keepAlive; }, get wakeLock() { return wakeLock; }, get yt() { return yt; }, get ytLead() { return ytSeekLead; }, get ctx() { return ctx; }, get ws() { return ws; }, stopPlayer: () => stopPlayer() };
  // test hook: song position this phone is sounding at wall-clock time W (ms)
  window.__sync = (W) => {
    if (!player) return null;
    const t = outTS();
    const q = W - performance.timeOrigin;
    const c = t.c + (q - t.p) / 1000;
    return { pos: player.offset + (c - player.startCtx), offset: clock.offset, rtt: clock.rtt, lastErr, resyncs, track: player.id, vol: router.master.gain.value, queued: !!player.queued, long: player.src.song ? { pieces: [...player.src.song.segs.keys()], nodes: player.src.nodes.length, shift: player.src.song.shift } : null, side: router.side, gains: Object.fromEntries(Object.entries(router.g).map(([k, g]) => [k, g.gain.value])) };
  };
})();
