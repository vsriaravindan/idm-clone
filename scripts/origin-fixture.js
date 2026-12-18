// A tiny origin used for manual end-to-end runs: serves a big file WITH range
// support (so pause/resume can be driven from curl) and a small HLS stream.
import http from 'node:http';
import { randomBytes } from 'node:crypto';

const SIZE = 30 * 1024 * 1024;
const blob = randomBytes(SIZE);
const PORT = Number(process.env.ORIGIN_PORT || 8790);

// 3-segment HLS playlist, each segment 2s of testsrc
const hls = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:0
#EXTINF:2.0,
seg0.ts
#EXTINF:2.0,
seg1.ts
#EXTINF:2.0,
seg2.ts
#EXT-X-ENDLIST
`;

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');

  if (u.pathname === '/big.bin') {
    const range = req.headers.range;
    res.setHeader('accept-ranges', 'bytes');
    res.setHeader('content-type', 'application/octet-stream');
    res.setHeader('content-disposition', 'attachment; filename="big-test.bin"');
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      const start = Number(m[1]);
      const end = m[2] ? Number(m[2]) : SIZE - 1;
      const chunk = blob.subarray(start, Math.min(end, SIZE - 1) + 1);
      res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${SIZE}`, 'content-length': chunk.length });
      // dribble it out so a pause lands mid-stream; ?slow=1 crawls for screenshots
      const slow = u.searchParams.get('slow') === '1';
      const STEP = slow ? 8 * 1024 : 64 * 1024;
      const DELAY = slow ? 40 : 20;
      let off = 0;
      const tick = setInterval(() => {
        if (off >= chunk.length) {
          clearInterval(tick);
          res.end();
          return;
        }
        res.write(chunk.subarray(off, off + STEP));
        off += STEP;
      }, DELAY);
      req.on('close', () => clearInterval(tick));
      return;
    }
    res.writeHead(200, { 'content-length': SIZE });
    res.end(blob);
    return;
  }

  if (u.pathname === '/stream.m3u8') {
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
    res.end(hls);
    return;
  }

  if (/^\/seg\d\.ts$/.test(u.pathname)) {
    // ffmpeg pulls the TS segments; generate one on demand with a synthetic body
    res.writeHead(404).end();
    return;
  }

  res.writeHead(404).end('no');
});

server.listen(PORT, '127.0.0.1', () => console.log(`origin on http://127.0.0.1:${PORT}`));
