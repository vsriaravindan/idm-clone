// UI logic: SSE-driven list, segmented progress bars, actions.
const $ = (sel) => document.querySelector(sel);

const state = {
  downloads: [],
  filter: 'all',
  lastRender: 0,
};

const listEl = $('#list');
const emptyEl = $('#empty');
const addForm = $('#addForm');
const addMsg = $('#addMsg');
const probeOut = $('#probeOut');

// ---------- formatting ----------
function bytes(n) {
  if (!n || n < 1) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / 1024 ** i;
  return `${v.toFixed(i === 0 ? 0 : v < 10 ? 2 : 1)} ${u[i]}`;
}
function speed(n) {
  return n > 0 ? `${bytes(n)}/s` : '—';
}
function eta(d) {
  if (!d.speedBps || !d.totalBytes) return '';
  const left = d.totalBytes - d.downloaded;
  if (left <= 0) return '';
  const s = Math.round(left / d.speedBps);
  if (s < 60) return `${s}s left`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s left`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m left`;
}
function pct(d) {
  if (!d.totalBytes) return 0;
  return Math.min(100, (d.downloaded / d.totalBytes) * 100);
}
// Inline SVG icons — emoji depend on fonts the host may not have.
const ICON_PATHS = {
  video: '<path d="M4 6h11a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Z"/><path d="m16 10 4-2v8l-4-2"/>',
  audio: '<path d="M9 17V5l10-2v12"/><circle cx="7" cy="17" r="2"/><circle cx="17" cy="15" r="2"/>',
  archive: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M12 5v5m0 3v1"/>',
  pdf: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>',
  package: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5 12 12l8-4.5M12 12v9"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m4 18 5-5 4 4 3-3 4 4"/>',
  file: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>',
};

