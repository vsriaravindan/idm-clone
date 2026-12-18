// HTTP server + JSON API + SSE progress stream. Zero dependencies.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { openDb, rowToDownload } from './db.js';
import {
  probe,
  buildSegments,
  startJob,
  pauseJob,
  cancelJob,
  isActive,
  UA,
} from './downloader.js';
import { createQueue } from './queue.js';
import { looksLikeHls, fetchPlaylist, parsePlaylist, bestVariant, looksLikeMedia } from './video.js';
import {
  looksLikeYtdlpSite,
  inspect as ytInspect,
  downloadWithYtdlp,
  ytdlpVersion,
  sanitizeFilename as ytSafeName,
  DEFAULT_FORMAT as YT_DEFAULT_FORMAT,
} from './youtube.js';
import { pageInspect } from './pageinspect.js';

// yt-dlp format selector from a request body. `selector` is a ready-made
// yt-dlp expression from the quality panel; `formatId` is a bare format id
// (old style, already video-only) that needs an audio fallback; `audioOnly`
// asks for the best audio track alone.
function ytSelectorFrom(body) {
  if (body.selector) return String(body.selector);
  if (body.audioOnly) return 'ba[ext=m4a]/ba/b';
  if (body.formatId) {
    const id = String(body.formatId);
    // already a full expression ("137+ba/b" or "ba[ext=m4a]/ba/b")
    if (/[+/[]/.test(id)) return id;
    return `${id}+ba/b`;
  }
  return YT_DEFAULT_FORMAT;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'web');
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const FILES = path.join(DATA, 'files');
const PARTS = path.join(DATA, 'parts');
const PORT = Number(process.env.PORT || 8770);
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 2);

fs.mkdirSync(FILES, { recursive: true });
fs.mkdirSync(PARTS, { recursive: true });

const db = openDb(path.join(DATA, 'idm.db'));
const insert = db.prepare(`
  INSERT INTO downloads (id,url,filename,filepath,total_bytes,downloaded,status,parts,segments,error,created_at,started_at,finished_at,referer,content_type,speed_bps,kind)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
`);
const update = db.prepare(`
  UPDATE downloads SET total_bytes=?,downloaded=?,status=?,segments=?,error=?,started_at=?,finished_at=?,speed_bps=?,filename=?,filepath=? WHERE id=?
`);
const selectAll = db.prepare('SELECT * FROM downloads ORDER BY created_at DESC');
const selectOne = db.prepare('SELECT * FROM downloads WHERE id=?');
const remove = db.prepare('DELETE FROM downloads WHERE id=?');

const jobs = new Map(); // id -> live job object

function persist(job) {
  if (!job) return;
  update.run(
    job.totalBytes || 0,
    job.downloaded || 0,
    job.status,
    JSON.stringify(job.segments || []),
    job.error || null,
    job.startedAt || null,
    job.finishedAt || null,
    job.speedBps || 0,
    job.filename,
    job.filepath,
    job.id,
  );
}

// The in-memory job object is authoritative whenever we hold one: the queue and
// the running workers mutate that exact object, so a DB copy would go stale.
function all() {
  return selectAll.all().map((r) => jobs.get(r.id) || rowToDownload(r));
}

// ---- SSE subscribers -------------------------------------------------------
const clients = new Set();
function emit(job) {
  const payload = JSON.stringify({ type: 'update', download: job });
  for (const res of clients) {
    try {
      res.write(`data: ${payload}\n\n`);
    } catch {}
  }
}
function emitList() {
  const payload = JSON.stringify({ type: 'list', downloads: all() });
  for (const res of clients) {
    try {
      res.write(`data: ${payload}\n\n`);
    } catch {}
  }
}

const ctx = {
  partsDir: PARTS,
  persist: (job) => persist(job),
  emit,
  maxConcurrent: MAX_CONCURRENT,
  all,
};

const queue = createQueue(ctx);

