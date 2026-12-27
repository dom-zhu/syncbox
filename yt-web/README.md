# YT Grab

Search YouTube or paste a YouTube link, get a downloadable file. A separate
Cloudflare Worker (name `ytgrab`) that uses TorBox Web Downloads to fetch the
video on TorBox's servers. The Worker only makes small API calls and streams the
finished file from TorBox's CDN through a same-origin attachment endpoint, so it
stays inside the Workers free tier.

## Deploy

From the repo root (wrangler is installed there):

```sh
node yt-web/build.mjs   # bundle the client-side converter into yt-web/public/assets/convert.js
npx wrangler deploy -c yt-web/wrangler.toml
cat ~/.config/torbox/token | npx wrangler secret put TORBOX_TOKEN -c yt-web/wrangler.toml
cat ~/.config/cloudflare/ytgrab-pin.txt | npx wrangler secret put PIN -c yt-web/wrangler.toml
```

The worker serves static assets from `yt-web/public` (`/convert` page and
`/assets/convert.js`, ~522 KiB gzipped); `wrangler` uploads them automatically.
Rebuild the client bundle whenever `yt-web/client/convert.js` changes.

## Auth (PIN)

The main URL (`https://ytgrab.<subdomain>.workers.dev/`) shows a PIN lock screen.
The PIN is checked server-side against the `PIN` secret; a correct PIN sets a
1-year `HttpOnly; Secure; SameSite=Lax` cookie so the page, API, and the
home-screen app stay signed in. Wrong PINs are rate-limited per IP by the `Guard`
Durable Object (10/IP and 100 total per 15 minutes). Log out with
`POST /api/logout`.

## iPhone / PWA

`/` is installable (manifest, 180/192/512 icons, Apple meta tags; opens in
standalone mode with a dark theme). Downloads never load the whole file into
memory:

- **Desktop, Android, iOS Safari tabs:** the Download button is a plain link to
  `GET /api/file/<id>` which streams the TorBox CDN response with
  `Content-Disposition: attachment` and forwards `Range`/`206`, so the browser's
  own download manager streams it to disk (and can resume).
- **Installed iOS home-screen app:** Safari's download manager isn't available
  inside the standalone web app and `navigator.share({files})` would have to
  buffer the whole file in RAM (fails on large videos). Instead Download opens
  the signed download URL in Safari via the `x-safari-https://` scheme; Safari's
  native downloader streams it to **Files → Downloads** (big files like 270 MB
  work fine). The user can switch back to the app while it downloads. Signed
  URLs are HMAC-signed with `PIN` and valid 7 days, so Safari and external
  downloader apps don't need the PWA cookie. **Copy link** copies that signed
  URL (paste into Safari or a downloader app), and **Share** hands the URL to
  the iOS share sheet (Documents, VLC, etc.) without touching memory.

## Features

- **Search YouTube** in the app: scrapes the public results page for 12 matches
  (title, channel, duration, views, relative age) and fills in the exact upload
  date and current view count lazily via YouTube's `youtubei/v1/next` endpoint
  (cached in the `Vault` DO; datacenter IPs get bot-gated on `/watch`/player, but
  `/next` works).
- **Recent downloads**: the last 3 finished downloads (title, Thumbnail,
  filename, size, upload date, views, TorBox webdl id/file id) are persisted in
  the `Vault` Durable Object across reloads/deploys. `GET /api/recent` asks
  TorBox for a fresh link for each; old entries still have a **Fetch again**
  button if the TorBox item expired. Removing a download removes it from recent.
