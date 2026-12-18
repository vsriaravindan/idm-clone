// Drive Chromium over CDP to test the extension for real:
// 1. open a page with a video, let it load
// 2. query the extension's service worker for detected media
// 3. screenshot the popup
import http from 'node:http';

const PORT = 9223;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJSON = (path, method = 'GET') =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path, method }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end();
  });

class CDP {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res);
      this.ws.addEventListener('error', rej);
    });
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); }
    });
  }
  send(method, params = {}) {
    return new Promise((resolve) => {
      const id = ++this.id;
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
    return r.result?.result?.value;
  }
  close() { try { this.ws.close(); } catch {} }
}

const EXT_ID = process.argv[2];
if (!EXT_ID) { console.error('usage: test-extension.mjs <extId>'); process.exit(1); }

(async () => {
  // 1. open the test page in a new tab
  const pageTarget = await getJSON('/json/new?http://127.0.0.1:8792/index.html', 'PUT');
  // fallback for CDP versions where /json/new needs PUT
  let target = pageTarget;
  if (!target || !target.webSocketDebuggerUrl) {
    const list = await getJSON('/json/list');
    target = list.find((t) => t.type === 'page');
  }
  const page = new CDP(target.webSocketDebuggerUrl);
  await page.connect();
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  await page.send('Page.navigate', { url: 'http://127.0.0.1:8792/index.html' });
  await sleep(3500);
  // Play the video a moment so the request is made
  try { await page.eval(`(() => { const v = document.querySelector('video'); if (v) { v.muted = true; v.play().catch(()=>{}); } return true; })()`); } catch {}
  await sleep(2500);

  // 2. find the extension service worker target
  const targets = await getJSON('/json/list');
  const sw = targets.find((t) => t.type === 'service_worker' && t.url.includes(EXT_ID));
  if (!sw) { console.error('extension service worker not found'); process.exit(2); }
  const bg = new CDP(sw.webSocketDebuggerUrl);
  await bg.connect();
  await bg.send('Runtime.enable');

  // 3. Read the service worker's per-tab state directly from its global scope.
  const res = await bg.eval(`(async () => {
    const out = [];
    for (const [tabId, bucket] of perTab.entries()) {
      const items = [...bucket.values()].map(i => ({name: i.name, kind: i.kind, url: i.url}));
      if (items.length) out.push({ tabId, items });
    }
    return JSON.stringify(out);
  })()`);
  console.log('DETECTED:', res);

  // 4. The extension's own fetch path to the local server (what the popup button uses).
  const serverCheck = await bg.eval(`(async () => {
    const r = await fetch('http://localhost:8770/api/stats');
    return JSON.stringify({ ok: r.ok, stats: await r.json() });
  })()`);
  console.log('SERVER CHECK:', serverCheck);

  page.close();
  bg.close();
})();