// ---- yt-dlp (YouTube and friends) jobs -------------------------------------
// Kept separate from the segmented queue: yt-dlp does its own chunking and
// resuming, and only one runs at a time to stay polite (and avoid bans).
const ytJobs = new Map(); // id -> { controller, url, format, filename }
let ytRunning = 0;
const YT_MAX = 1;

function ytSettingsPath() {
  return path.join(DATA, 'settings.json');
}
function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(ytSettingsPath(), 'utf8'));
  } catch {
    return {};
  }
}
function writeSettings(patchObj) {
  const next = { ...readSettings(), ...patchObj };
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(ytSettingsPath(), JSON.stringify(next, null, 2));
  return next;
}

async function runYtJob(job, { url, formatSelector, filename }) {
  const controller = new AbortController();
  ytJobs.set(job.id, { controller, url, formatSelector, filename });
  ytRunning++;
  job.status = 'downloading';
  job.startedAt = job.startedAt || Date.now();
  job.speedBps = 0;
  persist(job);
  emit(job);

  let lastPersist = 0;
  try {
    await downloadWithYtdlp({
      url,
      outDir: FILES,
      filename,
      formatSelector,
      signal: controller.signal,
      onProgress: (p) => {
        if (p.total > 0) job.totalBytes = Math.round(p.total);
        job.downloaded = Math.round(p.downloaded);
        job.speedBps = Math.round(p.speed || 0);
        const now = Date.now();
        if (now - lastPersist > 400) {
          lastPersist = now;
          persist(job);
          emit(job);
        }
      },
      onFile: (fp) => {
        // yt-dlp may add [id] to the name; adopt whatever it actually wrote.
        job.filepath = fp;
        job.filename = path.basename(fp);
      },
    });
    try {
      const st = await fsp.stat(job.filepath);
      job.totalBytes = st.size;
      job.downloaded = st.size;
    } catch {}
    job.status = 'complete';
    job.finishedAt = Date.now();
    job.speedBps = 0;
    job.error = null;
  } catch (e) {
    if (controller.signal.aborted) {
      job.status = job.status === 'cancelled' ? 'cancelled' : 'paused';
    } else {
      job.status = 'error';
      job.error = e.message;
    }
    job.speedBps = 0;
  } finally {
    ytJobs.delete(job.id);
    ytRunning--;
    persist(job);
    emit(job);
    emitList();
    pumpYt();
  }
}

function pumpYt() {
  if (ytRunning >= YT_MAX) return;
  const next = all()
    .filter((d) => d.status === 'queued' && d.kind === 'ytdlp')
    .sort((a, b) => a.createdAt - b.createdAt)[0];
  if (!next) return;
  next.status = 'downloading';
  persist(next);
  const meta = next._yt || {};
  runYtJob(next, {
    url: next.url,
    formatSelector: meta.formatSelector || YT_DEFAULT_FORMAT,
    filename: meta.filename,
  });
}

async function createYtJob({ url, formatSelector, playAudioOnly = false, customName }) {
  const id = randomUUID();
  let title = 'video';
  try {
    const info = await ytInspect(url);
    title = info.title || 'video';
  } catch (e) {
    // If inspection fails, let the download attempt produce the real error.
    if (!/bot|sign in|cookies/i.test(e.message)) throw e;
  }
  const base = ytSafeName(customName || title);
  const filename = `${base}.mp4`;
  const filepath = path.join(FILES, filename);
  const job = {
    id,
    url,
    filename,
    filepath,
    totalBytes: 0,
    downloaded: 0,
    status: 'queued',
    parts: 1,
    segments: [],
    error: null,
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    referer: null,
    contentType: 'video/mp4',
    speedBps: 0,
    kind: 'ytdlp',
    _yt: { formatSelector, filename },
  };
  insert.run(
    job.id, job.url, job.filename, job.filepath, 0, 0, 'queued', 1, '[]',
    null, job.createdAt, null, null, null, 'video/mp4', 0, 'ytdlp',
  );
  jobs.set(id, job);
  emit(job);
  pumpYt();
  return job;
}

