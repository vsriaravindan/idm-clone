// Verify the Firefox (MV2) build in a real Firefox over WebDriver BiDi.
//
// What this proves:
//   1. Firefox accepts the packaged .xpi as a temporary add-on.
//   2. On a page with an MP4 and an HLS playlist, the background page detects
//      both (webRequest -> per-tab bucket) — read back over runtime messaging.
//   3. A detected item sent through the same addToIdm message the popup uses
//      reaches the local server and downloads for real.
//   4. The popup HTML itself renders (embedded as an extension-origin frame
//      for a screenshot).
//
// What this cannot prove here: Firefox's WebDriver BiDi refuses to navigate a
// tab to a moz-extension:// URL, so the toolbar popup cannot be opened by
// automation. The real popup UI + Download click is verified in Chrome
// (scripts/e2e-popup.mjs) against identical popup.js/background.js.
import fs from 'node:fs';
import path from 'node:path';

const host = '127.0.0.1';
const port = 9333;
const xpi = process.argv[2] || '/home/ubuntu/projects/idm-clone/dist/idm-clone-extension-firefox.xpi';
const profile = process.argv[3] || '/tmp/ffprofile-e2e';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Bidi {
  constructor(port) {
    this.port = port;
    this.id = 0;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(`ws://${host}:${this.port}/session`);
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res);
      this.ws.addEventListener('error', rej);
    });
    this.ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        this.pending.get(m.id)(m);
        this.pending.delete(m.id);
      }
    });
  }
  send(method, params = {}) {
    return new Promise((resolve) => {
      const id = ++this.id;
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch {} }
}

(async () => {
  const bidi = new Bidi(port);
  await bidi.connect();
  const sess = await bidi.send('session.new', { capabilities: {} });
  console.log('SESSION:', JSON.stringify(sess.result ? 'new' : sess.error).slice(0, 120));

  const inst = await bidi.send('webExtension.install', {
    extensionData: { type: 'archivePath', path: xpi },
  });
  console.log('INSTALL:', JSON.stringify(inst.result || inst.error));

  const ctx = await bidi.send('browsingContext.create', { type: 'tab' });
  const context = ctx.result.context;
  await bidi.send('browsingContext.navigate', {
    context,
    url: 'http://127.0.0.1:8792/index.html',
    wait: 'complete',
  });
  await sleep(3500);

  let uuid = null;
  try {
    const prefs = fs.readFileSync(path.join(profile, 'prefs.js'), 'utf8');
    const m = /extensions\.webextensions\.uuids", "(.*?)"\);/s.exec(prefs);
    if (m) {
      const inner = m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      uuid = JSON.parse(inner)['idm-clone-video-detector@local'] || null;
    }
  } catch (e) { console.log('prefs read err', e.message); }
  console.log('UUID:', uuid);

  const evalInCtx = async (ctxId, expression) => {
    const r = await bidi.send('script.evaluate', {
      target: { context: ctxId },
      expression,
      awaitPromise: true,
      resultOwnership: 'none',
    });
    if (r.error) return 'ERR ' + JSON.stringify(r.error).slice(0, 200);
    return r.result?.result?.value;
  };

  if (!uuid) { bidi.close(); return; }

  // Embed popup.html as an extension-origin frame (renders popup UI + gives
  // chrome.runtime messaging, though Firefox strips chrome.tabs in frames).
  await evalInCtx(context, `(() => {
    const f = document.createElement('iframe');
    f.id = 'popup-frame';
    f.style.cssText = 'width:380px;height:560px;border:0;position:fixed;top:0;left:0;z-index:99999;background:#0f1420';
    f.src = ${JSON.stringify(`moz-extension://${uuid}/popup.html`)};
    document.body.appendChild(f);
    return 'added';
  })()`);
  await sleep(2500);
  const tree = await bidi.send('browsingContext.getTree', { root: context, maxDepth: 2 });
  const all = [];
  const walk = (c) => { all.push(c); (c.children || []).forEach(walk); };
  (tree.result?.contexts || []).forEach(walk);
  const popupCtx = all.find((c) => (c.url || '').startsWith('moz-extension://'))?.context;
  console.log('POPUP FRAME:', popupCtx || 'NOT FOUND');

  if (popupCtx) {
    // 2. Background detection, read over the extension's own messaging.
    const detected = await evalInCtx(popupCtx, `(async () => {
      const res = await new Promise((resolve) => chrome.runtime.sendMessage({ type: 'getAllDetected' }, resolve));
      return JSON.stringify(res);
    })()`);
    console.log('BG DETECTION:', detected);

    // 3. Send the detected MP4 through the popup's own addToIdm message.
    let first = null;
    try {
      const parsed = JSON.parse(detected);
      for (const t of parsed.tabs || []) {
        for (const it of t.items || []) if (!first && it.kind === 'file') first = it;
      }
    } catch {}
    if (first) {
      const before = await (await fetch('http://localhost:8770/api/downloads')).json();
      const sent = await evalInCtx(popupCtx, `(async () => {
        const res = await new Promise((resolve) =>
          chrome.runtime.sendMessage({ type: 'addToIdm', payload: ${JSON.stringify({ url: first.url, filename: first.name }) } }, resolve));
        return JSON.stringify({ ok: res && res.ok, status: res && res.status });
      })()`);
      console.log('SEND:', sent);
      await sleep(2500);
      const after = await (await fetch('http://localhost:8770/api/downloads')).json();
      console.log('downloads before/after:', before.downloads.length, after.downloads.length);
      const newest = after.downloads[0];
      console.log('newest:', newest?.filename, '|', newest?.status, '|', newest?.downloaded, 'bytes');
    }

    // 4. Popup UI render + screenshot.
    console.log('POPUP HEAD:', await evalInCtx(popupCtx, `document.querySelector('h1')?.textContent`));
    console.log('SERVER TEXT:', await evalInCtx(popupCtx, `document.querySelector('#serverText')?.textContent`));
    const shot = await bidi.send('browsingContext.captureScreenshot', { context });
    if (shot.result?.data) {
      fs.writeFileSync('/home/ubuntu/projects/idm-clone/shot-firefox-popup.png', Buffer.from(shot.result.data, 'base64'));
      console.log('firefox screenshot saved');
    }
  }

  bidi.close();
})();
