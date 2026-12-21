# SyncBox

Play music on everyone's phone at the same moment. Open the page, type a name, tap Join. Anyone in the room can upload songs, add YouTube links, play, pause, seek, skip, and change the master volume.

Runs entirely on Cloudflare's free tier: one Worker, one Durable Object (the shared room), and Workers KV (song files).

## Features

- **Tight sync for uploaded songs** (~1 ms between phones): each phone measures its clock against the room's, and schedules playback on its own audio clock, compensating for speaker latency. It keeps checking and re-locks if it drifts more than 20 ms.
- **Stereo split**: some phones play the left channel, some the right. Each phone shows which side of the room it belongs on.
- **Screen-off playback**: the next song is queued on the audio clock in advance, so it starts on time even when a phone is locked (iOS 17.5+).
- **Self-healing**: reconnects dead connections, restarts stalled audio, and a "Fix sound" button rebuilds the audio engine (with a chime so you can hear it works).
- **YouTube links** via YouTube's official embedded player: each phone lines up silently while paused, then starts at the same moment, learns its own start delay, and locks in (no mid-song jumping). Ads are not blocked.
- **Big uploads**: songs up to 100 MB, stored as 20 MB pieces in KV.
- **Master volume** shared by every phone, plus a per-phone delay fix for Bluetooth speakers.

## Free-tier limits to know

- KV storage is **1 GB per Cloudflare account**, shared with any other KV namespaces you have. The app caps itself at `ROOM_CAP` (in `src/index.js` and `public/app.js`).
- KV allows 1,000 writes per day per account (each 20 MB piece of an upload is one write).

## Project layout

```
public/          the page: index.html, style.css, app.js (all sync logic lives here)
src/index.js     Worker: API routes, the Room Durable Object, song storage
build.mjs        bundles public/* into src/assets.js (served by the Worker)
wrangler.toml    Cloudflare config (Durable Object + KV bindings)
```

## Run and deploy

```sh
npm install
npm run dev       # local, at http://localhost:8787
npm run deploy    # builds, then deploys with wrangler
```

To deploy to your own account, create a KV namespace (`npx wrangler kv namespace create SONGS`) and put its id in `wrangler.toml`.

For testing sync locally, `?debugskew=<ms>` pretends a phone's clock is off by that much.
