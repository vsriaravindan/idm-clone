// YouTube (and other yt-dlp-backed sites) support.
// Shells out to yt-dlp; no npm dependencies.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

export const FFMPEG_BIN =
  process.env.FFMPEG_PATH ||
  (fs.existsSync('/home/ubuntu/.hermes/tools/ffmpeg-9.0.1-linux-x64/bin/ffmpeg')
    ? '/home/ubuntu/.hermes/tools/ffmpeg-9.0.1-linux-x64/bin/ffmpeg'
    : 'ffmpeg');

export function ytdlpPath() {
  if (process.env.YTDLP_PATH) return process.env.YTDLP_PATH;
  const venv = path.join(ROOT, '.venv', 'bin', 'yt-dlp');
  if (fs.existsSync(venv)) return venv;
  return 'yt-dlp';
}

const YT_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com',
]);

// Other sites where a plain HTTP probe is useless and yt-dlp is the right tool.
const OTHER_HOSTS = [
  'vimeo.com', 'twitter.com', 'x.com', 'instagram.com', 'tiktok.com',
  'facebook.com', 'fb.watch', 'reddit.com', 'v.redd.it', 'dailymotion.com',
  'twitch.tv', 'soundcloud.com', 'streamable.com', 'bilibili.com',
  'rumble.com', 'odysee.com', 'pinterest.com', 'linkedin.com',
];

export function isYoutube(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (YT_HOSTS.has(host)) return true;
    return host.endsWith('.youtube.com') || host.endsWith('.youtu.be');
  } catch {
    return false;
  }
}

export function looksLikeYtdlpSite(url) {
  if (isYoutube(url)) return true;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return OTHER_HOSTS.some((h) => host === h || host.endsWith('.' + h));
  } catch {
    return false;
  }
}

export function ytdlpConfig() {
  const settingsPath = path.join(ROOT, 'data', 'settings.json');
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  } catch {}
  return {
    cookiesBrowser: settings.cookiesBrowser || '',
    cookiesFile: settings.cookiesFile || '',
  };
}

export function cookieArgs(cfg) {
  if (cfg.cookiesFile && fs.existsSync(cfg.cookiesFile)) return ['--cookies', cfg.cookiesFile];
  if (cfg.cookiesBrowser) return ['--cookies-from-browser', cfg.cookiesBrowser];
  return [];
}

// yt-dlp wants a JavaScript runtime for YouTube's player challenges; without
// one it warns that extraction is deprecated and some formats go missing.
// The Node that runs this server is always there, so hand yt-dlp its directory.
export function jsRuntimeArgs(nodePath = process.execPath) {
  if (!nodePath) return [];
  const dir = path.dirname(nodePath);
  if (!fs.existsSync(dir)) return [];
  return ['--js-runtimes', `node:${dir}`];
}

// Turn yt-dlp's raw error text into something a person can act on.
export function humanError(msg) {
  const s = String(msg || '');
  if (/Sign in to confirm you.?re not a bot/i.test(s)) {
    return (
      'YouTube asked for a sign-in confirmation (it blocks unknown networks). ' +
      'Open Settings → YouTube and pick a browser to read cookies from, or upload a cookies.txt file, then retry.'
    );
  }
  if (/Sign in to confirm your age/i.test(s)) {
    return 'This video is age-restricted. Add browser cookies in Settings → YouTube to download it.';
  }
  if (/Video unavailable|This video is unavailable/i.test(s)) {
    return 'This video is unavailable (private, removed, or region-blocked).';
  }
  if (/members-only|Join this channel/i.test(s)) {
    return 'This is a members-only video. Browser cookies from a member account are required.';
  }
  if (/Private video/i.test(s)) return 'This video is private.';
  if (/Unsupported URL/i.test(s)) return 'That link is not a video page yt-dlp recognises.';
  return s.replace(/^ERROR:\s*/i, '').trim().slice(0, 400) || 'yt-dlp failed';
}

export function sanitizeFilename(name) {
  return String(name || 'video')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140) || 'video';
}

// Turn yt-dlp's dump JSON into the shape the app uses. A format with no codec
// fields at all (Streamable's plain "mp4") is a complete playable file and must
// not be dropped; only skip explicit audio-only / storyboard entries from the
// video list.
export function normalizeInfo(j, url = '') {
  const allFormats = Array.isArray(j.formats) ? j.formats : [];
  const videoFormats = allFormats.filter((f) => {
    if (f.vcodec === 'none') return false;
    if (f.ext === 'mhtml' || /storyboard/i.test(f.format_note || '')) return false;
    return Boolean(f.url || f.format_id);
  });
  const hasAudioOnly = allFormats.some((f) => f.vcodec === 'none' && f.acodec && f.acodec !== 'none');
  return {
    id: j.id,
    title: j.title || j.fulltitle || 'video',
    uploader: j.uploader || j.channel || '',
    duration: j.duration || 0,
    thumbnail: j.thumbnail || '',
    webpageUrl: j.webpage_url || url,
    extractor: j.extractor || j.extractor_key || '',
    hasAudioOnly: Boolean(hasAudioOnly),
    formats: videoFormats
      .map((f) => ({
        id: f.format_id,
        ext: f.ext,
        resolution: f.resolution || (f.height ? `${f.width || ''}x${f.height}` : ''),
        height: f.height || 0,
        fps: f.fps || 0,
        filesize: f.filesize || f.filesize_approx || 0,
        vcodec: f.vcodec || '',
        acodec: f.acodec || '',
        note: f.format_note || '',
        protocol: f.protocol || '',
      }))
      .sort((a, b) => (b.height || 0) - (a.height || 0)),
  };
}

