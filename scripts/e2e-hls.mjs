// Same as e2e-popup but exercises the HLS download button (ffmpeg path).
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
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
    return r.result?.result?.value;
  }
  close() { try { this.ws.close(); } catch {} }
}

(async () => {
  // open the page that fetches the m3u8
  await req('/json/new?http://127.0.0.1:8792/index.html', 'PUT');
  await sleep(3500);

  const targets = await req('/json/list');
  const page = targets.find((t) => t.type === 'page' && t.url.includes('127.0.0.1:8792'));
  if (!page) { console.error('no page'); process.exit(1); }
  await req('/json/activate/' + page.id);
  await sleep(500);

  const sw = targets.find((t) => t.type === 'service_worker' && t.url.includes(EXT_ID));
  const bg = new CDP(sw.webSocketDebuggerUrl);
  await bg.connect();
  await bg.send('Runtime.enable');
  console.log('openPopup:', await bg.eval(`(async () => { try { await chrome.action.openPopup(); return 'opened'; } catch (e) { return 'ERR: ' + e.message; } })()`));
  await sleep(1500);

  const t2 = await req('/json/list');
  const popup = t2.find((t) => t.url.includes(EXT_ID) && t.url.includes('popup.html'));
  if (!popup) { console.error('no popup'); console.log(t2.map(t=>t.type+' '+t.url.slice(0,70))); process.exit(2); }
  const pp = new CDP(popup.webSocketDebuggerUrl);
  await pp.connect();
  await pp.send('Page.enable');
  await pp.send('Runtime.enable');
  await pp.send('Emulation.setDeviceMetricsOverride', { width: 380, height: 560, deviceScaleFactor: 1, mobile: false });
  await sleep(1500);

  const items = await pp.eval(`JSON.stringify([...document.querySelectorAll('.item')].map(el => ({
    name: el.querySelector('.item-name')?.textContent,
    kind: el.querySelector('.item-kind')?.textContent,
  })))`);
  console.log('POPUP ITEMS:', items);

  const shot = await pp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('/home/ubuntu/projects/idm-clone/shot-extension-hls.png', Buffer.from(shot.result.data, 'base64'));

  // find the hls item's button and click it
  const clicked = await pp.eval(`(() => {
    const rows = [...document.querySelectorAll('.item')];
    const hls = rows.find(r => /HLS/i.test(r.querySelector('.item-kind')?.textContent || ''));
    if (!hls) return 'no hls item';
    const b = hls.querySelector('button[data-add]');
    b.click();
    return 'clicked ' + b.dataset.add;
  })()`);
  console.log('click:', clicked);
  await sleep(6000);
  const toast = await pp.eval(`document.querySelector('#toast')?.textContent`);
  console.log('toast:', toast);

  const after = await (await fetch('http://localhost:8770/api/downloads')).json();
  const newest = after.downloads[0];
  console.log('newest:', newest.filename, newest.status, 'kind=', newest.kind, 'size=', newest.totalBytes, 'err=', newest.error);

  pp.close();
  bg.close();
})();
