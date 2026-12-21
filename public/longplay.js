// LongPlay: play long songs without unpacking the whole file into memory.
//
// A phone has to unpack (decode) a song into raw sound before Web Audio can
// play it, and raw sound is ~10x bigger than an MP3: a 20-minute MP3 becomes
// ~450 MB, which iPhones often refuse. Here a song is unpacked ~30 seconds at
// a time, just ahead of where it is playing, and the pieces are played
// back-to-back on the audio clock with tiny crossfades, so the timing is the
// same, sample for sample, as playing the whole file.
//
// MP3 pieces are cut at MP3 frame boundaries with some overlap. The decoder
// adds a fixed delay to a piece cut from the middle of a file, so once per song
// we measure that delay by matching one piece against the start of the song
// unpacked normally. WAV is raw sound already, so pieces are just copied out.
(() => {
  "use strict";

  const SEG_SEC = 30;   // seconds per piece
  const AHEAD = 4;      // pieces unpacked ahead of the play position (~2 minutes)
  const SEARCH = 5000;  // samples: how far the decoder delay is searched for
  const XF = 256;       // samples on each side of a seam that are crossfaded

  let oacs = {};
  function offline(sr) {
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!oacs[sr]) oacs[sr] = new OAC(2, 1, sr);
    return oacs[sr];
  }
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

  // ---------------------------------------------------------------- MP3 ----
  const BR = {
    V1L1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    V1L2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    V1L3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
    V2L1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    V2L23: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  };
  const SRS = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

  function frameHeader(u, i) {
    if (i + 4 > u.length || u[i] !== 0xff || (u[i + 1] & 0xe0) !== 0xe0) return null;
    const ver = (u[i + 1] >> 3) & 3, layer = (u[i + 1] >> 1) & 3;
    const bri = u[i + 2] >> 4, sri = (u[i + 2] >> 2) & 3, pad = (u[i + 2] >> 1) & 1;
    if (ver === 1 || layer === 0 || bri === 0 || bri === 15 || sri === 3) return null;
    const sr = SRS[ver][sri], v1 = ver === 3, L = 4 - layer;
    const br = (v1 ? (L === 1 ? BR.V1L1 : L === 2 ? BR.V1L2 : BR.V1L3) : (L === 1 ? BR.V2L1 : BR.V2L23))[bri] * 1000;
    let len, spf;
    if (L === 1) { len = (Math.floor((12 * br) / sr) + pad) * 4; spf = 384; }
    else if (L === 2 || v1) { len = Math.floor((144 * br) / sr) + pad; spf = 1152; }
    else { len = Math.floor((72 * br) / sr) + pad; spf = 576; }
    return { ver, L, sr, len, spf, mono: u[i + 3] >> 6 === 3 };
  }
  const same = (a, b) => b && a.sr === b.sr && a.L === b.L && a.ver === b.ver;

  function parseMp3(u) {
    let i = 0;
    if (u[0] === 0x49 && u[1] === 0x44 && u[2] === 0x33) { // ID3v2 tag at the start
      i = 10 + (((u[6] & 127) << 21) | ((u[7] & 127) << 14) | ((u[8] & 127) << 7) | (u[9] & 127)) + (u[5] & 0x10 ? 10 : 0);
    }
    const findSync = (from, limit) => {
      for (let p = from; p < Math.min(u.length, from + limit); p++) {
        const h = frameHeader(u, p);
        if (h && h.len > 4) {
          const h2 = frameHeader(u, p + h.len);
          if (same(h, h2) && (!first || same(first, h))) return p;
        }
      }
      return -1;
    };
    let first = null;
    const p0 = findSync(i, 1 << 16);
    if (p0 < 0) return null;
    first = frameHeader(u, p0);
    const offs = [];
    let p = p0;
    for (;;) {
      const h = frameHeader(u, p);
      if (same(first, h) && p + h.len <= u.length) { offs.push(p); p += h.len; continue; }
      const q = findSync(p + 1, 65536); // damaged bit: look for the next good frame
      if (q < 0) break;
      p = q;
    }
    offs.push(p); // end of the last frame
    const n = offs.length - 1;
    if (n < 50 || (p - p0) < 0.8 * (u.length - i)) return null; // not (mostly) an MP3
    // The first frame may be an info frame (Xing/Info/VBRI) with no sound in it
    let xing = null, delay = 0, padding = 0;
    const fb = offs[0];
    for (let k = fb + 4; k < fb + 64 && k + 8 < offs[1]; k++) {
      const tag = String.fromCharCode(u[k], u[k + 1], u[k + 2], u[k + 3]);
      if (tag === "Xing" || tag === "Info") {
        xing = { at: k, kind: "xing" };
        const flags = (u[k + 4] << 24) | (u[k + 5] << 16) | (u[k + 6] << 8) | u[k + 7];
        let j = k + 8 + (flags & 1 ? 4 : 0) + (flags & 2 ? 4 : 0) + (flags & 4 ? 100 : 0) + (flags & 8 ? 4 : 0);
        if (j + 24 < offs[1] && /^(LAME|Lavc|Lavf|GOGO)/.test(String.fromCharCode(...u.subarray(j, j + 4)))) {
          delay = (u[j + 21] << 4) | (u[j + 22] >> 4);
          padding = ((u[j + 22] & 15) << 8) | u[j + 23];
        }
        break;
      }
      if (tag === "VBRI" && k === fb + 36) { xing = { at: k, kind: "vbri" }; break; }
    }
    const f0 = xing ? 1 : 0;
    const total = (n - f0) * first.spf - (xing ? delay + padding : 0);
    return {
      kind: "mp3", u, offs, n, f0, xing, sr: first.sr, spf: first.spf, channels: first.mono ? 1 : 2,
      total, duration: total / first.sr,
    };
  }

  // the info frame, with its frame/byte counts rewritten to match a cut-down file
  function patchedInfoFrame(m, frames, bytes) {
    const f = m.u.slice(m.offs[0], m.offs[1]);
    const at = m.xing.at - m.offs[0];
    const put = (o, v) => { f[o] = (v >>> 24) & 255; f[o + 1] = (v >>> 16) & 255; f[o + 2] = (v >>> 8) & 255; f[o + 3] = v & 255; };
    if (m.xing.kind === "xing") {
      const flags = (f[at + 4] << 24) | (f[at + 5] << 16) | (f[at + 6] << 8) | f[at + 7];
      let j = at + 8;
      if (flags & 1) { put(j, frames); j += 4; }
      if (flags & 2) put(j, bytes);
    } else {
      put(at + 10, bytes);
      put(at + 14, frames);
    }
    return f;
  }

  // ---------------------------------------------------------------- WAV ----
  function parseWav(u) {
    const s = (o, n) => String.fromCharCode(...u.subarray(o, o + n));
    if (u.length < 44 || s(0, 4) !== "RIFF" || s(8, 4) !== "WAVE") return null;
    const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
    let o = 12, fmt = null, data = null;
    while (o + 8 <= u.length) {
      const id = s(o, 4);
      let size = dv.getUint32(o + 4, true);
      if (id === "fmt ") {
        let format = dv.getUint16(o + 8, true);
        if (format === 0xfffe && size >= 40) format = dv.getUint16(o + 32, true);
        fmt = { format, ch: dv.getUint16(o + 10, true), sr: dv.getUint32(o + 12, true), bits: dv.getUint16(o + 22, true) };
      } else if (id === "data") {
        if (!size || o + 8 + size > u.length) size = u.length - o - 8;
        data = { at: o + 8, size };
        break;
      }
      o += 8 + size + (size & 1);
    }
    if (!fmt || !data || !fmt.ch || !fmt.sr) return null;
    const okFmt = (fmt.format === 1 && [8, 16, 24, 32].includes(fmt.bits)) || (fmt.format === 3 && fmt.bits === 32);
    if (!okFmt) return null;
    const frameBytes = (fmt.bits / 8) * fmt.ch;
    const total = Math.floor(data.size / frameBytes);
    return { kind: "wav", u, dv, fmt, data, frameBytes, sr: fmt.sr, channels: fmt.ch, total, duration: total / fmt.sr };
  }

  // ------------------------------------------------------------ LongSong ---
  class LongSong {
    constructor(info) {
      Object.assign(this, info);
      this.isLong = true;
      this.segLen = info.kind === "mp3" ? Math.ceil((SEG_SEC * info.sr) / info.spf) * info.spf : SEG_SEC * info.sr;
      this.nSegs = Math.max(1, Math.ceil(this.total / this.segLen));
      this.segs = new Map();  // k -> { buf, first }  (first = song sample at buf[0])
      this.queue = [];
      this.busy = false;
      this.shift = 0;         // mp3: decoder delay of a piece cut from the middle
      this.voices = new Set();
      if (this.kind === "mp3") this.K = Math.ceil((SEARCH + 11000) / this.spf); // overlap, in frames
    }
    get length() { return this.total; }
    get sampleRate() { return this.sr; }
    get numberOfChannels() { return this.channels; }
    seam(k) { return Math.min(k * this.segLen, this.total); }
    segOf(sample) { return Math.min(this.nSegs - 1, Math.max(0, Math.floor(sample / this.segLen))); }

    async prepare() {
      if (this.kind !== "mp3") return this;
      // the start of the song, unpacked like a whole file (with its info frame),
      // fixes the song's timeline; a piece cut from the middle is then matched to it
      const m = this, K = this.K;
      const headEnd = Math.min(m.n, m.f0 + Math.ceil((this.segLen + XF + SEARCH) / m.spf) + K);
      const head = await this.decodeFrames(m.f0, headEnd, true);
      this.segs.set(0, { buf: head, first: 0 });
      this.shift = await this.measureShift(head);
      return this;
    }

    async decodeFrames(a, b, withInfo) {
      const m = this;
      const body = m.u.subarray(m.offs[a], m.offs[b]);
      let bytes;
      if (withInfo && m.xing) {
        const info = patchedInfoFrame(m, b - a + 1, body.length + (m.offs[1] - m.offs[0]));
        bytes = new Uint8Array(info.length + body.length);
        bytes.set(info, 0);
        bytes.set(body, info.length);
      } else bytes = body.slice();
      return decodeOn(offline(m.sr), bytes.buffer);
    }

    async measureShift(head) {
      const m = this, K = this.K, W = 8192;
      const ref = head.getChannelData(0);
      const lo = (K + 2) * m.spf + SEARCH, hi = ref.length - W - SEARCH - 2 * m.spf;
      const cands = [];
      for (let p = lo; p < hi; p += 4096) {
        let e = 0;
        for (let i = 0; i < W; i += 4) e += ref[p + i] * ref[p + i];
        cands.push({ p, e });
      }
      cands.sort((x, y) => y.e - x.e);
      const found = [];
      for (const { p, e } of cands.slice(0, 8)) {
        if (e < 1e-6) break;
        if (found.some((f) => Math.abs(f.p - p) < 44100)) continue;
        const s = m.f0 + Math.floor(p / m.spf) - K;
        const end = Math.min(m.n, s + 2 * K + Math.ceil(W / m.spf) + 4);
        let r;
        try { r = (await this.decodeFrames(s, end, false)).getChannelData(0); } catch { continue; }
        const exp = p - (s - m.f0) * m.spf;
        let rr = 0, best = -2, bestL = 0;
        for (let i = 0; i < W; i++) rr += ref[p + i] * ref[p + i];
        for (let L = -SEARCH; L <= SEARCH; L++) {
          const o = exp + L;
          if (o < 0 || o + W > r.length) continue;
          let xy = 0, yy = 0;
          for (let i = 0; i < W; i++) { const y = r[o + i]; xy += ref[p + i] * y; yy += y * y; }
          const c = xy / Math.sqrt(rr * yy + 1e-20);
          if (c > best) { best = c; bestL = L; }
        }
        if (best > 0.98) {
          found.push({ p, L: bestL, c: best });
          if (found.length >= 2 && found[0].L === found[1].L) return found[0].L;
        }
      }
      if (found.length) return found[0].L;
      console.warn("LongPlay: could not measure decoder delay; assuming none");
      return 0;
    }

    async decodeSeg(k) {
      const a = Math.max(0, this.seam(k) - XF), b = Math.min(this.total, this.seam(k + 1) + XF);
      if (this.kind === "wav") {
        const w = this, n = b - a, ch = w.channels, bps = w.fmt.bits / 8;
        const buf = offline(w.sr).createBuffer(ch, Math.max(1, n), w.sr);
        const out = [];
        for (let c = 0; c < ch; c++) out.push(buf.getChannelData(c));
        let o = w.data.at + a * w.frameBytes;
        const dv = w.dv, f = w.fmt;
        for (let i = 0; i < n; i++) {
          for (let c = 0; c < ch; c++, o += bps) {
            let v;
            if (f.format === 3) v = dv.getFloat32(o, true);
            else if (bps === 2) v = dv.getInt16(o, true) / 32768;
            else if (bps === 3) v = (((dv.getUint8(o + 2) << 24) | (dv.getUint8(o + 1) << 16) | (dv.getUint8(o) << 8)) >> 8) / 8388608;
            else if (bps === 4) v = dv.getInt32(o, true) / 2147483648;
            else v = (dv.getUint8(o) - 128) / 128;
            out[c][i] = v;
          }
        }
        return { buf, first: a };
      }
      if (k === 0) {
        const m = this, headEnd = Math.min(m.n, m.f0 + Math.ceil((this.segLen + XF + SEARCH) / m.spf) + this.K);
        return { buf: await this.decodeFrames(m.f0, headEnd, true), first: 0 };
      }
      const m = this, K = this.K;
      const s = Math.max(m.f0, m.f0 + Math.floor(a / m.spf) - K);
      const e = Math.min(m.n, m.f0 + Math.ceil((b + SEARCH) / m.spf) + K);
      const buf = await this.decodeFrames(s, e, false);
      return { buf, first: (s - m.f0) * m.spf - this.shift };
    }

    // unpack these pieces (nearest first), one at a time
    want(ks) {
      for (const k of ks) if (k >= 0 && k < this.nSegs && !this.segs.has(k) && !this.queue.includes(k)) this.queue.push(k);
      this.pump();
    }
    async pump() {
      if (this.busy) return;
      this.busy = true;
      try {
        while (this.queue.length) {
          const k = this.queue.shift();
          if (this.segs.has(k)) continue;
          try { this.segs.set(k, await this.decodeSeg(k)); }
          catch (e) { console.error("LongPlay: piece", k, e); this.failed = (this.failed || 0) + 1; }
          for (const v of this.voices) v.tick();
        }
      } finally { this.busy = false; }
    }
    // drop pieces no one will need soon
    prune() {
      if (!this.voices.size) return;
      const keep = new Set();
      for (const v of this.voices) for (let k = v.segNow() - 1; k <= v.segNow() + AHEAD; k++) keep.add(k);
      for (const k of [...this.segs.keys()]) if (!keep.has(k)) this.segs.delete(k);
      this.queue = this.queue.filter((k) => keep.has(k));
    }
    // behaves like an AudioBufferSourceNode that was start()ed at `when`, `offset` seconds in
    play(ctx, dest, when, offset) { return new Voice(this, ctx, dest, when, offset || 0); }
  }

  const live = new Set();
  class Voice {
    constructor(song, ctx, dest, when, offset) {
      this.song = song; this.ctx = ctx; this.dest = dest;
      this.t0 = when - offset;                     // audio-clock time of the song's first sample
      this.next = Math.max(0, Math.round(offset * song.sr)); // song sample scheduled up to
      this.from = this.next;
      this.nodes = [];
      this.stopAt = Infinity;
      this.dead = false;
      this.ended = false;
      this.onended = null;
      song.voices.add(this);
      live.add(this);
      this.tick();
    }
    segNow() {
      const s = this.song;
      return s.segOf(Math.max(this.from, (this.ctx.currentTime - this.t0) * s.sr));
    }
    tick() {
      if (this.dead) return;
      const s = this.song, sr = s.sr, ctx = this.ctx, now = ctx.currentTime;
      if (now > this.stopAt + 0.5) { this.disconnect(); return; }
      const kNow = this.segNow();
      const ks = [];
      for (let k = kNow; k <= kNow + AHEAD; k++) ks.push(k);
      s.want(ks);
      while (this.next < s.total && !this.ended) {
        const k = s.segOf(this.next);
        const seg = s.segs.get(k);
        if (!seg) break;
        const segEnd = s.seam(k + 1);
        const last = segEnd >= s.total;
        let st = this.next;
        if (this.t0 + st / sr >= this.stopAt) break;
        let late = false;
        if (this.t0 + st / sr < now + 0.03) { // fell behind: rejoin the timeline a moment from now
          late = true;
          st = Math.ceil((now + 0.05 - this.t0) * sr);
          if (st >= segEnd) { this.next = segEnd; continue; }
        }
        const fadeIn = !late && this.nodes.length > 0;
        const a = Math.max(seg.first, fadeIn ? st - XF : st);
        const b = Math.min(seg.first + seg.buf.length, last ? segEnd : segEnd + XF);
        if (b <= a) { this.next = segEnd; continue; }
        const src = ctx.createBufferSource();
        const g = ctx.createGain();
        src.buffer = seg.buf;
        src.connect(g);
        g.connect(this.dest);
        const ca = this.t0 + a / sr;
        if (fadeIn) {
          g.gain.value = 0; // silent until its fade-in, even if it starts a hair early
          g.gain.setValueAtTime(0, Math.max(0, ca - 0.01));
          g.gain.setValueAtTime(0, ca);
          g.gain.linearRampToValueAtTime(1, this.t0 + (st + XF) / sr);
        }
        if (!last) {
          g.gain.setValueAtTime(1, this.t0 + (segEnd - XF) / sr);
          g.gain.linearRampToValueAtTime(0, this.t0 + (segEnd + XF) / sr);
        }
        src.start(ca, (a - seg.first) / sr, (b - a) / sr);
        if (this.stopAt < Infinity) { try { src.stop(this.stopAt); } catch {} }
        const node = { src, g, end: this.t0 + b / sr };
        if (last) {
          this.ended = true;
          src.onended = () => { if (!this.dead && this.onended) this.onended(); };
        }
        this.nodes.push(node);
        this.next = segEnd;
      }
      // let go of pieces that have finished playing
      this.nodes = this.nodes.filter((n) => {
        if (n.end > now - 1) return true;
        try { n.src.disconnect(); n.g.disconnect(); } catch {}
        return false;
      });
      if (!this.nodes.length && this.ended && now > this.t0 + s.total / sr + 1) this.disconnect();
    }
    stop(when) {
      const t = when === undefined ? 0 : when;
      this.stopAt = Math.min(this.stopAt, Math.max(t, this.ctx.currentTime));
      for (const n of this.nodes) { try { n.src.stop(t); } catch {} }
    }
    disconnect() {
      this.dead = true;
      for (const n of this.nodes) { try { n.src.onended = null; n.src.stop(); } catch {} try { n.src.disconnect(); n.g.disconnect(); } catch {} }
      this.nodes = [];
      this.song.voices.delete(this);
      live.delete(this);
    }
  }
  setInterval(() => {
    const songs = new Set();
    for (const v of [...live]) { v.tick(); songs.add(v.song); }
    for (const s of songs) s.prune();
  }, 250);

  // What is this file? Returns its layout (and length) without unpacking it, or null.
  function probe(ab) {
    const u = new Uint8Array(ab);
    return parseWav(u) || parseMp3(u);
  }
  async function open(ab, info) {
    return new LongSong(info || probe(ab)).prepare();
  }
  window.LongPlay = { probe, open, SEG_SEC };
})();
