// Quality list for the "Download this video" panel: yt-dlp format rows for
// supported sites, resolved HLS variants / probed files for any other page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  ytdlpQuality,
  genericQuality,
  heightFromResolution,
} from '../src/pageinspect.js';

// A YouTube-shaped result from inspect(): DASH video-only formats, one
// progressive format with audio, one duplicate over m3u8, plus audio-only.
const YT_INFO = {
  title: 'Big Buck Bunny',
  uploader: 'Blender',
  duration: 596,
  thumbnail: 'https://i.ytimg.com/vi/x/hq.jpg',
  hasAudioOnly: true,
  formats: [
    { id: '137', ext: 'mp4', resolution: '1920x1080', height: 1080, fps: 30, filesize: 500_000_000, vcodec: 'avc1', acodec: 'none', note: '1080p', protocol: 'https' },
    { id: '137-hls', ext: 'mp4', resolution: '1920x1080', height: 1080, fps: 30, filesize: 480_000_000, vcodec: 'avc1', acodec: 'none', note: '1080p', protocol: 'm3u8_native' },
    { id: '136', ext: 'mp4', resolution: '1280x720', height: 720, fps: 30, filesize: 200_000_000, vcodec: 'avc1', acodec: 'none', note: '720p', protocol: 'https' },
    { id: '18', ext: 'mp4', resolution: '640x360', height: 360, fps: 30, filesize: 40_000_000, vcodec: 'avc1', acodec: 'mp4a.40.2', note: '360p', protocol: 'https' },
    { id: '134', ext: 'mp4', resolution: '640x360', height: 360, fps: 30, filesize: 35_000_000, vcodec: 'avc1', acodec: 'none', note: '360p', protocol: 'https' },
  ],
};

test('ytdlpQuality: one row per resolution, best candidate wins', () => {
  const out = ytdlpQuality(YT_INFO);
  assert.equal(out.kind, 'ytdlp');
  assert.equal(out.title, 'Big Buck Bunny');
  assert.equal(out.items.length, 4, JSON.stringify(out.items));

  const byLabel = Object.fromEntries(out.items.map((r) => [r.label, r]));
  // 1080p picks the https format, not the m3u8 duplicate
  assert.equal(byLabel['1080p'].formatId, '137');
  // video-only format gets the +ba fallback selector (audio is a separate track)
  assert.equal(byLabel['1080p'].selector, '137+ba/b');
  assert.equal(byLabel['1080p'].height, 1080);

  // 360p prefers the progressive format that already has audio — one download
  assert.equal(byLabel['360p'].formatId, '18');
  assert.equal(byLabel['360p'].selector, '18');
  assert.equal(byLabel['360p'].hasAudio, true);

  // audio-only row last
  const audio = out.items.at(-1);
  assert.equal(audio.audioOnly, true);
  assert.equal(audio.selector, 'ba[ext=m4a]/ba/b');
  assert.match(audio.label, /audio/i);

  // rows sorted by height descending, audio last
  assert.deepEqual(out.items.map((r) => r.height || 0), [1080, 720, 360, 0]);
});

test('ytdlpQuality: unknown codec info (e.g. Streamable mp4) still yields a row', () => {
  const info = {
    title: 'me irl',
    uploader: '',
    duration: 12,
    thumbnail: '',
    hasAudioOnly: false,
    formats: [
      { id: 'mp4', ext: 'mp4', resolution: '852x480', height: 480, fps: null, filesize: 0, vcodec: null, acodec: 'none', note: '', protocol: 'https' },
    ],
  };
  const out = ytdlpQuality(info);
  assert.equal(out.items.length, 1);
  const row = out.items[0];
  assert.equal(row.label, '480p');
  assert.equal(row.formatId, 'mp4');
  // no separate audio track exists, so the selector falls back to the full file
  assert.equal(row.selector, 'mp4+ba/b');
});

test('ytdlpQuality: audio-only row is only offered when an audio track exists', () => {
  const out = ytdlpQuality({ title: 'x', formats: YT_INFO.formats.filter(() => false), hasAudioOnly: false });
  assert.equal(out.items.length, 0);
});

test('heightFromResolution reads WxH, H p and bare numbers', () => {
  assert.equal(heightFromResolution('1920x1080'), 1080);
  assert.equal(heightFromResolution('1280x720'), 720);
  assert.equal(heightFromResolution('1080p'), 1080);
  assert.equal(heightFromResolution(''), 0);
  assert.equal(heightFromResolution('audio'), 0);
});

