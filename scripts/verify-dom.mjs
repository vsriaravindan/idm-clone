// Verify the rendered DOM over CDP: how many .seg blocks exist per row, and
// what fill width each one actually got. Node 24 has a global WebSocket.
import { spawn } from 'node:child_process';
import http from 'node:http';

const CHROME = process.env.CHROME || '/home/ubuntu/.hermes/tools/chromium-1254/chrome-linux64/chrome';
const PORT = 9333;
const url = process.argv[2] || 'http://localhost:8770/';

const child = spawn(
  CHROME,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${PORT}`,
    '--user-data-dir=/tmp/cdp-profile-' + Date.now(),
    'about:blank',
  ],
  { stdio: 'ignore' },
);

const getJSON = (path) =>
  new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => {
        try {
          resolve(JSON.parse(b));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  let targets;
  for (let i = 0; i < 40; i++) {
    try {
      targets = await getJSON('/json/list');
      if (targets.length) break;
    } catch {}
    await sleep(250);
  }
  const page = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));

  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const myId = ++id;
      pending.set(myId, resolve);
      ws.send(JSON.stringify({ id: myId, method, params }));
    });

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url });
  await sleep(3500); // let the page fetch the list over SSE

  const expr = `(() => {
    const rows = [...document.querySelectorAll('article.item')].map(a => ({
      name: a.querySelector('.name')?.textContent,
      badge: a.querySelector('.badge')?.textContent,
      progressText: a.querySelector('.row2 .grow')?.textContent?.trim(),
      segs: [...a.querySelectorAll('.bar .seg')].map(s => {
        const i = s.querySelector('i');
        return { styleWidth: i.style.width, rect: Math.round(i.getBoundingClientRect().width), track: Math.round(s.getBoundingClientRect().width) };
      })
    }));
    return JSON.stringify({ rows, segTotal: document.querySelectorAll('.bar .seg').length });
  })()`;

  const out = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
  const data = JSON.parse(out.result.result.value);

  console.log('total .seg nodes in DOM:', data.segTotal);
  for (const r of data.rows) {
    console.log(`\n${r.badge} — ${r.name}`);
    console.log(`  ${r.progressText}`);
    console.log(`  segments: ${r.segs.length}`);
    for (const [i, s] of r.segs.entries()) {
      console.log(`    #${i} width=${s.styleWidth} trackPx=${s.track} fillPx=${s.rect}`);
    }
  }
  ws.close();
} finally {
  child.kill('SIGKILL');
}