- **Same-origin file proxy** `GET /api/file/<id>`: looks up the file on TorBox,
  requests a fresh link, streams the CDN response back with
  `Content-Disposition: attachment` (and forwards `Range` / returns 206, so
  Safari's download manager can resume). Flat memory, no whole-file buffering.
  Auth is either the session cookie or an HMAC-signed `?e=<exp>&s=<sig>` link.

## Format conversion (client-side)

Pick **Original (.webm)**, **MP4 (video)**, **M4A (audio)** or **MP3 (audio)**
next to Download on the result card or a Recent item. Conversion runs entirely
in the browser using [Mediabunny](https://mediabunny.dev/) + WebCodecs; the
Worker stays a dumb pipe:

- **Input** is streamed from the signed `/api/file/<id>` URL with HTTP Range
  requests (`UrlSource`, 16 MiB cache). The Worker caches the TorBox CDN link
  for 60 min per `webdl id` so range requests don't re-hit the TorBox API.
- **Output** streams through Mediabunny's `StreamTarget` into a file chosen with
  `showSaveFilePicker` (Chrome/Edge desktop) or into an OPFS file via
  `createWritable()` (Safari 26+, Chrome/Android), then a blob URL backed by the
  OPFS file is downloaded (`<a download>` → disk-to-disk in Safari). Neither
  side holds the whole file in memory. Small audio can fall back to an in-memory
  buffer on old browsers; MP4 requires a streaming target.
- **Codecs**: MP4 = H.264 (AVC) + AAC; M4A = AAC; MP3 = LAME WASM encoder
  (`@mediabunny/mp3-encoder`). AAC uses the browser's native WebCodecs encoder
  when available, otherwise the bundled FFmpeg AAC WASM
  (`@mediabunny/aac-encoder`). The bundle is ~2 MB minified (~520 KiB gzip) and
  lazy-loaded only when a conversion is started.
- **iPhone home-screen app**: conversion is a browser job, so choosing a format
  opens Safari (via `x-safari-https://`) at `/convert?u=<signed path>&fmt=…&name=…`.
  That page starts the conversion, writes to OPFS, then shows a **Save** button;
  tapping it downloads the file to Files → Downloads. The blob URL is served as
  `application/octet-stream` (and the page no longer auto-clicks Save) so Safari
  downloads the audio instead of opening it in an inline audio player. Works
  without the PWA cookie because the input URL is signed.
- **Multiple at once**: search results stay visible so several jobs can be queued; each gets its own card with progress, format select, Download/Convert, Copy/Share and Remove. Conversions run up to 3 at a time, each card has its own progress/Save panel. Transient TorBox, network, or conversion failures retry automatically up to 3 times; cancelling a job stops its conversion and deletes the TorBox download.
- **Logging**: Workers Logs is enabled in `wrangler.toml` (Workers Free: 0.5 GB/day, 7-day retention). Failures log as `ytgrab-create-failed`, `ytgrab-job-failed`, `ytgrab-job-poll-failed`, `ytgrab-file-*`; view with `npx wrangler tail ytgrab -c yt-web/wrangler.toml` or Cloudflare dashboard → Logs.
- **Limits**: Safari 26+/Chrome/Edge. MP4 requires the browser to decode the
  source video codec (TorBox usually returns AV1 or VP9) and encode H.264:
  AV1 works on newer iPhones (A17 Pro+) and desktop Chrome; older iPhones may
  only be able to do the audio-only M4A/MP3 formats. Large MP4s take time
  (roughly real-time or faster on hardware encoders); keep the tab open.

## Routes

- `GET /` — page (PIN lock screen until signed in)
- `GET /api/session`, `POST /api/login {pin}`, `POST /api/logout`
- `GET /api/search?q=` — YouTube search results
- `GET /api/meta?id=` — exact upload date + view count for one video
- `GET /api/recent` — last 3 finished downloads with fresh TorBox links
- `GET /convert?u=&fmt=&name=` — static conversion page (Safari handoff from iOS PWA)
- `GET /assets/convert.js` — bundled client converter
- `GET /api/file/<id>?e=&s=` — streaming attachment proxy (supports `Range`/`HEAD`,
  cookie or signed-link auth)
- `POST /api/jobs {url, meta?}` — start a TorBox web download
- `GET /api/jobs/<id>` — poll status; when ready returns link + signed `path` +
  metadata and records the item in recent
- `DELETE /api/jobs/<id>` — remove from TorBox and from recent

`GET /api/jobs/<id>` always polls TorBox `webdl/myitem?bypass_cache=true` (never
`mylist`, which is cached for up to 10 minutes). TorBox limits: 100 YouTube
links/day, 60 creates/hour. Uncached videos take 30 s – a few minutes on TorBox;
TorBox returns the full WebM (video + audio).
