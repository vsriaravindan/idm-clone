// Pause/resume at the engine level: a deliberately slow origin so the pause
// lands mid-flight deterministically instead of racing curl.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { probe, buildSegments, startJob, pauseJob } from '../src/downloader.js';

const SIZE = 8 * 1024 * 1024;
const PAYLOAD = Buffer.alloc(SIZE);
for (let i = 0; i < SIZE; i++) PAYLOAD[i] = (i * 7) % 253;

let server;
let base;
let tmp;
let concurrent = 0;
let maxConcurrent = 0;

test.before(async () => {
  server = http.createServer((req, res) => {
    const range = req.headers.range;
    res.setHeader('accept-ranges', 'bytes');
    res.setHeader('content-type', 'application/octet-stream');
    res.setHeader('content-disposition', 'attachment; filename="slow.bin"');
    let start = 0;
    let end = SIZE - 1;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      start = Number(m[1]);
      end = m[2] ? Number(m[2]) : SIZE - 1;
    }
    const chunk = PAYLOAD.subarray(start, end + 1);
    res.writeHead(range ? 206 : 200, {
      'content-length': chunk.length,
      ...(range ? { 'content-range': `bytes ${start}-${end}/${SIZE}` } : {}),
    });
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    // dribble 32 KB every 25ms -> ~1.2 MB/s per connection, slow enough to pause
    let off = 0;
    const tick = setInterval(() => {
      if (off >= chunk.length) {
        clearInterval(tick);
        concurrent--;
        res.end();
        return;
      }
      res.write(chunk.subarray(off, off + 32 * 1024));
      off += 32 * 1024;
    }, 25);
    req.on('close', () => {
      clearInterval(tick);
      if (off < chunk.length) concurrent--;
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'idm-pause-'));
});

test.after(async () => {
  await new Promise((r) => server.close(r));
  await fsp.rm(tmp, { recursive: true, force: true });
});

const ctxFor = (dir) => ({ partsDir: dir, persist: () => {}, emit: () => {}, onBytes: () => {} });

test('pause stops the transfer, resume finishes it with identical bytes', async () => {
  const dir = path.join(tmp, 'run');
  await fsp.mkdir(dir, { recursive: true });
  const info = await probe(`${base}/slow.bin`);
  assert.equal(info.total, SIZE);
  assert.equal(info.ranged, true);

  const job = {
    id: randomUUID(),
    url: `${base}/slow.bin`,
    filename: 'slow.bin',
    filepath: path.join(dir, 'slow.bin'),
    totalBytes: SIZE,
    downloaded: 0,
    segments: buildSegments(SIZE, 4),
    status: 'queued',
  };

  const running = startJob(job, ctxFor(dir));
  // let it actually move bytes, then pause
  await new Promise((r) => setTimeout(r, 400));
  const pausedAt = job.downloaded;
  assert.ok(pausedAt > 0, 'download should have made progress before the pause');
  assert.ok(pausedAt < SIZE, 'download must not already be finished when we pause');

  pauseJob(job.id);
  await running;

  assert.equal(job.status, 'paused', `expected paused, got ${job.status} (${job.error || 'no error'})`);
  const afterPause = job.downloaded;
  assert.ok(afterPause < SIZE, 'paused download must be incomplete');

  // Nothing may keep flowing after the pause returns.
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(job.downloaded, afterPause, 'no bytes may arrive after pause resolves');

  // Resume: fresh startJob on the same job object, as the API does.
  job.status = 'queued';
  await startJob(job, ctxFor(dir));
  assert.equal(job.status, 'complete', job.error);
  const got = await fsp.readFile(job.filepath);
  assert.equal(got.length, SIZE);
  assert.ok(got.equals(PAYLOAD), 'resumed file must be byte-identical to the origin');
});

test('segments actually open parallel connections', async () => {
  const dir = path.join(tmp, 'parallel');
  await fsp.mkdir(dir, { recursive: true });
  maxConcurrent = 0;
  const job = {
    id: randomUUID(),
    url: `${base}/slow.bin`,
    filename: 'p.bin',
    filepath: path.join(dir, 'p.bin'),
    totalBytes: SIZE,
    downloaded: 0,
    segments: buildSegments(SIZE, 6),
    status: 'queued',
  };
  await startJob(job, ctxFor(dir));
  assert.equal(job.status, 'complete', job.error);
  assert.ok(maxConcurrent >= 3, `expected several concurrent connections, saw ${maxConcurrent}`);
});