// Run yt-dlp to inspect a URL: title, duration, available formats.
export async function inspect(url, { timeoutMs = 60000 } = {}) {
  const args = [
    '--dump-single-json', '--no-playlist', '--no-warnings', '--skip-download',
    ...jsRuntimeArgs(),
    ...cookieArgs(ytdlpConfig()),
    url,
  ];
  return await new Promise((resolve, reject) => {
    const child = spawn(ytdlpPath(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || !out.trim()) {
        return reject(new Error(humanError(err || out)));
      }
      try {
        const j = JSON.parse(out);
        resolve(normalizeInfo(j, url));
        return;
      } catch (e) {
        reject(new Error('Could not parse yt-dlp output: ' + e.message));
      }
    });
  });
}

export const DEFAULT_FORMAT = 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b';

export function progressLine(downloaded, total, speed) {
  const d = Number(downloaded);
  const t = Number(total);
  const s = Number(speed);
  return {
    downloaded: Number.isFinite(d) ? d : 0,
    total: Number.isFinite(t) ? t : 0,
    speed: Number.isFinite(s) ? s : 0,
  };
}

// Parse one stdout line from yt-dlp (with --progress-template).
// Returns null for lines that are not progress.
export function parseProgressLine(line) {
  const m = /^PROG\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/.exec(line.trim());
  if (!m) return null;
  const [downloaded, total, estimate, speed] = [m[1], m[2], m[3], m[4]].map((v) =>
    v === 'NA' || v === 'None' ? NaN : Number(v),
  );
  return {
    downloaded: Number.isFinite(downloaded) ? downloaded : 0,
    total: Number.isFinite(total) ? total : Number.isFinite(estimate) ? estimate : 0,
    speed: Number.isFinite(speed) ? speed : 0,
  };
}

// Download a video with yt-dlp. Resolves {filepath, title}; rejects with a
// humanised Error. onProgress({downloaded,total,speed}) is called as bytes move.
export async function downloadWithYtdlp({
  url,
  outDir,
  filename,
  formatSelector,
  onProgress,
  onFile,
  signal,
}) {
  fs.mkdirSync(outDir, { recursive: true });
  const tmpl = path.join(outDir, '%(title).120s [%(id)s].%(ext)s');
  const args = [
    '--no-playlist',
    '--newline',
    '--no-color',
    '--no-warnings',
    '--windows-filenames',
    '--progress',
    '--progress-template',
    'PROG %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s',
    '--print',
    'after_move:FILE %(filepath)s',
    '--merge-output-format', 'mp4',
    '--ffmpeg-location', path.dirname(FFMPEG_BIN),
    ...jsRuntimeArgs(),
    '-f', formatSelector || DEFAULT_FORMAT,
    '-o', tmpl,
    ...cookieArgs(ytdlpConfig()),
    url,
  ];

  return await new Promise((resolve, reject) => {
    const child = spawn(ytdlpPath(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    if (signal) {
      if (signal.aborted) child.kill('SIGKILL');
      else signal.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
    }
    let err = '';
    let finalPath = '';
    let lastName = '';
    const onLine = (line) => {
      if (!line) return;
      const p = parseProgressLine(line);
      if (p) {
        onProgress?.(p);
        return;
      }
      const f = /^FILE\s+(.+)$/.exec(line.trim());
      if (f) {
        finalPath = f[1].trim();
        onFile?.(finalPath);
        return;
      }
      if (/^\[download\] Destination:\s+/i.test(line)) {
        const m = /Destination:\s+(.+)$/.exec(line);
        if (m) lastName = m[1].trim();
      }
    };
    let buf = '';
    const consume = (chunk) => {
      buf += chunk;
      const parts = buf.split('\n');
      buf = parts.pop();
      for (const l of parts) onLine(l);
    };
    child.stdout.on('data', (d) => consume(d.toString()));
    child.stderr.on('data', (d) => {
      const s = d.toString();
      err += s;
      if (err.length > 12000) err = err.slice(-12000);
      consume(s);
    });
    child.on('error', (e) => reject(e));
    child.on('close', (code) => {
      consume(buf + '\n');
      if (code === 0) {
        const fp = finalPath || lastName;
        if (!fp) return reject(new Error('yt-dlp finished but reported no output file'));
        resolve({ filepath: fp });
      } else {
        reject(new Error(humanError(err)));
      }
    });
  });
}

export async function ytdlpVersion() {
  return await new Promise((resolve) => {
    const child = spawn(ytdlpPath(), ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? out.trim() : null));
  });
}
