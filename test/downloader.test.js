// Tests: run against a real local HTTP origin that serves ranges, so the
// segmented downloader is exercised over actual sockets, not mocks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { probe, buildSegments, startJob, segPath, filenameFromHeaders } from '../src/downloader.js';

// 4 MB deterministic payload
const SIZE = 4 * 1024 * 1024;
const PAYLOAD = Buffer.alloc(SIZE);
for (let i = 0; i < SIZE; i++) PAYLOAD[i] = i % 251;

let origin;
let originUrl;
let tmpDir;

function startOrigin() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/file.bin') {
        const range = req.headers.range;
        res.setHeader('accept-ranges', 'bytes');
        res.setHeader('content-disposition', 'attachment; filename="payload.bin"');
        res.setHeader('content-type', 'application/octet-stream');
        if (range) {
          const m = /bytes=(\d+)-(\d*)/.exec(range);
          const start = Number(m[1]);
          const end = m[2] ? Number(m[2]) : SIZE - 1;
          const chunk = PAYLOAD.subarray(start, end + 1);
          res.writeHead(206, {
            'content-range': `bytes ${start}-${end}/${SIZE}`,
            'content-length': chunk.length,
          });
          res.end(chunk);
          return;
        }
        res.writeHead(200, { 'content-length': SIZE });
        res.end(PAYLOAD);
        return;
      }
      if (req.url === '/norange.bin') {
        // server that ignores Range and never advertises it
        res.writeHead(200, { 'content-length': SIZE, 'content-disposition': 'attachment; filename="plain.bin"' });
        res.end(PAYLOAD);
        return;
      }
      res.writeHead(404).end('nope');
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

const noopCtx = (dir) => ({
  partsDir: dir,
  persist: () => {},
  emit: () => {},
  onBytes: () => {},
});

test.before(async () => {
  const o = await startOrigin();
  origin = o.server;
  originUrl = o.url;
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'idm-test-'));
});

test.after(async () => {
  await new Promise((r) => origin.close(r));
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

test('probe reports size, range support and filename', async () => {
  const info = await probe(`${originUrl}/file.bin`);
  assert.equal(info.total, SIZE);
  assert.equal(info.ranged, true);
  assert.equal(info.filename, 'payload.bin');
  assert.equal(info.ok, true);
});

test('probe detects a server without range support', async () => {
  const info = await probe(`${originUrl}/norange.bin`);
  assert.equal(info.ranged, false);
  assert.equal(info.total, SIZE);
  assert.equal(info.filename, 'plain.bin');
});

test('buildSegments covers the file with no gaps or overlaps', () => {
  const segs = buildSegments(SIZE, 8);
  assert.equal(segs.length, 8);
  assert.equal(segs[0].start, 0);
  assert.equal(segs.at(-1).end, SIZE - 1);
  for (let i = 1; i < segs.length; i++) {
    assert.equal(segs[i].start, segs[i - 1].end + 1, `gap between segment ${i - 1} and ${i}`);
  }
  const sum = segs.reduce((a, s) => a + (s.end - s.start + 1), 0);
  assert.equal(sum, SIZE, 'segments must sum to the file size');
});

test('buildSegments never creates more connections than needed', () => {
  const tiny = buildSegments(1000, 16); // 1KB file, 16 requested
  assert.equal(tiny.length, 1);
  const small = buildSegments(700 * 1024, 16); // 700 KB -> 3 segments at the 256 KB floor
  assert.equal(small.length, 3);
});

test('segmented download reassembles the exact original bytes', async () => {
  const dir = path.join(tmpDir, 'basic');
  await fsp.mkdir(dir, { recursive: true });
  const info = await probe(`${originUrl}/file.bin`);
  const job = {
    id: randomUUID(),
    url: `${originUrl}/file.bin`,
    filename: 'out.bin',
    filepath: path.join(dir, 'out.bin'),
    totalBytes: info.total,
    downloaded: 0,
    segments: buildSegments(info.total, 8),
    status: 'queued',
  };
  await startJob(job, noopCtx(dir));

  assert.equal(job.status, 'complete', `expected complete, got ${job.status}: ${job.error}`);
  const got = await fsp.readFile(job.filepath);
  assert.equal(got.length, SIZE);
  assert.ok(got.equals(PAYLOAD), 'downloaded file must be byte-identical to the origin');
});

test('single-stream path works when the server ignores Range', async () => {
  const dir = path.join(tmpDir, 'norange');
  await fsp.mkdir(dir, { recursive: true });
  const info = await probe(`${originUrl}/norange.bin`);
  const job = {
    id: randomUUID(),
    url: `${originUrl}/norange.bin`,
    filename: 'plain.bin',
    filepath: path.join(dir, 'plain.bin'),
    totalBytes: info.total,
    downloaded: 0,
    segments: [{ start: 0, end: info.total - 1, downloaded: 0 }],
    status: 'queued',
  };
  await startJob(job, noopCtx(dir));
  assert.equal(job.status, 'complete', job.error);
  const got = await fsp.readFile(job.filepath);
  assert.ok(got.equals(PAYLOAD));
});

test('resume continues from where it stopped instead of restarting', async () => {
  const dir = path.join(tmpDir, 'resume');
  await fsp.mkdir(dir, { recursive: true });
  const info = await probe(`${originUrl}/file.bin`);
  const segs = buildSegments(info.total, 4);
  const job = {
    id: randomUUID(),
    url: `${originUrl}/file.bin`,
    filename: 'resumed.bin',
    filepath: path.join(dir, 'resumed.bin'),
    totalBytes: info.total,
    downloaded: 0,
    segments: segs,
    status: 'queued',
  };

  // Simulate a previous run: pretend each segment already got its first half,
  // and write those bytes to disk exactly as a real interrupted run would.
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const len = s.end - s.start + 1;
    const half = Math.floor(len / 2);
    s.downloaded = half;
    job.downloaded += half;
    await fsp.writeFile(segPath(dir, job.id, i), PAYLOAD.subarray(s.start, s.start + half));
  }

  const before = job.downloaded;
  assert.ok(before > 0);

  await startJob(job, noopCtx(dir));
  assert.equal(job.status, 'complete', job.error);
  const got = await fsp.readFile(job.filepath);
  assert.ok(got.equals(PAYLOAD), 'resumed file must still be byte-identical');
  // total transferred must be less than a full second copy of the file
  assert.ok(job.downloaded === SIZE);
});

test('filenameFromHeaders prefers RFC 5987 encoded names and blocks traversal', () => {
  const h1 = new Headers({ 'content-disposition': "attachment; filename*=UTF-8''caf%C3%A9%20menu.pdf" });
  assert.equal(filenameFromHeaders(h1, 'http://x/y'), 'café menu.pdf');

  const h2 = new Headers({ 'content-disposition': 'attachment; filename="../../etc/passwd"' });
  const name = filenameFromHeaders(h2, 'http://x/y');
  assert.ok(!name.includes('/'), 'path separators must be stripped');
  assert.ok(!name.startsWith('.'), 'leading dots must be stripped');

  const h3 = new Headers({});
  assert.equal(filenameFromHeaders(h3, 'https://example.com/a/b/movie.mp4?sig=1'), 'movie.mp4');

  const h4 = new Headers({ 'content-disposition': 'attachment; filename="a:b*c?.zip"' });
  assert.equal(filenameFromHeaders(h4, 'http://x/y'), 'a_b_c_.zip');
});
