// Client-side converter for YT Grab. Bundled by yt-web/build.mjs into
// yt-web/public/assets/convert.js (exposes window.YTConvert).
//
// Uses Mediabunny + WebCodecs to convert TorBox's WebM (AV1/VP9 + Opus) into
// MP4 (H.264 + AAC), M4A (AAC audio) or MP3 (LAME WAVM) directly in the browser.
// The source is streamed over HTTP Range requests (bounded cache); the output
// is streamed to a file via StreamTarget (File System Access writable or OPFS),
// so neither side needs to hold the whole file in memory.

import {
  Input,
  WEBM,
  UrlSource,
  Output,
  Mp4OutputFormat,
  Mp3OutputFormat,
  BufferTarget,
  StreamTarget,
  Conversion,
  Quality,
  canEncodeAudio,
  canEncodeVideo,
} from "mediabunny";
import { registerMp3Encoder } from "@mediabunny/mp3-encoder";
import { registerAacEncoder } from "@mediabunny/aac-encoder";

const FORMATS = {
  mp4: { ext: "mp4", mime: "video/mp4", label: "MP4", video: true },
  m4a: { ext: "m4a", mime: "audio/mp4", label: "M4A", video: false },
  mp3: { ext: "mp3", mime: "audio/mpeg", label: "MP3", video: false },
};

const active = new Set(); // concurrent Conversion runs (each has its own id + cancel())
const activeTemps = new Set(); // OPFS temp file names still owned by a live/unsaved result
const encoderPromises = {};
let mp3Registered = false;
let aacRegistered = false;
let opfsProbe = null;

function opfsAvailable() {
  if (!opfsProbe) {
    opfsProbe = (async () => {
      try {
        if (!navigator.storage || typeof navigator.storage.getDirectory !== "function") return false;
        const root = await navigator.storage.getDirectory();
        const name = ".ytgrab-probe-" + Date.now();
        const handle = await root.getFileHandle(name, { create: true });
        if (typeof handle.createWritable !== "function") {
          try { await root.removeEntry(name); } catch (e) {}
          return false;
        }
        const w = await handle.createWritable();
        try { if (w.abort) await w.abort(); else await w.close(); } catch (e) {}
        try { await root.removeEntry(name); } catch (e) {}
        return true;
      } catch (e) {
        return false;
      }
    })();
  }
  return opfsProbe;
}

async function ensureEncoders(format) {
  if (!encoderPromises[format]) {
    encoderPromises[format] = (async () => {
      if (format === "mp3") {
        if (!(await canEncodeAudio("mp3")) && !mp3Registered) {
          registerMp3Encoder();
          mp3Registered = true;
        }
      }
      if (format === "m4a" || format === "mp4") {
        if (!(await canEncodeAudio("aac")) && !aacRegistered) {
          registerAacEncoder();
          aacRegistered = true;
        }
      }
      if (format === "mp4") {
        if (!(await canEncodeVideo("avc"))) {
          throw new Error("This browser can't encode H.264 video. Try Safari (iOS 26+) or Chrome/Edge on a computer.");
        }
      }
    })().catch((e) => { delete encoderPromises[format]; throw e; });
  }
  return encoderPromises[format];
}