// ---- helpers ---------------------------------------------------------------
function json(res, code, body) {
  const s = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(s);
}

async function readBody(req, limit = 1 << 20) {
  return await new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function uniquePath(dir, filename) {
  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  let candidate = path.join(dir, filename);
  let n = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${n})${ext}`);
    n++;
  }
  return candidate;
}

async function addDownload({ url, filename, parts = 8, referer, startNow = true }) {
  const info = await probe(url, referer);
  if (!info.ok) throw new Error(`URL answered HTTP ${info.status}`);
  if (!info.total || !info.ranged) {
    // Server won't do ranges: single-stream download still works.
    if (!info.total) throw new Error('Server did not report a file size');
  }
  const id = randomUUID();
  const name = (filename && filename.trim()) || info.filename;
  const filepath = uniquePath(FILES, name);
  const total = info.total;
  const segments = info.ranged ? buildSegments(total, parts) : [{ start: 0, end: total - 1, downloaded: 0 }];

  const job = {
    id,
    url,
    filename: path.basename(filepath),
    filepath,
    totalBytes: total,
    downloaded: 0,
    status: startNow ? 'queued' : 'paused',
    parts: segments.length,
    segments,
    error: null,
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    referer: referer || null,
    contentType: info.contentType,
    speedBps: 0,
  };
  insert.run(
    job.id, job.url, job.filename, job.filepath, job.totalBytes, 0, job.status,
    job.parts, JSON.stringify(job.segments), null, job.createdAt, null, null,
    job.referer, job.contentType, 0, 'http',
  );
  jobs.set(id, job);
  emit(job);
  if (startNow) queue.pump();
  return job;
}

async function resolveInput({ url, referer }) {
  if (looksLikeHls(url)) {
    const text = await fetchPlaylist(url, referer);
    const parsed = parsePlaylist(text, url);
    if (parsed.master) {
      const best = bestVariant(parsed.variants);
      if (!best) throw new Error('Master playlist had no variants');
      return { kind: 'hls', target: best.url, resolution: best.resolution };
    }
    return { kind: 'hls', target: url, segments: parsed.segments.length };
  }
  if (looksLikeMedia(url)) return { kind: 'file', target: url };
  return { kind: 'file', target: url };
}

// ---- server ----------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  try {
    // --- API ---
    if (p === '/api/downloads' && req.method === 'GET') {
      return json(res, 200, { downloads: all() });
    }

    if (p === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write('retry: 2000\n\n');
      res.write(`data: ${JSON.stringify({ type: 'list', downloads: all() })}\n\n`);
      clients.add(res);
      const ping = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {}
      }, 25000);
      req.on('close', () => {
        clearInterval(ping);
        clients.delete(res);
      });
      return;
    }

    if (p === '/api/add' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.url) return json(res, 400, { error: 'url is required' });
      let parsedUrl;
      try {
        parsedUrl = new URL(body.url);
      } catch {
        return json(res, 400, { error: 'That is not a valid URL' });
      }
      if (!/^https?:$/.test(parsedUrl.protocol)) {
        return json(res, 400, { error: 'Only http and https URLs are supported' });
      }
      // YouTube and friends: yt-dlp knows how to resolve them, a plain HTTP
      // probe does not. Route there regardless of which button was pressed.
      if (looksLikeYtdlpSite(body.url) || body.ytdlp) {
        try {
          const job = await createYtJob({
            url: body.url,
            formatSelector: ytSelectorFrom(body),
            customName: body.filename,
          });
          return json(res, 201, { download: job });
        } catch (e) {
          return json(res, 400, { error: e.message });
        }
      }
      const resolved = await resolveInput({ url: body.url, referer: body.referer });
      if (resolved.kind === 'hls') {
        // HLS goes through the ffmpeg path, handled below in /api/grab-video.
        return json(res, 200, { hint: 'hls', message: 'This is a streaming playlist — use Grab video.' });
      }
      const job = await addDownload({
        url: resolved.target,
        filename: body.filename,
        parts: body.parts ? Number(body.parts) : 8,
        referer: body.referer,
        startNow: body.startNow !== false,
      });
      emitList();
      return json(res, 201, { download: job });
    }

    if (p === '/api/probe' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.url) return json(res, 400, { error: 'url is required' });
      try {
        const info = await probe(body.url, body.referer);
        return json(res, 200, {
          size: info.total,
          ranged: info.ranged,
          filename: info.filename,
          contentType: info.contentType,
          isHls: looksLikeHls(body.url),
        });
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    const action = /^\/api\/downloads\/([^/]+)\/(pause|resume|cancel|retry|remove)$/.exec(p);
    if (action && req.method === 'POST') {
      const [, id, verb] = action;
      const job = jobs.get(id) || rowToDownload(selectOne.get(id));
      if (!job) return json(res, 404, { error: 'No such download' });

      if (verb === 'pause') {
        // A finished download must never be demoted back to "paused".
        if (job.status === 'complete') return json(res, 409, { error: 'That download already finished' });
        if (job.kind === 'ytdlp' && ytJobs.has(id)) {
          job.status = 'paused';
          ytJobs.get(id).controller.abort();
          return json(res, 200, { ok: true });
        }
        if (job.status === 'downloading' && isActive(id)) {
          pauseJob(id);
          return json(res, 200, { ok: true }); // status is set when workers unwind
        }
        job.status = 'paused';
        persist(job);
        emit(job);
        return json(res, 200, { ok: true });
      }

      if (verb === 'cancel') {
        if (isActive(id)) cancelJob(id);
        if (job.kind === 'ytdlp' && ytJobs.has(id)) {
          job.status = 'cancelled';
          ytJobs.get(id).controller.abort();
        }
        job.status = 'cancelled';
        job.speedBps = 0;
        persist(job);
        emit(job);
        emitList();
        return json(res, 200, { ok: true });
      }

      if (verb === 'resume' || verb === 'retry') {
        if (isActive(id)) return json(res, 409, { error: 'Already running' });
        if (job.kind === 'ytdlp' && ytJobs.has(id)) return json(res, 409, { error: 'Already running' });
        if (job.status === 'complete' && verb === 'resume') {
          return json(res, 409, { error: 'That download already finished' });
        }
        if (verb === 'retry') {
          // Start over cleanly: bytes on disk and counters must agree.
          for (const s of job.segments) s.downloaded = 0;
          for (let i = 0; i < job.segments.length; i++) {
            try {
              await fsp.unlink(path.join(PARTS, `${id}.part${i}`));
            } catch {}
          }
          job.downloaded = 0;
          job.error = null;
          job.startedAt = null;
          job.finishedAt = null;
        }
        job.status = 'queued';
        job.speedBps = 0;
        jobs.set(id, job);
        persist(job);
        emit(job);
        if (job.kind === 'ytdlp') pumpYt();
        else queue.pump();
        return json(res, 200, { ok: true });
      }

      if (verb === 'remove') {
        if (isActive(id)) cancelJob(id);
        remove.run(id);
        jobs.delete(id);
        emitList();
        return json(res, 200, { ok: true });
      }
    }

    if (p === '/api/video/inspect' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.url) return json(res, 400, { error: 'url is required' });
      try {
        if (!looksLikeHls(body.url)) {
          const info = await probe(body.url, body.referer);
          return json(res, 200, {
            kind: 'file',
            filename: info.filename,
            size: info.total,
            contentType: info.contentType,
          });
        }
        const text = await fetchPlaylist(body.url, body.referer);
        const parsed = parsePlaylist(text, body.url);
        if (parsed.master) {
          return json(res, 200, {
            kind: 'hls-master',
            variants: parsed.variants.sort((a, b) => b.bandwidth - a.bandwidth),
          });
        }
        return json(res, 200, { kind: 'hls', segmentCount: parsed.segments.length });
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    if (p === '/api/video/grab' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.url) return json(res, 400, { error: 'url is required' });
      let target = body.url;
      let label = 'video';
      try {
        if (looksLikeHls(body.url)) {
          const text = await fetchPlaylist(body.url, body.referer);
          const parsed = parsePlaylist(text, body.url);
          if (parsed.master) {
            const best = bestVariant(parsed.variants);
            if (!best) throw new Error('Master playlist had no variants');
            target = best.url;
            label = best.resolution || 'video';
          }
        }
        const id = randomUUID();
        let filename = (body.filename && body.filename.trim()) || `${label.replace(/x/, 'p')}-${Date.now()}.mp4`;
        if (!/\.[a-z0-9]{2,5}$/i.test(filename)) filename += '.mp4';
        const filepath = uniquePath(FILES, filename);
        const job = {
          id,
          url: target,
          filename: path.basename(filepath),
          filepath,
          totalBytes: 0,
          downloaded: 0,
          status: 'queued',
          parts: 1,
          segments: [],
          error: null,
          createdAt: Date.now(),
          startedAt: null,
          finishedAt: null,
          referer: body.referer || null,
          contentType: 'video/mp4',
          speedBps: 0,
          kind: 'ffmpeg',
        };
        insert.run(
          job.id, job.url, job.filename, job.filepath, 0, 0, 'queued', 1, '[]',
          null, job.createdAt, null, null, job.referer, job.contentType, 0, 'ffmpeg',
        );
        jobs.set(id, job);
        emit(job);
        json(res, 201, { download: job });

        // run ffmpeg in the background
        const { ffmpegHls } = await import('./video.js');
        job.status = 'downloading';
        job.startedAt = Date.now();
        persist(job);
        try {
          await ffmpegHls({ url: target, referer: body.referer, outPath: filepath });
          const st = await fsp.stat(filepath);
          job.totalBytes = st.size;
          job.downloaded = st.size;
          job.status = 'complete';
          job.finishedAt = Date.now();
        } catch (e) {
          job.status = 'error';
          job.error = e.message;
        } finally {
          persist(job);
          emit(job);
          emitList();
        }
        return;
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    if (p === '/api/youtube/inspect' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.url) return json(res, 400, { error: 'url is required' });
      try {
        const info = await ytInspect(body.url);
        return json(res, 200, info);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    if (p === '/api/youtube/status' && req.method === 'GET') {
      const version = await ytdlpVersion();
      return json(res, 200, {
        available: Boolean(version),
        version: version || null,
        cookies: readSettings().cookiesBrowser || readSettings().cookiesFile || null,
      });
    }

    if (p === '/api/youtube/add' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.url) return json(res, 400, { error: 'url is required' });
      try {
        const job = await createYtJob({
          url: body.url,
          formatSelector: ytSelectorFrom(body),
          customName: body.filename,
        });
        return json(res, 201, { download: job });
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    // Unified quality list for the in-page "Download this video" panel.
    // yt-dlp sites -> formats from yt-dlp; any other page -> the media the
    // extension detected (HLS masters expanded, files probed, noise dropped).
    if (p === '/api/page/inspect' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.url) return json(res, 400, { error: 'url is required' });
      const isYtdlp = Boolean(body.ytdlp) || looksLikeYtdlpSite(body.url);
      try {
        const info = await pageInspect({
          url: body.url,
          isYtdlp,
          candidates: Array.isArray(body.candidates) ? body.candidates : [],
          referer: body.url,
          ytInspect,
        });
        return json(res, 200, info);
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    if (p === '/api/settings') {
      if (req.method === 'GET') {
        const s = readSettings();
        return json(res, 200, {
          cookiesBrowser: s.cookiesBrowser || '',
          cookiesFile: s.cookiesFile || '',
        });
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const next = writeSettings({
          ...(body.cookiesBrowser !== undefined ? { cookiesBrowser: String(body.cookiesBrowser || '') } : {}),
          ...(body.cookiesFile !== undefined ? { cookiesFile: String(body.cookiesFile || '') } : {}),
        });
        return json(res, 200, next);
      }
    }

    if (p === '/api/settings/cookies') {
      // Upload a Netscape-format cookies.txt exported from the user's browser.
      if (req.method === 'POST') {
        const body = await readBody(req, 4 << 20);
        if (!body.content || typeof body.content !== 'string') {
          return json(res, 400, { error: 'content is required' });
        }
        if (!/netscape/i.test(body.content.split('\n')[0] || '') && !body.content.includes('\t')) {
          return json(res, 400, { error: 'That does not look like a cookies.txt file (Netscape format expected)' });
        }
        const dest = path.join(DATA, 'cookies.txt');
        fs.writeFileSync(dest, body.content, { mode: 0o600 });
        const next = writeSettings({ cookiesFile: dest, cookiesBrowser: '' });
        return json(res, 200, { ok: true, cookiesFile: next.cookiesFile });
      }
    }

    if (p.startsWith('/api/file/') && req.method === 'GET') {
      const id = decodeURIComponent(p.slice('/api/file/'.length));
      const row = selectOne.get(id);
      if (!row) return json(res, 404, { error: 'No such download' });
      if (row.status !== 'complete' || !fs.existsSync(row.filepath)) {
        return json(res, 409, { error: 'File is not finished yet' });
      }
      const st = await fsp.stat(row.filepath);
      res.writeHead(200, {
        'content-type': row.content_type || 'application/octet-stream',
        'content-length': st.size,
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(row.filename)}`,
      });
      fs.createReadStream(row.filepath).pipe(res);
      return;
    }

    if (p === '/api/stats' && req.method === 'GET') {
      const rows = selectAll.all();
      const total = rows.reduce((a, r) => a + (r.total_bytes || 0), 0);
      const done = rows.reduce((a, r) => a + (r.downloaded || 0), 0);
      return json(res, 200, {
        count: rows.length,
        complete: rows.filter((r) => r.status === 'complete').length,
        active: rows.filter((r) => r.status === 'downloading').length,
        queued: rows.filter((r) => r.status === 'queued').length,
        failed: rows.filter((r) => r.status === 'error').length,
        totalBytes: total,
        downloadedBytes: done,
        speedBps: all().reduce((a, d) => a + (d.speedBps || 0), 0),
      });
    }

    // --- static ---
    let filePath = p === '/' ? path.join(WEB, 'index.html') : path.join(WEB, p);
    if (!filePath.startsWith(WEB)) return json(res, 403, { error: 'forbidden' });
    try {
      const st = await fsp.stat(filePath);
      if (st.isDirectory()) filePath = path.join(filePath, 'index.html');
      const ext = path.extname(filePath).toLowerCase();
      const types = {
        '.html': 'text/html; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.ico': 'image/x-icon',
      };
      const buf = await fsp.readFile(filePath);
      res.writeHead(200, {
        'content-type': types[ext] || 'application/octet-stream',
        'cache-control': 'no-store',
      });
      res.end(buf);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
    }
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: e.message });
    else try { res.end(); } catch {}
  }
});

// Resume anything left mid-flight when the server starts again.
function resumeInterrupted() {
  const rows = selectAll.all();
  for (const r of rows) {
    if (r.status === 'downloading') {
      const job = rowToDownload(r);
      job.status = 'paused';
      persist(job);
      jobs.set(job.id, job);
    }
  }
}

if (process.env.NODE_ENV !== 'test') {
  resumeInterrupted();
  server.listen(PORT, () => {
    console.log(`IDM clone running → http://localhost:${PORT}`);
    console.log(`Files land in ${FILES}`);
  });
}

export { server, addDownload, all, queue };
