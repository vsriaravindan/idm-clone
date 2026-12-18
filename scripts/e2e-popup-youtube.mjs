// Verify the popup's YouTube card on a real YouTube tab (Chrome MV3 extension).
// Opens https://www.youtube.com/watch?v=..., opens the real popup, checks the
// YouTube section is shown with the video URL and both buttons, screenshots it.
import http from 'node:http';
import fs from 'node:fs';

const PORT = 9223;
const EXT_ID = process.argv[2];
const YT_URL = 'https://www.youtube.com/watch?v=aqz-KE-bpKQ';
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
  const ytTab = await req('/json/new?' + encodeURIComponent(YT_URL), 'PUT');
  const tabId = ytTab.id;
  console.log('opened yt tab:', tabId);
  await sleep(5000);

  // Close other pages so the youtube tab is the only/active one in its window.
  let targets = await req('/json/list');
  for (const t of targets) {
    if (t.type === 'page' && t.id !== tabId && !t.url.startsWith('chrome-extension://')) {
      try { await req('/json/close/' + t.id); } catch {}
    }
  }
  await req('/json/activate/' + tabId);
  await sleep(1200);

  targets = await req('/json/list');
  const sw = targets.find((t) => t.type === 'service_worker' && t.url.includes(EXT_ID));
  if (!sw) { console.error('no service worker'); process.exit(1); }
  const bg = new CDP(sw.webSocketDebuggerUrl);
  await bg.connect();
  await bg.send('Runtime.enable');
  const openRes = await bg.eval(`(async () => { try { await chrome.action.openPopup(); return 'opened'; } catch (e) { return 'ERR: ' + e.message; } })()`);
  console.log('openPopup:', openRes);
  await sleep(1500);

  targets = await req('/json/list');
  const popup = targets.find((t) => t.url.includes(EXT_ID) && t.url.includes('popup.html'));
  if (!popup) { console.error('popup not found'); process.exit(2); }
  const pp = new CDP(popup.webSocketDebuggerUrl);
  await pp.connect();
  await pp.send('Page.enable');
  await pp.send('Runtime.enable');
  await pp.send('Emulation.setDeviceMetricsOverride', { width: 380, height: 620, deviceScaleFactor: 1, mobile: false });
  await sleep(1500);

  console.log('POPUP STATE:', await pp.eval(`JSON.stringify({
    heading: document.querySelector('#pageHost')?.textContent,
    ytHidden: document.querySelector('#ytSection')?.hidden,
    ytUrl: document.querySelector('#ytUrl')?.textContent,
    ytButtons: [...document.querySelectorAll('#ytSection button')].map(b => b.textContent.trim()),
    server: document.querySelector('#serverText')?.textContent,
  })`));

  const shot = await pp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('/home/ubuntu/projects/idm-clone/shot-extension-youtube.png', Buffer.from(shot.result.data, 'base64'));
  console.log('screenshot saved');

  // Click "Download with video audio" and confirm the server accepted the job.
  const before = await (await fetch('http://localhost:8770/api/downloads')).json();
  console.log('click:', await pp.eval(`(() => { const b = document.querySelector('#ytDownload'); if (!b) return 'no button'; b.click(); return 'clicked'; })()`));
  await sleep(4000);
  const after = await (await fetch('http://localhost:8770/api/downloads')).json();
  console.log('downloads before/after:', before.downloads.length, after.downloads.length);
  const newest = after.downloads[0];
  console.log('newest:', newest.filename, '|', newest.status, '|', newest.url, '|', (newest.error || '').slice(0, 120));
  console.log('toast:', await pp.eval(`document.querySelector('#toast')?.textContent`));

  pp.close(); bg.close();
  try { await req('/json/close/' + tabId); } catch {}
})();
