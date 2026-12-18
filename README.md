# IDM Clone — a download manager in the browser

A working rebuild of Internet Download Manager's core feature set, written from
scratch as a local web app: **segmented multi-connection downloads**, **pause and
resume**, a **download queue**, **live per-connection progress** and speed, an
**HLS (`.m3u8`) video grabber**, **YouTube and 1000+ other sites via yt-dlp**,
and a **browser extension for Chrome, Brave, Edge and Firefox** that detects
videos on any page, puts an IDM-style **"Download this video" pill** on the
player with a quality picker, and sends the chosen stream straight to the
manager.

No npm dependencies. Node 24's built-in `node:sqlite`, global `fetch`, `ffmpeg`
and `yt-dlp` do all the work.

> This is an independent reconstruction of IDM's *behaviour*, not its code.
> IDM is closed-source Windows software; nothing here is copied from it.

---

## Run it

```bash
cd /home/ubuntu/projects/idm-clone
./scripts/setup.sh                 # one-time: creates .venv and installs yt-dlp
./scripts/server.sh start          # or: node src/server.js
```

Open **http://localhost:8770**.

```bash
./scripts/server.sh status         # is it up?
./scripts/server.sh stop
./scripts/server.sh restart
PORT=9000 ./scripts/server.sh start
```

`ffmpeg` must be on `PATH` (or set `FFMPEG_PATH`) for video, and the YouTube
support uses the `yt-dlp` installed by `setup.sh` (override with `YTDLP_PATH`).

### Tests

```bash
cd /home/ubuntu/projects/idm-clone
node --test "test/*.test.js"
```

33 tests: the download engine against a **real local HTTP origin** (no mocks) —
byte-identical reassembly, true parallelism, pause stopping the transfer dead,
resume continuing from the exact byte — plus the yt-dlp helpers (URL routing,
progress parsing, error messages, filename sanitising).

There are also browser end-to-end scripts (they drive a real Chromium / Firefox
over the DevTools / WebDriver BiDi protocols):

```bash
node scripts/e2e-extension.mjs <extension-id>   # detection on a live page
node scripts/e2e-popup.mjs <extension-id>       # real popup, click Download
node scripts/e2e-hls.mjs <extension-id>         # popup → HLS → ffmpeg → MP4
node scripts/e2e-popup-youtube.mjs <extension-id> # YouTube card on a real YouTube tab
node scripts/e2e-pill.mjs <extension-id> [page] [row] # in-page pill → quality panel → download
node scripts/e2e-firefox.mjs                    # Firefox MV2: install, detect, send, render
```

Chrome/Brave/Edge needs a Chromium started with the extension loaded and remote
debugging on 9223, the local test origin on 8792 (`node scripts/origin-fixture.js`)
and the manager on 8770. Firefox runs headless with `--remote-debugging-port 9333`
and a fresh profile. Firefox's automation refuses to open `moz-extension://` as
a tab, so the Firefox script proves install, detection, the addToIdm message and
the popup render; the real popup UI and Download click are proven in Chrome
against the same popup.js/background.js.

---

## What it does

| Feature | Detail |
| --- | --- |
| Segmented download | Splits a file into N byte ranges and fetches them in parallel (1–16 connections) |
| Resume | Progress is tracked per segment and persisted, so a paused or interrupted download continues from the exact byte |
| Queue | Limits how many downloads run at once (`MAX_CONCURRENT`, default 2); the rest wait their turn |
| Live progress | One block per connection, plus total %, speed and ETA, streamed to the page over SSE |
| Single-stream fallback | Servers that ignore `Range` still download normally, just on one connection |
| Retry with backoff | A dropped socket retries that segment (300ms → 900ms → 2.7s) instead of failing the job |
| Video grabber | `.m3u8` playlists (including master playlists with variants) are muxed to MP4 via ffmpeg |
| **YouTube & 1000+ sites** | Pasted links to YouTube, Vimeo, X/Twitter, TikTok, Instagram, Facebook, Reddit, SoundCloud … are routed to `yt-dlp` automatically |
| **Browser extension** | Detects media on any page (MP4, HLS `.m3u8`, DASH `.mpd`, audio, YouTube) and sends it to this manager with one click — Chrome / Brave / Edge (MV3) and Firefox (MV2) |
| **"Download this video" pill** | IDM-style floating button over the player on every site: click → quality list (real yt-dlp formats on YouTube/Vimeo/X/TikTok/Streamable/…, HLS variants expanded for any other site, direct files probed) → pick one → download |
| Cookies for YouTube | If YouTube asks for a "not a bot" confirmation, point yt-dlp at your browser's cookie store (Chrome, Brave, Edge, Firefox, …) or upload a `cookies.txt` |
| Crash recovery | On restart, anything mid-flight is parked as paused so you can resume it |
| Filename safety | RFC 5987 names decoded; path traversal and Windows-illegal characters stripped |

