// Regression: many parallel segmented downloads must never crash the process.
// Node 24's bundled undici asserts `!this.paused` in Parser.finish when a
// response stream is paused by backpressure and the socket ends; the old
// Readable.fromWeb + pipeline path hit that on concurrent downloads and the
// whole server died. The downloader now reads the response with a plain
// reader loop that never pauses the socket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { probe, buildSegments, startJob } from '../src/downloader.js';

const SIZE = 3 * 1024 * 1024;
const PAYLOAD = Buffer.alloc(SIZE);
for (let i = 0; i < SIZE; i++) PAYLOAD[i] = (i * 31) % 251;

let server, base, tmp;

test.before(async () => {
  server = http.createServer((req, res) => {
    let start = 0, end = SIZE - 1;
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (m) { start = Number(m[1]); end = m[2] ? Number(m[2]) : SIZE - 1; }
    const chunk = PAYLOAD.subarray(start, end + 1);
    res.writeHead(m ? 206 : 200, {
      'content-length': chunk.length,
      'content-type': 'video/mp4',
      'accept-ranges': 'bytes',
      ...(m ? { 'content-range': `bytes ${start}-${end}/${SIZE}` } : {}),
    });
    // Write in small chunks with a socket that ends quickly: this is what
    // leaves a backpressured response paused when the FIN arrives.
    let off = 0;
    const STEP = 16 * 1024;
    const pump = () => {
      while (off < chunk.length) {
        const ok = res.write(chunk.subarray(off, off + STEP));
        off += STEP;
        if (!ok) { res.once('drain', pump); return; }
      }
      res.end();
    };
    pump();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'idm-crash-'));
});

test.after(async () => {
  await new Promise((r) => server.close(r));
  await fsp.rm(tmp, { recursive: true, force: true });
});

test('six concurrent segmented downloads complete byte-identical without crashing', async () => {
  const infos = await Promise.all(Array.from({ length: 6 }, () => probe(`${base}/video.mp4`)));
  assert.equal(infos[0].total, SIZE);
  const jobs = infos.map((info, k) => ({
    id: randomUUID(),
    url: `${base}/video.mp4`,
    filename: `c${k}.mp4`,
    filepath: path.join(tmp, `c${k}.mp4`),
    totalBytes: info.total,
    downloaded: 0,
    segments: buildSegments(info.total, 8),
    status: 'queued',
  }));
  await Promise.all(
    jobs.map((job) => startJob(job, { partsDir: tmp, persist: () => {}, emit: () => {} })),
  );
  for (const j of jobs) {
    assert.equal(j.status, 'complete', j.error || '');
    const got = await fsp.readFile(j.filepath);
    assert.ok(got.equals(PAYLOAD), 'bytes must match the origin');
  }
});