// ---- generic pages: HLS masters expanded, files probed, noise dropped ------

const master = (base) => `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
${base}/v1080/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"
${base}/v720/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
${base}/v360/index.m3u8
`;
const mediaPlaylist = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:4
#EXTINF:4.0,
seg0.ts
#EXTINF:4.0,
seg1.ts
#EXT-X-ENDLIST
`;

let server, base;

test.before(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/hls/master.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end(master(base));
    } else if (/^\/hls\/v\d+\/index\.m3u8$/.test(u.pathname)) {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end(mediaPlaylist);
    } else if (u.pathname === '/single.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end(mediaPlaylist);
    } else if (u.pathname === '/dash/manifest.mpd') {
      res.writeHead(200, { 'content-type': 'application/dash+xml' });
      res.end('<MPD></MPD>');
    } else if (u.pathname === '/big.mp4' || u.pathname === '/thumb-preview.mp4') {
      const size = u.pathname === '/big.mp4' ? 2 * 1024 * 1024 : 40 * 1024;
      res.writeHead(200, {
        'content-type': 'video/mp4',
        'content-length': size,
      });
      res.end(Buffer.alloc(size));
    } else {
      res.writeHead(404).end('no');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((r) => server.close(r));
});

test('genericQuality expands an HLS master into real resolution rows', async () => {
  const out = await genericQuality({
    referer: base,
    candidates: [{ url: `${base}/hls/master.m3u8`, kind: 'hls', name: 'master.m3u8' }],
  });
  assert.equal(out.kind, 'generic');
  const hls = out.items.filter((r) => r.kind === 'hls');
  assert.equal(hls.length, 3, JSON.stringify(out.items));
  assert.deepEqual(hls.map((r) => r.label), ['1080p', '720p', '360p']);
  assert.equal(hls[0].height, 1080);
  assert.equal(hls[1].url, `${base}/v720/index.m3u8`);
  assert.ok(hls[0].note.includes('5.0') || hls[0].note.includes('Mbps'));
  // selecting a variant goes straight to ffmpeg on that variant URL
  assert.equal(hls[0].url, `${base}/v1080/index.m3u8`);
});

test('genericQuality lists a media playlist as a single HLS row', async () => {
  const out = await genericQuality({
    referer: base,
    candidates: [{ url: `${base}/single.m3u8`, kind: 'hls', name: 'single.m3u8' }],
  });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].kind, 'hls');
  assert.equal(out.items[0].url, `${base}/single.m3u8`);
  assert.equal(out.items[0].height, 0);
});

test('genericQuality keeps big direct files and drops tiny preview noise', async () => {
  const out = await genericQuality({
    referer: base,
    candidates: [
      { url: `${base}/thumb-preview.mp4`, kind: 'file', name: 'thumb-preview.mp4' },
      { url: `${base}/big.mp4`, kind: 'file', name: 'big.mp4' },
      { url: `${base}/big.mp4`, kind: 'file', name: 'big.mp4' }, // duplicate
    ],
  });
  assert.equal(out.items.length, 1, JSON.stringify(out.items));
  const row = out.items[0];
  assert.equal(row.kind, 'file');
  assert.equal(row.url, `${base}/big.mp4`);
  assert.equal(row.size, 2 * 1024 * 1024);
  assert.equal(row.label, 'big.mp4');
});

test('genericQuality keeps a tiny file when it is all the page has', async () => {
  const out = await genericQuality({
    referer: base,
    candidates: [{ url: `${base}/thumb-preview.mp4`, kind: 'file', name: 'thumb-preview.mp4' }],
  });
  assert.equal(out.items.length, 1);
});

test('genericQuality lists DASH manifests and skips dead / non-http URLs', async () => {
  const out = await genericQuality({
    referer: base,
    candidates: [
      { url: `${base}/dash/manifest.mpd`, kind: 'dash', name: 'manifest.mpd' },
      { url: `${base}/gone.mp4`, kind: 'file', name: 'gone.mp4' },
      { url: 'blob:https://x/abc', kind: 'file', name: 'blob' },
    ],
  });
  const dash = out.items.find((r) => r.kind === 'dash');
  assert.ok(dash, JSON.stringify(out.items));
  assert.equal(dash.url, `${base}/dash/manifest.mpd`);
  assert.equal(out.items.some((r) => r.url.includes('gone.mp4')), false);
  assert.equal(out.items.some((r) => r.url.startsWith('blob:')), false);
});