### Using it

1. Paste a link. `Check link first` reports the size, the filename and whether the
   server supports resuming.
2. Pick a connection count and press **Start download**.
3. Pause / resume / cancel / retry from each row. Finished rows get a save button.
4. For a stream, tick **Video / stream mode** — a `.m3u8` link becomes an MP4.
5. For YouTube, just paste the URL. If the **YouTube & video pages** card shows
   yt-dlp, it is installed.

### YouTube sign-in / bot check

YouTube sometimes answers unknown networks with *“Sign in to confirm you're not a
bot”*. That is not an error in this app — it is YouTube refusing the network's
IP. Give yt-dlp your own browser cookies and it works:

- On the dashboard, in the **YouTube & video pages** card, pick the browser you
  are signed in to YouTube with (**Chrome, Brave, Edge, Firefox, Chromium, Opera,
  Vivaldi**) and save. yt-dlp reads that browser's cookie store.
- Or upload a `cookies.txt` (Netscape format) via `POST /api/settings/cookies`.

No cookies are sent anywhere except YouTube by yt-dlp.

---

## The browser extension

### Chrome / Brave / Edge (Manifest V3)

1. Open `chrome://extensions` (Brave: `brave://extensions`, Edge: `edge://extensions`).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and choose the `extension/` folder of this project.
4. Optional: pin the extension (puzzle-piece menu → pin) to see the icon.

No further permissions are asked beyond what the manifest declares at install:
- `webRequest` — read media response headers to spot videos
- `tabs` — know which page the popup belongs to
- `storage` — remember settings
- `<all_urls>` — the extension must see requests on every site to detect media
- `activeTab` — the page you are on when you click the icon

### Firefox (Manifest V2)

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and pick `extension-firefox/manifest.json`.
3. For a permanent install, package `extension-firefox/` as a zip and sign it at
   [addons.mozilla.org](https://addons.mozilla.org/developers/) (unsigned
   sideloading is blocked by release Firefox), or use Firefox Developer/Nightly.

### The in-page "Download this video" pill

On every site the content script (`extension/content.js`, same file in both
builds) puts a small dark pill on the video player — top-left for normal
pages, top-right on YouTube, and docked top-right of the window on yt-dlp
pages whose player mounts late (or when no `<video>` element is present yet).

- Click it → **quality panel**: on YouTube / Vimeo / X / TikTok / Instagram /
  Facebook / Reddit / Dailymotion / Twitch / SoundCloud / Streamable / … the
  server runs yt-dlp and lists the real formats (1080p, 720p, audio-only,
  sizes). On any other page the extension's detected media is resolved: HLS
  master playlists are expanded into their actual resolution variants (with
  bandwidth), direct files are probed for size, dead URLs and tiny preview
  files are left out, and `<video>/<source>` URLs that never hit the network
  yet are included too.
- Pick a row → the job goes to the manager (`/api/add` for yt-dlp and files,
  `/api/video/grab` for HLS/DASH) and the panel confirms with the filename.
- The pill's blue badge shows how many qualities were found; on a page with
  just one file there is no badge.
- No video page at all (search results, home pages) → no pill.

### What the popup shows

- **Manager running / offline** — whether the local server at `localhost:8770`
  answers, with the count of live downloads.
- **Detected media** — every media file the current tab loaded, tagged
  `VIDEO FILE`, `HLS STREAM`, `AUDIO` or `DASH`, with one **Download** button.
- **YouTube / video page** card when the current tab is YouTube — **Download
  with video audio** or **Audio only**.
- **Rescan this tab** — ask the background for what it has recorded again.

Detection works as the page loads: the extension watches responses for
video/audio `Content-Type`s and media/playlist URLs (`.mp4`, `.webm`, `.mkv`,
`.m3u8`, `.mpd`, `.mp3` …). It records the item even when the response is opaque.
Clicking Download sends `POST /api/add` (or `/api/video/grab` for HLS/DASH) to the
local server — no data goes anywhere else.

Tested end-to-end in a real Chromium (Chrome for Testing 158, MV3) and in a real
Firefox 162 (MV2) over WebDriver BiDi: the background detects the loaded video,
the popup renders and reports the server as running, and clicking Download adds
the download to the manager.

---

## API

