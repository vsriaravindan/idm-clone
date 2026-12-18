// Open the dashboard over CDP, wait for the yt card to populate, check text,
// and save a screenshot.
import http from 'node:http';
import fs from 'node:fs';

const PORT = 9222; // separate debugging browser, not the extension one
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const req = (path, method = 'GET') =>
  new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path, method }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(b); } });
    });
    r.on('error', reject); r.end();
  });
class CDP {
  constructor(u) { this.u = u; this.id = 0; this.p = new Map(); }
  async connect() {
    this.ws = new WebSocket(this.u);
    await new Promise((a, b) => { this.ws.addEventListener('open', a); this.ws.addEventListener('error', b); });
    this.ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && this.p.has(m.id)) { this.p.get(m.id)(m); this.p.delete(m.id); } });
  }
  send(method, params = {}) { return new Promise((res) => { const id = ++this.id; this.p.set(id, res); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expression) { const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); return r.result?.result?.value; }
  close() { try { this.ws.close(); } catch {} }
}
(async () => {
  await req('/json/new?http://localhost:8770/', 'PUT');
  await sleep(3000);
  const targets = await req('/json/list');
  const page = targets.find((t) => t.type === 'page' && t.url.includes('8770'));
  const c = new CDP(page.webSocketDebuggerUrl);
  await c.connect();
  await c.send('Page.enable'); await c.send('Runtime.enable');
  await sleep(2500);
  const state = await c.eval(`JSON.stringify({
    pill: document.querySelector('#ytStatus')?.textContent,
    pillClass: document.querySelector('#ytStatus')?.className,
    hint: document.querySelector('#ytHint')?.textContent,
    labelLines: (() => { const l = document.querySelector('label[for=cookiesBrowser]'); return l ? Math.round(l.getBoundingClientRect().height / 16) : null; })(),
    selectWidth: document.querySelector('#cookiesBrowser')?.getBoundingClientRect().width,
  })`);
  console.log('STATE:', state);
  const shot = await c.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync('/home/ubuntu/projects/idm-clone/dashboard-yt.png', Buffer.from(shot.result.data, 'base64'));
  console.log('shot saved');
  c.close();
})();
