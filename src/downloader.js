// Segmented HTTP downloader: N parallel range requests, resume from byte offsets,
// pause/cancel, live speed. No npm dependencies — global fetch + node:fs.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

const active = new Map(); // id -> { job, controller, paused, cancelled }

export function filenameFromHeaders(headers, url) {
  const cd = headers.get('content-disposition') || '';
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(cd);
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(cd);
  let name = star ? decodeURIComponent(star[1].trim()) : plain ? plain[1].trim() : '';
  if (!name) {
    try {
      const u = new URL(url);
      name = decodeURIComponent(path.posix.basename(u.pathname)) || 'download.bin';
    } catch {
      name = 'download.bin';
    }
  }
  name = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').slice(0, 180);
  return name || 'download.bin';
}

// Ask the server what we're dealing with: size, range support, filename, type.
export async function probe(url, referer) {
  const headers = { 'User-Agent': UA };
  if (referer) headers.Referer = referer;

  const res = await fetch(url, { method: 'GET', headers: { ...headers, Range: 'bytes=0-0' } });
  const ranged = res.status === 206;
  let total = 0;
  const cr = res.headers.get('content-range');
  if (ranged && cr) {
    const m = /\/(\d+|\*)\s*$/.exec(cr);
    if (m && m[1] !== '*') total = Number(m[1]);
  }
  if (!total) {
    const cl = res.headers.get('content-length');
    if (cl) total = Number(cl);
  }
  const filename = filenameFromHeaders(res.headers, url);
  const contentType = res.headers.get('content-type') || '';
  try {
    await res.body?.cancel();
  } catch {}
  return { total, ranged, filename, contentType, status: res.status, ok: res.ok || ranged };
}

// Prefer the requested connection count; only shrink it when a segment would
// fall below MIN_SEG (a tiny chunk costs more in round-trips than it saves).
export const MIN_SEG = 256 * 1024;

export function buildSegments(total, count, size = MIN_SEG) {
  const n = Math.max(1, Math.min(count, Math.max(1, Math.ceil(total / size))));
  const segs = [];
  const chunk = Math.ceil(total / n);
  for (let i = 0; i < n; i++) {
    const start = i * chunk;
    const end = Math.min(total - 1, start + chunk - 1);
    if (start > end) break;
    segs.push({ start, end, downloaded: 0 });
  }
  return segs;
}

export function segPath(partsDir, id, i) {
  return path.join(partsDir, `${id}.part${i}`);
}

// Download one segment, appending to its .part file, resuming from seg.downloaded.
// Retries transient network failures with backoff — real CDNs drop parallel
// connections, and one dropped socket must not fail the whole download.
async function runSegment(job, seg, i, ctx, signal, attempts = 4) {
  const need = seg.end - seg.start + 1;
  let lastErr;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (seg.downloaded >= need) return;
    if (signal.aborted) return;
    try {
      await fetchSegmentOnce(job, seg, i, ctx, signal);
      return;
    } catch (e) {
      if (e.name === 'AbortError' || signal.aborted) return;
      lastErr = e;
      // back off: 300ms, 900ms, 2.7s
      await new Promise((r) => setTimeout(r, 300 * 3 ** attempt));
    }
  }
  throw lastErr || new Error(`segment ${i + 1} failed`);
}

async function fetchSegmentOnce(job, seg, i, ctx, signal) {
  const need = seg.end - seg.start + 1;
  if (seg.downloaded >= need) return;

  const file = segPath(ctx.partsDir, job.id, i);
  const from = seg.start + seg.downloaded;
  const headers = { 'User-Agent': UA, Range: `bytes=${from}-${seg.end}` };
  if (job.referer) headers.Referer = job.referer;

  const res = await fetch(job.url, { headers, signal });
  if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status} on segment ${i + 1}`);
  if (!res.body) throw new Error(`Empty body on segment ${i + 1}`);

  const ws = fs.createWriteStream(file, { flags: 'a' });
  let lastPersist = Date.now();
  const body = Readable.fromWeb(res.body);
  body.on('data', (chunk) => {
    seg.downloaded += chunk.length;
    job.downloaded += chunk.length;
    ctx.onBytes?.(chunk.length);
    if (Date.now() - lastPersist > 250) {
      lastPersist = Date.now();
      ctx.persist();
    }
  });
  try {
    await pipeline(body, ws);
  } catch (e) {
    // Trust the file on disk, not the counter: a dropped socket can leave the
    // counter ahead of the bytes written, which would make a resume skip data.
    try {
      const st = await fsp.stat(file);
      const written = st.size;
      job.downloaded -= seg.downloaded - written;
      seg.downloaded = written;
    } catch {}
    ctx.persist();
    throw e;
  }
  ctx.persist();
}

export async function startJob(job, ctx) {
  const controller = new AbortController();
  const state = { job, controller, paused: false, cancelled: false };
  active.set(job.id, state);

  job.status = 'downloading';
  job.startedAt = job.startedAt || Date.now();
  job.error = null;
  ctx.persist();

  let lastTick = { bytes: job.downloaded, at: Date.now() };
  const speedTimer = setInterval(() => {
    const now = Date.now();
    const dt = (now - lastTick.at) / 1000;
    if (dt > 0) job.speedBps = Math.round((job.downloaded - lastTick.bytes) / dt);
    lastTick = { bytes: job.downloaded, at: now };
    ctx.persist();
    ctx.emit?.(job);
  }, 1000);

  let firstError = null;
  try {
    await Promise.all(
      job.segments.map((seg, i) =>
        runSegment(job, seg, i, ctx, controller.signal).catch((e) => {
          if (e.name === 'AbortError' || controller.signal.aborted) return;
          firstError = firstError || e;
        }),
      ),
    );

    if (state.cancelled) {
      job.status = 'cancelled';
    } else if (state.paused || controller.signal.aborted) {
      job.status = 'paused';
    } else if (firstError) {
      job.status = 'error';
      job.error = firstError.message;
    } else {
      await mergeParts(job, ctx);
      job.status = 'complete';
      job.finishedAt = Date.now();
      job.downloaded = job.totalBytes;
    }
  } catch (e) {
    job.status = 'error';
    job.error = job.error || e.message;
  } finally {
    clearInterval(speedTimer);
    job.speedBps = 0;
    active.delete(job.id);
    ctx.persist();
    ctx.emit?.(job);
  }
  return job;
}

export function pauseJob(id) {
  const st = active.get(id);
  if (!st) return false;
  st.paused = true;
  st.controller.abort();
  return true;
}

export function cancelJob(id) {
  const st = active.get(id);
  if (!st) return false;
  st.cancelled = true;
  st.controller.abort();
  return true;
}

export async function mergeParts(job, ctx) {
  const out = job.filepath;
  await fsp.mkdir(path.dirname(out), { recursive: true });
  const fh = await fsp.open(out, 'w');
  try {
    for (let i = 0; i < job.segments.length; i++) {
      const p = segPath(ctx.partsDir, job.id, i);
      try {
        const buf = await fsp.readFile(p);
        await fh.write(buf);
        await fsp.unlink(p);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
  } finally {
    await fh.close();
  }
  const st = await fsp.stat(out);
  job.totalBytes = st.size;
  job.downloaded = st.size;
}

export function isActive(id) {
  return active.has(id);
}

export function activeCount() {
  return active.size;
}