function iconKind(d) {
  const n = (d.filename || '').toLowerCase();
  if (/\.(mp4|mkv|webm|mov|avi|flv)$/.test(n)) return 'video';
  if (/\.(mp3|m4a|flac|wav|opus|aac|ogg)$/.test(n)) return 'audio';
  if (/\.(zip|rar|7z|tar|gz|xz)$/.test(n)) return 'archive';
  if (/\.pdf$/.test(n)) return 'pdf';
  if (/\.(exe|msi|apk|dmg|deb|rpm)$/.test(n)) return 'package';
  if (/\.(jpg|jpeg|png|gif|webp|svg)$/.test(n)) return 'image';
  return 'file';
}
function icon(d) {
  return `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[iconKind(d)]}</svg>`;
}
const ACT_ICONS = {
  pause: '<path d="M9 5v14M15 5v14"/>',
  resume: '<path d="m7 4 13 8-13 8z"/>',
  retry: '<path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 4v5h-5"/>',
  cancel: '<path d="M6 6l12 12M18 6 6 18"/>',
  remove: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  save: '<path d="M12 4v12m0 0 4-4m-4 4-4-4M5 20h14"/>',
};
function actBtn(kind, id, title) {
  return `<button class="act${kind === 'cancel' || kind === 'remove' ? ' danger' : ''}" data-act="${kind === 'save' ? '' : kind}" data-id="${id}" title="${title}" aria-label="${title}"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ACT_ICONS[kind]}</svg></button>`;
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// ---------- render ----------
function visible() {
  return state.downloads.filter((d) => state.filter === 'all' || d.status === state.filter);
}

function render() {
  const items = visible();
  const total = state.downloads.length;

  emptyEl.classList.toggle('hidden', total > 0);

  // Header meters
  const speedSum = state.downloads.reduce((a, d) => a + (d.status === 'downloading' ? d.speedBps || 0 : 0), 0);
  $('#globalSpeed').textContent = speedSum ? `${bytes(speedSum)}/s` : '0 B/s';
  $('#activeCount').textContent = state.downloads.filter((d) => d.status === 'downloading').length;
  $('#doneCount').textContent = state.downloads.filter((d) => d.status === 'complete').length;

  const queued = state.downloads.filter((d) => d.status === 'queued').length;
  $('#statusLeft').textContent = state.downloads.length
    ? `${state.downloads.length} item${state.downloads.length === 1 ? '' : 's'}${queued ? ` · ${queued} queued` : ''}`
    : 'Ready';
  const doneBytes = state.downloads.filter((d) => d.status === 'complete').reduce((a, d) => a + (d.totalBytes || 0), 0);
  $('#totalLeft').textContent = doneBytes ? `${bytes(doneBytes)} saved` : '';

  listEl.innerHTML = items.map(rowHtml).join('');
}

function rowHtml(d) {
  const p = pct(d);
  const running = d.status === 'downloading';
  const cls = running ? 'running' : d.status === 'complete' ? 'done' : d.status === 'error' ? 'failed' : '';

  // One continuous fill for true overall progress, plus a tick per connection
  // so the segmentation is visible without the fill misreading as scattered.
  const nSegs = Math.max(1, (d.segments && d.segments.length) || 1);
  const fillPct = d.status === 'complete' ? 100 : Math.max(0, Math.min(100, pct(d)));
  const ticks = nSegs > 1 ? Array.from({ length: nSegs }, () => '<b></b>').join('') : '';

  const label = {
    downloading: 'Downloading',
    queued: 'Queued',
    paused: 'Paused',
    complete: 'Complete',
    error: 'Failed',
    cancelled: 'Cancelled',
  }[d.status] || d.status;

  const actions = [];
  if (running) {
    actions.push(actBtn('pause', d.id, 'Pause'));
  } else if (d.status === 'paused' || d.status === 'queued') {
    actions.push(actBtn('resume', d.id, 'Resume'));
  } else if (d.status === 'error' || d.status === 'cancelled') {
    actions.push(actBtn('retry', d.id, 'Retry'));
  }
  if (d.status === 'complete') {
    actions.push(`<a class="act" href="/api/file/${d.id}" title="Save to this computer" aria-label="Save to this computer"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ACT_ICONS.save}</svg></a>`);
  }
  if (running || d.status === 'queued' || d.status === 'paused') {
    actions.push(actBtn('cancel', d.id, 'Cancel'));
  } else {
    actions.push(actBtn('remove', d.id, 'Remove from list'));
  }

  return `
  <article class="item ${cls}" data-id="${d.id}">
    <div class="item-top">
      <div class="icon">${icon(d)}</div>
      <div class="meta">
        <div class="name">${esc(d.filename)}</div>
        <div class="url" title="${esc(d.url)}">${esc(d.url)}</div>
      </div>
      <span class="badge ${d.status}">${label}</span>
      <div class="actions">${actions.join('')}</div>
    </div>
    <div class="bar"><div class="fill" style="width:${fillPct.toFixed(1)}%"></div><div class="ticks">${ticks}</div></div>
    <div class="row2">
      <span class="grow">${bytes(d.downloaded)}${d.totalBytes ? ` / ${bytes(d.totalBytes)}` : ''} · ${p.toFixed(1)}%</span>
      ${running ? `<span class="speed">${speed(d.speedBps)}</span><span class="eta">${eta(d)}</span>` : ''}
      <span>${d.parts > 1 ? `${d.parts} conn` : 'single stream'}</span>
    </div>
    ${d.error ? `<div class="errline">${esc(d.error)}</div>` : ''}
  </article>`;
}

// ---------- live updates ----------
function connect() {
  const es = new EventSource('/api/events');
  es.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === 'list') {
      state.downloads = msg.downloads;
      render();
    } else if (msg.type === 'update' && msg.download) {
      const i = state.downloads.findIndex((d) => d.id === msg.download.id);
      if (i >= 0) state.downloads[i] = msg.download;
      else state.downloads.unshift(msg.download);
      // throttle repaint to 4/sec; SSE fires per second per job
      const now = Date.now();
      if (now - state.lastRender > 200) {
        state.lastRender = now;
        render();
      } else {
        setTimeout(render, 220);
      }
    }
  };
  es.onerror = () => {
    $('#statusLeft').textContent = 'Reconnecting…';
    setTimeout(connect, 2000);
    es.close();
  };
}

// ---------- actions ----------
async function post(url, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { ok: r.ok, data: await r.json().catch(() => ({})) };
}

listEl.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button[data-act]');
  if (!btn) return;
  const { act, id } = btn.dataset;
  btn.disabled = true;
  await post(`/api/downloads/${id}/${act}`);
  btn.disabled = false;
});

addForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const url = $('#url').value.trim();
  const parts = Number($('#parts').value);
  const videoMode = $('#videoMode').checked;
  if (!url) return;

  const btn = $('#addBtn');
  btn.disabled = true;
  addMsg.textContent = videoMode ? 'Inspecting stream…' : 'Reading the link…';
  addMsg.className = 'msg';

  try {
    if (videoMode) {
      const r = await post('/api/video/grab', { url });
      if (!r.ok) throw new Error(r.data.error || 'Could not start the video grab');
      addMsg.textContent = `Grabbing ${r.data.download.filename} — progress appears below.`;
      addMsg.className = 'msg ok';
    } else {
      const r = await post('/api/add', { url, parts });
      if (!r.ok) throw new Error(r.data.error || 'Could not start the download');
      if (r.data.hint === 'hls') {
        addMsg.textContent = 'That is a streaming playlist — switch on Video mode and press Start again.';
        addMsg.className = 'msg err';
        $('#videoMode').checked = true;
      } else {
        const d = r.data.download;
        addMsg.textContent = `Started ${d.filename}${d.totalBytes ? ` (${bytes(d.totalBytes)})` : ''}.`;
        addMsg.className = 'msg ok';
      }
    }
    $('#url').value = '';
    probeOut.textContent = '';
  } catch (e) {
    addMsg.textContent = e.message;
    addMsg.className = 'msg err';
  } finally {
    btn.disabled = false;
  }
});

$('#probeBtn').addEventListener('click', async () => {
  const url = $('#url').value.trim();
  if (!url) {
    probeOut.textContent = 'Paste a link first';
    return;
  }
  probeOut.textContent = 'Checking…';
  try {
    const r = await post('/api/probe', { url });
    if (!r.ok) throw new Error(r.data.error || 'No answer');
    const d = r.data;
    if (d.isHls) {
      probeOut.textContent = `${d.filename} · HLS stream (use Video mode)`;
    } else {
      probeOut.textContent = `${d.filename} · ${bytes(d.size)} · ${d.ranged ? 'resumable' : 'no range support'}`;
    }
  } catch (e) {
    probeOut.textContent = e.message;
  }
});

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    document.querySelectorAll('.chip').forEach((c) => c.classList.remove('active'));
    chip.classList.add('active');
    state.filter = chip.dataset.filter;
    render();
  });
});

// ---- YouTube / yt-dlp card -------------------------------------------------
async function loadYtState() {
  try {
    const [st, set] = await Promise.all([
      fetch('/api/youtube/status').then((r) => r.json()),
      fetch('/api/settings').then((r) => r.json()),
    ]);
    const pill = $('#ytStatus');
    if (st.available) {
      pill.textContent = `yt-dlp ${st.version}`;
      pill.className = 'yt-pill ok';
    } else {
      pill.textContent = 'yt-dlp missing';
      pill.className = 'yt-pill err';
      $('#ytHint').textContent = 'Install yt-dlp (the setup script does it) to download from YouTube.';
      $('#ytHint').className = 'yt-hint err';
    }
    const sel = $('#cookiesBrowser');
    if (set.cookiesBrowser) sel.value = set.cookiesBrowser;
    if (set.cookiesBrowser) {
      $('#ytHint').textContent = `Reading cookies from ${set.cookiesBrowser}. If that browser is open, yt-dlp may fail to read its cookie database — close it or use a cookies.txt.`;
      $('#ytHint').className = 'yt-hint';
    }
  } catch {}
}

$('#ytForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const browser = $('#cookiesBrowser').value;
  try {
    const r = await post('/api/settings', { cookiesBrowser: browser });
    if (!r.ok) throw new Error(r.data.error || 'Could not save');
    const hint = $('#ytHint');
    hint.textContent = browser
      ? `Saved. YouTube links will now read cookies from ${browser}.`
      : 'Saved. YouTube links will be requested without cookies.';
    hint.className = 'yt-hint ok';
  } catch (e) {
    const hint = $('#ytHint');
    hint.textContent = e.message;
    hint.className = 'yt-hint err';
  }
});

loadYtState();

connect();
