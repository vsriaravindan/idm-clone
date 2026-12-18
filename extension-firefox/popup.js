// Popup logic: show media detected for the active tab and send to the server.
const $ = (s) => document.querySelector(s);
let currentTab = null;
let currentItems = [];

const ICONS = {
  file: '<path d="M4 6h11a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Z"/><path d="m16 10 4-2v8l-4-2"/>',
  hls: '<path d="M4 6h11a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Z"/><path d="m16 10 4-2v8l-4-2"/>',
  audio: '<path d="M9 17V5l10-2v12"/><circle cx="7" cy="17" r="2"/><circle cx="17" cy="15" r="2"/>',
  dash: '<path d="M4 6h11a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Z"/><path d="m16 10 4-2v8l-4-2"/>',
};
const KIND_LABEL = { file: 'Video file', hls: 'HLS stream', audio: 'Audio', dash: 'DASH' };

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (isErr ? ' err' : '');
  if (msg) setTimeout(() => { if (t.textContent === msg) t.textContent = ''; }, 4000);
}

async function send(message) {
  return await new Promise((resolve) => chrome.runtime.sendMessage(message, resolve));
}

// Firefox's chrome.tabs.query is callback-only while Chrome returns a promise;
// callback form works in both.
function tabsQuery(query) {
  return new Promise((resolve) => chrome.tabs.query(query, resolve));
}

function isYouTube(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return /(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(h);
  } catch { return false; }
}

function renderList(items) {
  const list = $('#list');
  const empty = $('#empty');
  currentItems = items;
  if (!items.length) {
    list.innerHTML = '';
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  list.innerHTML = items.map((it) => `
    <div class="item">
      <div class="item-icon"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${ICONS[it.kind] || ICONS.file}</svg></div>
      <div class="item-meta">
        <div class="item-name" title="${esc(it.url)}">${esc(it.name)}</div>
        <span class="item-kind k-${it.kind}">${KIND_LABEL[it.kind] || it.kind}</span>
        <span class="hint" style="margin-left:6px">${esc(it.host)}</span>
      </div>
      <div class="item-actions">
        <button class="primary mini" data-add="${esc(it.key)}">Download</button>
      </div>
    </div>
  `).join('');
}

list().addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button[data-add]');
  if (!btn) return;
  const item = currentItems.find((i) => i.key === btn.dataset.add);
  if (!item) return;
  btn.disabled = true;
  toast('Sending to Download Manager…');
  let payload;
  if (item.kind === 'hls' || item.kind === 'dash') {
    payload = { url: item.url, video: true };
  } else {
    payload = { url: item.url, filename: item.name };
  }
  const res = await send({ type: 'addToIdm', payload });
  if (res && res.ok) {
    toast('Added: ' + (res.data?.download?.filename || item.name));
  } else {
    toast('Failed: ' + (res?.data?.error || res?.error || 'server unreachable'), true);
  }
  btn.disabled = false;
});

function list() { return document.getElementById('list'); }

async function checkServer() {
  const res = await send({ type: 'checkServer' });
  const dot = $('#dot');
  const text = $('#serverText');
  const sub = $('#serverSub');
  if (res && res.ok) {
    dot.className = 'dot up';
    text.textContent = 'Manager running';
    const a = res.stats?.active || 0;
    sub.textContent = a ? `${a} downloading` : 'localhost:8770';
  } else {
    dot.className = 'dot down';
    text.textContent = 'Manager offline';
    sub.textContent = 'start the server';
    text.title = 'Start it with ./scripts/server.sh start';
  }
}

function renderYouTube(tab) {
  const sec = $('#ytSection');
  if (isYouTube(tab.url)) {
    sec.hidden = false;
    $('#ytUrl').textContent = tab.url;
    $('#ytHint').textContent = 'yt-dlp resolves the best MP4 with audio. The server needs browser cookies if YouTube asks to confirm you are not a bot.';
  } else {
    sec.hidden = true;
  }
}

async function loadTab() {
  const [tab] = await tabsQuery({ active: true, currentWindow: true });
  currentTab = tab;
  try {
    const u = new URL(tab.url);
    $('#pageHost').textContent = u.hostname + (u.pathname !== '/' ? u.pathname.slice(0, 28) : '');
  } catch {
    $('#pageHost').textContent = tab?.url || '';
  }
  renderYouTube(tab);
  const res = await send({ type: 'getForTab', tabId: tab.id });
  renderList(res?.items || []);
}

$('#refresh').addEventListener('click', async () => {
  if (!currentTab) return;
  const res = await send({ type: 'getForTab', tabId: currentTab.id });
  renderList(res?.items || []);
  toast('Rescanned');
});

async function ytDownload(audioOnly) {
  if (!currentTab) return;
  const btn = audioOnly ? $('#ytAudio') : $('#ytDownload');
  btn.disabled = true;
  toast('Asking server to resolve…');
  const res = await send({
    type: 'addToIdm',
    payload: { url: currentTab.url, audioOnly },
  });
  if (res && res.ok) {
    toast('Queued: ' + (res.data?.download?.filename || 'video'));
  } else {
    toast('Failed: ' + (res?.data?.error || res?.error || 'server unreachable'), true);
  }
  btn.disabled = false;
}

$('#ytDownload').addEventListener('click', () => ytDownload(false));
$('#ytAudio').addEventListener('click', () => ytDownload(true));

(async () => {
  await checkServer();
  await loadTab();
})();