All JSON, all under `/api`.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/downloads` | Every download with its segments |
| `GET` | `/api/stats` | Counts, total bytes, aggregate speed |
| `POST` | `/api/add` | `{url, parts, filename?, referer?, audioOnly?, formatId?}` — queue a file or a yt-dlp site |
| `POST` | `/api/probe` | `{url}` — size, filename, range support, is it HLS |
| `POST` | `/api/downloads/:id/pause` | Pause |
| `POST` | `/api/downloads/:id/resume` | Resume from where it stopped |
| `POST` | `/api/downloads/:id/retry` | Discard partial bytes and start over |
| `POST` | `/api/downloads/:id/cancel` | Cancel |
| `POST` | `/api/downloads/:id/remove` | Drop it from the list |
| `POST` | `/api/video/inspect` | `{url}` — playlist type / variants / segment count |
| `POST` | `/api/video/grab` | `{url, filename?}` — mux a stream to MP4 |
| `POST` | `/api/youtube/inspect` | `{url}` — yt-dlp metadata and available formats |
| `POST` | `/api/page/inspect` | `{url, ytdlp?, candidates?}` — quality list for the in-page pill: yt-dlp rows or resolved HLS variants / probed files |
| `POST` | `/api/youtube/add` | `{url, formatId?, audioOnly?, filename?}` — queue a yt-dlp download |
| `GET` | `/api/youtube/status` | `{available, version, cookies}` |
| `GET`/`POST` | `/api/settings` | `{cookiesBrowser, cookiesFile}` |
| `POST` | `/api/settings/cookies` | `{content}` — upload a Netscape cookies.txt |
| `GET` | `/api/file/:id` | Download the finished file |
| `GET` | `/api/events` | SSE stream of progress updates |

Example:

```bash
curl -X POST http://localhost:8770/api/add \
  -H 'content-type: application/json' \
  -d '{"url":"https://example.com/big.iso","parts":8}'

curl -X POST http://localhost:8770/api/add \
  -H 'content-type: application/json' \
  -d '{"url":"https://www.youtube.com/watch?v=dQw4w9WgXcQ"}'
```

---

## Layout

```
idm-clone/
├── src/
│   ├── server.js      HTTP + JSON API + SSE, job registry, file serving
│   ├── downloader.js  segmented range downloader, probe, merge, pause/cancel
│   ├── queue.js       concurrency-limited queue
│   ├── video.js       HLS playlist parsing + ffmpeg muxing
│   ├── youtube.js     yt-dlp wrapper: inspect, download, progress, errors
│   └── db.js          SQLite schema and row mapping
├── web/               index.html, style.css, app.js (no build step)
├── extension/         Chrome / Brave / Edge MV3 build (manifest.json, popup, bg)
├── extension-firefox/ Firefox MV2 build (same popup/background, MV2 manifest)
├── test/              node:test suites (engine + yt-dlp helpers)
├── scripts/
│   ├── server.sh      start/stop/restart/status
│   ├── setup.sh       one-time: .venv + yt-dlp
│   ├── origin-fixture.js  local test origin (range-capable 30MB file + HLS)
│   ├── make-icons.mjs generate the extension PNG icons
│   └── e2e-*.mjs      real-browser end-to-end scripts (Chrome CDP, Firefox BiDi)
├── dist/              packaged extension zips (.zip, .xpi)
└── data/              created at runtime
    ├── idm.db         download records
    ├── settings.json  cookies preference
    ├── files/         finished files
    └── parts/         in-progress segment files
```

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8770` | HTTP port |
| `MAX_CONCURRENT` | `2` | Downloads running at once |
| `DATA_DIR` | `<repo>/data` | Where the DB and files live |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg binary for the video grabber |
| `YTDLP_PATH` | `.venv/bin/yt-dlp` | yt-dlp binary for YouTube / other sites |

## Limits, stated plainly

- **YouTube is handled via yt-dlp.** YouTube often blocks datacenter IPs with a
  *“Sign in to confirm you're not a bot”* challenge. This app surfaces that error
  clearly and offers browser-cookies in Settings; it does not ship or use a
  proxy/VPN, and it cannot bypass a block without your cookies.
- Only `http`/`https`. No FTP, no protocol handlers.
- HLS/DASH with DRM (Widevine/FairPlay) will not decrypt; ffmpeg will fail and
  the row shows the error.
- The extension detects media that a page actually loads; videos that are only
  fetched after you press Play appear after you press Play (the pill appears
  once the stream hits the network; the popup needs reopening).
- yt-dlp formats on YouTube need cookies from a normal connection (this box's
  IP is bot-blocked); other yt-dlp sites (Streamable, Dailymotion, …) work
  without them. A few sites (e.g. Dailymotion) need `curl_cffi` in the venv
  for TLS impersonation — `setup.sh` installs it.
- The built-in token store is not used: nothing leaves your machine except the
  download requests themselves.