// Returns { filename, size, blobUrl?, cleanup? }. If `writable` is given (from
// showSaveFilePicker), bytes are written straight there and no blobUrl is
// returned. Otherwise the output streams into an OPFS file (or memory for
// small audio on browsers without OPFS createWritable), and blobUrl points at
// it for saving.
async function run(opts) {
  var format = opts.format;
  var f = FORMATS[format];
  if (!f) throw new Error("Unknown format");
  await ensureEncoders(format);

  var input = new Input({
    formats: [WEBM],
    source: new UrlSource(opts.url, { maxCacheSize: 16 * 1024 * 1024, parallelism: 2 }),
  });
  var output = null;
  var filesRoot = null;
  var opfsHandle = null;
  var streamWritable = opts.writable || null;
  var callerWritable = opts.writable || null;
  var target = null;
  var blobUrl = null;
  var latestBytes = 0;
  var ctx = null;

  try {
    if (!(await input.canRead())) throw new Error("Could not read the source video (its download link may have expired).");
    var audioTrack = await input.getPrimaryAudioTrack();
    if (!audioTrack) throw new Error("This file has no audio track.");
    if (!(await audioTrack.canDecode())) throw new Error("This browser can't decode the audio track (Opus).");
    if (f.video) {
      var videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) throw new Error("This file has no video track.");
      if (!(await videoTrack.canDecode())) throw new Error("This browser can't decode the video track.");
    }

    if (!streamWritable) {
      if (await opfsAvailable()) {
        filesRoot = await navigator.storage.getDirectory();
        if (typeof filesRoot.keys === "function") {
          try {
            var old = [];
            var nowMs = Date.now();
            for await (var name of filesRoot.keys()) {
              var nm = String(name);
              if (nm.indexOf("ytgrab-tmp-") === 0 && !activeTemps.has(nm)) {
                // Only sweep clearly abandoned temp files; recent finished
                // results may still be backing an unsaved Save link.
                var ts = Number(nm.split("-")[2] || 0);
                if (!ts || nowMs - ts > 6 * 60 * 60 * 1000) old.push(nm);
              }
            }
            for (var i = 0; i < old.length; i++) {
              try { await filesRoot.removeEntry(old[i]); } catch (e) {}
            }
          } catch (e) {}
        }
        var tmpName = "ytgrab-tmp-" + Date.now() + "-" + Math.floor(Math.random() * 1e6) + "." + f.ext;
        opfsHandle = await filesRoot.getFileHandle(tmpName, { create: true });
        activeTemps.add(tmpName);
        streamWritable = await opfsHandle.createWritable();
      } else if (f.video) {
        throw new Error("This browser can't stream the converted MP4 to disk. Use Chrome/Edge/Safari to convert video.");
      }
    }

    if (streamWritable) {
      target = new StreamTarget(streamWritable, { chunked: true, chunkSize: 4 * 1024 * 1024 });
    } else {
      target = new BufferTarget();
    }
    try {
      target.on("write", function (ev) { if (ev.end > latestBytes) latestBytes = ev.end; });
    } catch (e) {}

    if (format === "mp3") {
      output = new Output({ format: new Mp3OutputFormat(), target: target });
    } else if (format === "m4a") {
      output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: target });
    } else {
      output = new Output({ format: new Mp4OutputFormat(), target: target });
    }

    var convOpts = { input: input, output: output };
    if (format === "mp3") {
      convOpts.video = { discard: true };
      convOpts.audio = { codec: "mp3", quality: new Quality({ bitrate: 192e3 }) };
    } else if (format === "m4a") {
      convOpts.video = { discard: true };
      convOpts.audio = { codec: "aac", quality: new Quality({ bitrate: 192e3 }) };
    } else {
      convOpts.video = { codec: "avc", quality: new Quality("medium") };
      convOpts.audio = { codec: "aac", quality: new Quality({ bitrate: 160e3 }) };
    }
    var conversion = await Conversion.init(convOpts);
    if (!conversion.isValid) {
      var reasons = conversion.discardedTracks.map(function (d) { return d.reason; }).join(", ");
      throw new Error("This browser can't convert the file" + (reasons ? " (" + reasons + ")" : "") + ".");
    }
    conversion.onProgress = function (p) {
      if (typeof opts.onProgress === "function") {
        try { opts.onProgress(p, latestBytes); } catch (e) {}
      }
    };
    ctx = opts.id !== undefined ? {
      id: opts.id,
      cancel: function () {
        try { return conversion.cancel(); } catch (e) { return Promise.resolve(); }
      },
    } : {
      id: null,
      cancel: function () {
        try { return conversion.cancel(); } catch (e) { return Promise.resolve(); }
      },
    };
    active.add(ctx);
    await conversion.execute();

    var filename = opts.filename || ("output." + f.ext);
    var size = latestBytes;
    var result = { filename: filename, format: format, size: size };
    if (opfsHandle) {
      var outFile = await opfsHandle.getFile();
      size = outFile.size;
      // Two views of the same OPFS-backed bytes: `file` has the real audio MIME
      // type (for uploading), while the blob URL is served as octet-stream so
      // Safari/Files downloads it instead of opening an inline player.
      result.file = new File([outFile], filename, { type: f.mime });
      blobUrl = URL.createObjectURL(new File([outFile], filename, { type: "application/octet-stream" }));
      result.size = size;
      result.blobUrl = blobUrl;
      result.cleanup = function () {
        try { URL.revokeObjectURL(blobUrl); } catch (e) {}
        try { filesRoot.removeEntry(opfsHandle.name); } catch (e) {}
        activeTemps.delete(opfsHandle.name);
      };
    } else if (output.target === target && !streamWritable && target.buffer) {
      var buf = target.buffer;
      size = buf.byteLength;
      result.file = new File([buf], filename, { type: f.mime });
      blobUrl = URL.createObjectURL(new Blob([buf], { type: "application/octet-stream" }));
      result.size = size;
      result.blobUrl = blobUrl;
      result.cleanup = function () { try { URL.revokeObjectURL(blobUrl); } catch (e) {} };
    }
    result.filename = filename;
    return result;
  } catch (e) {
    try { if (opfsHandle && filesRoot) await filesRoot.removeEntry(opfsHandle.name); } catch (e2) {}
    if (opfsHandle) activeTemps.delete(opfsHandle.name);
    try {
      if (output && output.state !== "finalized" && output.state !== "canceled") await output.cancel();
    } catch (e2) {}
    try { if (callerWritable && callerWritable.abort) await callerWritable.abort(); } catch (e2) {}
    throw e;
  } finally {
    if (ctx) active.delete(ctx);
    try { input.dispose(); } catch (e) {}
  }
}

async function cancel(id) {
  for (var ctx of Array.from(active)) {
    if (id === undefined || ctx.id === id) {
      try { await ctx.cancel(); } catch (e) {}
    }
  }
}

async function capabilities() {
  return {
    aac: await canEncodeAudio("aac"),
    mp3: await canEncodeAudio("mp3"),
    avc: await canEncodeVideo("avc"),
    opfs: await opfsAvailable(),
    fsa: typeof window.showSaveFilePicker === "function",
  };
}

window.YTConvert = { run: run, cancel: cancel, capabilities: capabilities, FORMATS: FORMATS };
