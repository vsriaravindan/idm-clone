// Segmented HTTP downloader: N parallel range requests, resume from byte offsets,
// pause/cancel, live speed. No npm dependencies — Node's native http/https
// client + node:fs.
//
// Why native http instead of global fetch: Node 24's bundled undici (7.30.2)
// asserts `!this.paused` in Parser.finish when a response stream is paused by
// backpressure and the socket ends. A segment write that applies backpressure
// (disk slow, several downloads at once) could therefore abort the whole
// server process. http.IncomingMessage handles that case correctly.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

const active = new Map(); // id -> { job, controller, paused, cancelled }

// One HTTP request with the native client. Resolves { status, headers, stream }.
// AbortSignal / an abort callback destroys the request and socket.
export function httpRequest(url, { method = 'GET', headers = {}, signal } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (e) => {
      if (settled) return;
      settled = true;
      reject(e);
    };
    const start = () => {
      const u = new URL(url);
      const mod = u.protocol === 'https:' ? https : http;
      const req = mod.request(
        u,
        { method, headers, agent: false, timeout: 60000 },
        (res) => {
          if (settled) {
            res.resume();
            return;
          }
          settled = true;
          res.on('error', () => {});
          resolve({ status: res.statusCode || 0, headers: res.headers, stream: res, req });
        },
      );
      req.on('error', fail);
      req.on('timeout', () => req.destroy(new Error('Request timed out')));
      req.on('response', () => {});
      const onAbort = () => req.destroy(new Error('Aborted'));
      if (signal) {
        if (signal.aborted) { onAbort(); fail(new Error('Aborted')); return; }
        signal.addEventListener('abort', onAbort, { once: true });
        req.on('close', () => signal.removeEventListener('abort', onAbort));
      }
      req.end();
      return req;
    };
    try {
      start();
    } catch (e) {
      fail(e);
    }
  });
}

// Simple GET buffered as text (small bodies: manifests, JSON).
export function httpGetBuffer(url, { headers = {}, signal, maxBytes = 8 << 20 } = {}) {
  return new Promise((resolve, reject) => {
    httpRequest(url, { headers, signal })
      .then(({ status, headers: h, stream }) => {
        const chunks = [];
        let size = 0;
        stream.on('data', (c) => {
          size += c.length;
          if (size > maxBytes) {
            stream.destroy(new Error('Response too large'));
            return;
          }
          chunks.push(c);
        });
        stream.on('end', () => resolve({ status, headers: h, body: Buffer.concat(chunks) }));
        stream.on('error', reject);
      })
      .catch(reject);
  });
}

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

  const res = await httpRequest(url, { headers: { ...headers, Range: 'bytes=0-0' } });
  const ranged = res.status === 206;
  let total = 0;
  const cr = res.headers['content-range'] || '';
  if (ranged && cr) {
    const m = /\/(\d+|\*)\s*$/.exec(String(cr));
    if (m && m[1] !== '*') total = Number(m[1]);
  }
  if (!total) {
    const cl = res.headers['content-length'];
    if (cl) total = Number(cl);
  }
  const filename = filenameFromHeaders(new Headers(res.headers), url);
  const contentType = res.headers['content-type'] || '';
  // We asked for one byte; drop the connection, don't read any body.
  try { res.req.destroy(); } catch {}
  return { total, ranged, filename, contentType, status: res.status, ok: (res.status >= 200 && res.status < 300) || ranged };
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

  const { status, stream, req } = await httpRequest(job.url, { headers, signal });
  if (!(status === 200 || status === 206)) {
    try { req.destroy(); } catch {}
    throw new Error(`HTTP ${status} on segment ${i + 1}`);
  }

  // Write the response stream straight into the part file (append). The
  // IncomingMessage stream applies real backpressure and handles a socket
  // ending mid-flight without the undici assertion crash.
  const ws = fs.createWriteStream(file, { flags: 'a' });
  let lastPersist = Date.now();
  const count = (chunk) => {
    seg.downloaded += chunk.length;
    job.downloaded += chunk.length;
    ctx.onBytes?.(chunk.length);
    if (Date.now() - lastPersist > 250) {
      lastPersist = Date.now();
      ctx.persist(job);
    }
  };
  await new Promise((resolve, reject) => {
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) {
        stream.destroy();
        try { req.destroy(); } catch {}
      }
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => { finish(new Error('Aborted')); };
    if (signal) {
      if (signal.aborted) return finish(new Error('Aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
    }
    stream.on('data', count);
    stream.on('error', (e) => finish(e));
    ws.on('error', (e) => finish(e));
    ws.on('finish', () => finish());
    stream.pipe(ws);
    req.on('error', (e) => finish(e));
  }).catch(async (e) => {
    // Trust the file on disk, not the counter: a dropped socket can leave the
    // counter ahead of the bytes written, which would make a resume skip data.
    try {
      const st = await fsp.stat(file);
      const written = st.size;
      job.downloaded -= seg.downloaded - written;
      seg.downloaded = written;
    } catch {}
    ctx.persist(job);
    throw e;
  });
  ctx.persist(job);
}

export async function startJob(job, ctx) {
  const controller = new AbortController();
  const state = { job, controller, paused: false, cancelled: false };
  active.set(job.id, state);

  job.status = 'downloading';
  job.startedAt = job.startedAt || Date.now();
  job.error = null;
  ctx.persist(job);

  let lastTick = { bytes: job.downloaded, at: Date.now() };
  const speedTimer = setInterval(() => {
    const now = Date.now();
    const dt = (now - lastTick.at) / 1000;
    if (dt > 0) job.speedBps = Math.round((job.downloaded - lastTick.bytes) / dt);
    lastTick = { bytes: job.downloaded, at: now };
    ctx.persist(job);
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
    ctx.persist(job);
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
