// Open the extension's real popup on the video tab, screenshot it, and click
// the Download button to prove the whole path works.
import http from 'node:http';
import fs from 'node:fs';

const PORT = 9223;
const EXT_ID = process.argv[2];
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
  send(method, params = {}) {
    return new Promise((resolve) => { const id = ++this.id; this.pending.set(id, resolve); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 500));
    return r.result?.result?.value;
  }
  close() { try { this.ws.close(); } catch {} }
}

(async () => {
  // 1. Make sure the video page is the active tab in its window.
  let targets = await req('/json/list');
  const videoTab = targets.find((t) => t.type === 'page' && t.url.includes('127.0.0.1:8792'));
  const blank = targets.find((t) => t.type === 'page' && t.url === 'about:blank');
  if (blank) { try { await req('/json/close/' + blank.id); } catch {} }
  if (!videoTab) { console.error('no video tab'); process.exit(1); }
  await req('/json/activate/' + videoTab.id);
  await sleep(500);

  // 2. Open the popup from the service worker (same as clicking the toolbar icon).
  const sw = targets.find((t) => t.type === 'service_worker' && t.url.includes(EXT_ID));
  const bg = new CDP(sw.webSocketDebuggerUrl);
  await bg.connect();
  await bg.send('Runtime.enable');
  const openRes = await bg.eval(`(async () => {
    try {
      await chrome.action.openPopup();
      return 'opened';
    } catch (e) { return 'ERR: ' + e.message; }
  })()`);
  console.log('openPopup:', openRes);
  await sleep(1500);

  // 3. Find the popup target.
  targets = await req('/json/list');
  const popup = targets.find((t) => t.url.includes(EXT_ID) && t.url.includes('popup.html'));
  if (!popup) {
    console.log('popup not found as target; targets:', targets.map((t) => t.type + ' ' + t.url.slice(0, 70)));
    bg.close();
    process.exit(2);
  }
  const pp = new CDP(popup.webSocketDebuggerUrl);
  await pp.connect();
  await pp.send('Page.enable');
  await pp.send('Runtime.enable');
  await pp.send('Emulation.setDeviceMetricsOverride', { width: 380, height: 560, deviceScaleFactor: 1, mobile: false });
  await sleep(1500);

  const info = await pp.eval(`JSON.stringify({
    heading: document.querySelector('#pageHost')?.textContent,
    server: document.querySelector('#serverText')?.textContent,
    items: [...document.querySelectorAll('.item')].map(el => ({
      name: el.querySelector('.item-name')?.textContent,
      kind: el.querySelector('.item-kind')?.textContent,
      btn: el.querySelector('button')?.textContent,
    })),
    listText: document.querySelector('#list')?.innerText.slice(0, 200),
    ytHidden: document.querySelector('#ytSection')?.hidden,
  })`);
  console.log('POPUP STATE:', info);

  const shot = await pp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('/home/ubuntu/projects/idm-clone/shot-extension-popup.png', Buffer.from(shot.result.data, 'base64'));
  console.log('screenshot saved');

  // 4. Click the Download button and verify the server received it.
  const before = await (await fetch('http://localhost:8770/api/downloads')).json();
  const clicked = await pp.eval(`(() => {
    const b = document.querySelector('button[data-add]');
    if (!b) return 'no button';
    b.click();
    return 'clicked ' + b.dataset.add;
  })()`);
  console.log('click:', clicked);
  await sleep(2500);
  const after = await (await fetch('http://localhost:8770/api/downloads')).json();
  console.log('downloads before/after:', before.downloads.length, after.downloads.length);
  const newest = after.downloads[0];
  console.log('newest:', newest.filename, newest.status, newest.url);
  const toast = await pp.eval(`document.querySelector('#toast')?.textContent`);
  console.log('toast:', toast);

  pp.close();
  bg.close();
})();
