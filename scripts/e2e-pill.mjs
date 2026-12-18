// Prove the in-page "Download this video" pill end-to-end in a real Chromium
// with the unpacked extension loaded:
//   1. open a page with a <video> that loaded an MP4 + fetched an HLS master
//   2. the content script shows the pill over the video
//   3. click the pill -> panel lists the real qualities (HLS variants + MP4)
//   4. click a quality -> the job reaches the server -> file completes
// Usage: node scripts/e2e-pill.mjs <extension-id> [pageUrl] [rowMatch]
// Chrome must be running with --load-extension=$PWD/extension --remote-debugging-port=9223
import http from 'node:http';
import fs from 'node:fs';

const PORT = 9223;
const EXT_ID = process.argv[2];
const PAGE = process.argv[3] || 'http://127.0.0.1:8792/index.html';
const ROW_MATCH = process.argv[4] || '';
const SERVER = process.env.SERVER || 'http://localhost:8770';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const req = (path, method = 'GET') =>
  new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path, method }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(b); } });
    });
    r.on('error', reject);
    r.end();
  });

class CDP {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => { this.ws.addEventListener('open', res); this.ws.addEventListener('error', rej); });
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { this.pending.get(m.id)(m); this.pending.delete(m.id); }
    });
  }
  send(method, params = {}) { return new Promise((resolve) => { const id = ++this.id; this.pending.set(id, resolve); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 500));
    return r.result?.result?.value;
  }
  close() { try { this.ws.close(); } catch {} }
}

(async () => {
  // close stale pages first so the fixture page is the only tab
  let list = await req('/json/list');
  for (const t of list) if (t.type === 'page') { try { await req('/json/close/' + t.id); } catch {} }

  const tab = await req('/json/new?' + encodeURIComponent(PAGE), 'PUT');
  await sleep(4500);
  list = await req('/json/list');
  const pageT = list.find((t) => t.type === 'page' && t.url.startsWith(PAGE.split('#')[0].slice(0, 30))) || list.find((t) => t.type === 'page');
  await req('/json/activate/' + pageT.id);
  await sleep(800);
  const page = new CDP(pageT.webSocketDebuggerUrl);
  await page.connect();
  await page.send('Runtime.enable');

  // Let the player load/play so the network watcher sees the media
  await page.eval(`(() => { const v = document.querySelector('video'); if (v) { v.muted = true; v.play().catch(()=>{}); } return !!v; })()`);
  await sleep(3500);

  const pillState = await page.eval(`JSON.stringify((() => {
    const p = document.getElementById('idm-video-pill');
    if (!p) return { exists: false };
    const r = p.getBoundingClientRect();
    return { exists: true, shown: p.classList.contains('show'), text: p.textContent.trim(), rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], display: getComputedStyle(p).display };
  })())`);
  console.log('PILL:', pillState);
  const shot1 = await page.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('/home/ubuntu/projects/idm-clone/shot-pill-page.png', Buffer.from(shot1.result.data, 'base64'));

  // Click the pill -> panel opens with a loading state, then rows.
  console.log('click pill:', await page.eval(`(() => { const p = document.getElementById('idm-video-pill'); if (!p) return 'no pill'; p.click(); return 'clicked'; })()`));
  await sleep(4500);
  const panelState = await page.eval(`JSON.stringify((() => {
    const el = document.getElementById('idm-video-panel');
    if (!el) return { exists: false };
    return {
      exists: true,
      title: el.querySelector('.idm-title')?.textContent,
      sub: el.querySelector('.idm-sub')?.textContent,
      rows: [...el.querySelectorAll('.idm-row')].map(b => ({
        q: b.querySelector('.idm-row-q')?.textContent,
        meta: b.querySelector('.idm-row-meta')?.textContent,
        tag: b.querySelector('.idm-tag')?.textContent,
        attrs: [...b.attributes].filter(a => a.name.startsWith('data-')).map(a => a.name + '=' + a.value.slice(0, 60)),
      })),
      err: el.querySelector('.idm-err')?.textContent || null,
      note: el.querySelector('.idm-note')?.textContent || null,
      spin: el.querySelector('.idm-spin')?.textContent || null,
    };
  })())`);
  console.log('PANEL:', panelState);
  const shot2 = await page.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('/home/ubuntu/projects/idm-clone/shot-pill-panel.png', Buffer.from(shot2.result.data, 'base64'));

  // Click the requested row (or the first one).
  const before = await (await fetch(`${SERVER}/api/downloads`)).json();
  const clicked = await page.eval(`(() => {
    const rows = [...document.querySelectorAll('#idm-video-panel .idm-row')];
    const want = ${JSON.stringify(ROW_MATCH)};
    const b = want ? rows.find(r => (r.querySelector('.idm-row-q')?.textContent || '').includes(want)) : rows[0];
    if (!b) return 'no matching row';
    const label = b.querySelector('.idm-row-q')?.textContent;
    b.click();
    return 'clicked ' + label;
  })()`);
  console.log('ROW CLICK:', clicked);
  await sleep(6000);
  const after = await (await fetch(`${SERVER}/api/downloads`)).json();
  console.log('downloads before/after:', before.downloads.length, after.downloads.length);
  const newest = after.downloads[0];
  console.log('NEWEST:', JSON.stringify({ filename: newest?.filename, status: newest?.status, size: newest?.totalBytes, dur: newest?.duration, kind: newest?.kind, url: (newest?.url || '').slice(0, 90), error: newest?.error }));
  const doneMsg = await page.eval(`document.querySelector('#idm-video-panel .idm-done')?.textContent || document.querySelector('#idm-video-panel .idm-err')?.textContent || ''`);
  console.log('PANEL AFTER CLICK:', doneMsg);
  const shot3 = await page.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('/home/ubuntu/projects/idm-clone/shot-pill-added.png', Buffer.from(shot3.result.data, 'base64'));

  console.log('EXT ID:', EXT_ID);
  page.close();
})();
