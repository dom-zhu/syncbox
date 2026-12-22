# SyncBox

Play music on everyone's phone at the same moment. Start a room, share its 4-digit code (or the QR code), and everyone who joins hears the same thing. Anyone in the room can upload songs, add YouTube links, play, pause, seek, skip, and change the master volume.

Runs entirely on Cloudflare's free tier: one Worker, a Durable Object per room, one more that keeps track of codes and storage, and Workers KV (song files).

## Features

- **Rooms** with a 4-digit code and a link like `/1234`. Each room has its own songs, people and playback. Codes keep rooms separate; they are short enough to guess, so don't treat them as passwords.
- **Send songs between rooms**: rooms share the stored file, so it's instant and uses no extra storage. The file is deleted when the last room using it removes it.
- **Song list**: drag to rearrange the play order, sort, filter, search, select several, and collapse. Sorting and filtering only affect your own screen unless you make it the play order.
- **Tight sync for uploaded songs** (~1 ms between phones): each phone measures its clock against the room's, and schedules playback on its own audio clock, compensating for speaker latency. It keeps checking and re-locks if it drifts more than 20 ms.
- **Stereo split**: some phones play the left channel, some the right. Each phone shows which side of the room it belongs on.
- **Screen-off playback**: the next song is queued on the audio clock in advance, so it starts on time even when a phone is locked (iOS 17.5+).
- **Self-healing**: reconnects dead connections, restarts stalled audio, and a "Fix sound" button rebuilds the audio engine (with a chime so you can hear it works).
- **YouTube links** via YouTube's official embedded player: each phone lines up silently while paused, then starts at the same moment, learns its own start delay, and locks in (no mid-song jumping). Ads are not blocked.
- **Big uploads**: songs up to 100 MB, stored as 20 MB pieces in KV.
- **Master volume** shared by every phone, plus a per-phone delay fix for Bluetooth speakers.

## Free-tier limits to know

- KV storage is **1 GB per Cloudflare account**, shared with any other KV namespaces you have. The app caps all rooms together at `STORAGE_CAP` (in `src/index.js` and `public/app.js`).
- KV allows 1,000 writes per day per account (each 20 MB piece of an upload is one write).

## Project layout

```
public/          the page: index.html, style.css, app.js (sync logic and UI),
                 longplay.js (long songs), qrcode.js (QR library, MIT)
src/index.js     Worker: API routes, the Room and Directory Durable Objects, song storage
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

If you deployed SyncBox before it had room codes, set a `LEGACY_CODE` variable (four digits) on the Worker: it becomes the code of the original room, with its songs.

For testing sync locally, `?debugskew=<ms>` pretends a phone's clock is off by that much.
