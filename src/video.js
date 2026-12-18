// Video grabbing: direct media files via the segment downloader, and HLS/m3u8
// playlists via ffmpeg (which handles AES keys and separate audio tracks).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { probe, buildSegments, startJob, UA, httpGetBuffer } from './downloader.js';

// Same resolution order as the yt-dlp wrapper: explicit env var, then the
// bundled ffmpeg in this box's tools dir, then PATH. A service's PATH is often
// minimal, so relying on `ffmpeg` alone fails with ENOENT.
export const FFMPEG =
  process.env.FFMPEG_PATH ||
  (fs.existsSync('/home/ubuntu/.hermes/tools/ffmpeg-9.0.1-linux-x64/bin/ffmpeg')
    ? '/home/ubuntu/.hermes/tools/ffmpeg-9.0.1-linux-x64/bin/ffmpeg'
    : 'ffmpeg');

export function ffmpegPath() {
  return FFMPEG;
}

export function looksLikeHls(url) {
  return /\.m3u8(\?|$)/i.test(url);
}

export function looksLikeMedia(url) {
  return /\.(mp4|m4v|mkv|webm|mov|avi|flv|mp3|m4a|aac|ogg|opus|wav|flac)(\?|$)/i.test(url);
}

// Fetch a playlist with a browser UA so CDNs that block curl still answer.
export async function fetchPlaylist(url, referer) {
  const headers = { 'User-Agent': UA };
  if (referer) headers.Referer = referer;
  const { status, body } = await httpGetBuffer(url, { headers });
  if (status < 200 || status >= 300) throw new Error(`HTTP ${status} fetching playlist`);
  return body.toString('utf8');
}

export function parsePlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const master = /#EXT-X-STREAM-INF/i.test(text);
  const variants = [];
  const segments = [];
  let bandwidth = 0;
  let resolution = '';

  if (master) {
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith('#EXT-X-STREAM-INF')) {
        const bw = /BANDWIDTH=(\d+)/i.exec(l);
        const res = /RESOLUTION=(\d+x\d+)/i.exec(l);
        bandwidth = bw ? Number(bw[1]) : 0;
        resolution = res ? res[1] : '';
      } else if (!l.startsWith('#') && bandwidth) {
        variants.push({ url: new URL(l, baseUrl).href, bandwidth, resolution });
        bandwidth = 0;
        resolution = '';
      }
    }
  } else {
    for (const l of lines) {
      if (l.startsWith('#')) continue;
      segments.push(new URL(l, baseUrl).href);
    }
  }
  return { master, variants, segments };
}

// Pick the highest-bandwidth variant from a master playlist.
export function bestVariant(variants) {
  return [...variants].sort((a, b) => b.bandwidth - a.bandwidth)[0] || null;
}

// Run ffmpeg for an HLS stream. onProgress receives seconds of output so far.
export async function ffmpegHls({ url, referer, outPath, onLog, signal }) {
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-stats',
    '-user_agent', UA,
  ];
  if (referer) args.push('-referer', referer);
  args.push(
    '-i', url,
    '-c', 'copy',
    '-bsf:a', 'aac_adtstoasc',
    '-y',
    outPath,
  );

  return await new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stdout.on('data', (d) => onLog?.(d.toString()));
    child.stderr.on('data', (d) => {
      const s = d.toString();
      err += s;
      onLog?.(s);
      if (err.length > 8000) err = err.slice(-8000);
    });
    if (signal) signal.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ ok: true });
      else reject(new Error(`ffmpeg exited ${code}: ${err.trim().split('\n').slice(-3).join(' ')}`));
    });
  });
}

export { probe, buildSegments, startJob };
