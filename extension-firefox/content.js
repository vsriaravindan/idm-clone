// IDM-style video download panel.
//
// Injected on every page, top frame only. Watches the DOM for <video> players
// and shows a small "Download this video" pill on top of the largest one.
// Clicking the pill opens the quality list:
//   - YouTube and other yt-dlp sites: the real formats yt-dlp reports
//   - any other site: the media the page loaded (HLS masters expanded to their
//     real resolution variants, direct files probed for size), plus media URLs
//     found in the DOM
// Choosing a row queues the download in the local Download Manager.
//
// Talks to the extension background with chrome.runtime.sendMessage (content
// scripts have that API in both Chrome MV3 and Firefox MV2).

(function () {
  'use strict';
  if (window.__idmPanel) return;
  window.__idmPanel = true;
  if (window.top !== window.self) return; // top frame only: no duplicate pills in iframes

  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function bytes(n) {
    n = Number(n) || 0;
    if (!n) return '';
    if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }

  function dur(sec) {
    const s = Math.floor(Number(sec) || 0);
    if (!s) return '';
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
  }

  const KIND_LABEL = { file: 'Video file', hls: 'HLS stream', audio: 'Audio', dash: 'DASH' };

  // ---- bridge to the extension background ---------------------------------
  function ask(type, payload, timeoutMs = 60000) {
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        resolve({ ok: false, error: 'no answer from the extension (is it enabled for this site?)' });
      }, timeoutMs);
      try {
        chrome.runtime.sendMessage({ type, payload }, (res) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(res || { ok: false, error: 'empty answer from the extension' });
        });
      } catch (e) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ ok: false, error: 'extension was reloaded — reload the page' });
      }
    });
  }

  function siteName(url) {
    try {
      const h = new URL(url).hostname.replace(/^www\./, '');
      return /(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(h) ? 'YouTube' : h;
    } catch {
      return '';
    }
  }

  // ---- DOM candidates -----------------------------------------------------
  // Network watching misses media with preload=none or URLs that were never
  // requested yet; the page's own <video>/<source> attributes still have them.
  function domCandidates() {
    const out = [];
    const add = (url, kind) => {
      try {
        const u = new URL(url, location.href).href;
        if (!/^https?:/i.test(u)) return;
        out.push({ url: u, kind: kind || (/\.m3u8(\?|$)/i.test(u) ? 'hls' : /\.mpd(\?|$)/i.test(u) ? 'dash' : 'file'), name: decodeURIComponent(u.split('/').pop().split('?')[0]) || 'media' });
      } catch {}
    };
    for (const el of document.querySelectorAll('video[src], audio[src], video source[src], audio source[src]')) {
      const src = el.currentSrc || el.src || el.getAttribute('src');
      if (src && !src.startsWith('blob:') && !src.startsWith('data:')) add(src, null);
    }
    // <video> elements already playing — MP4/HLS URL may be exposed by the page's own player object
    return out;
  }

  function hasPlayableVideo() {
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      if (r.width >= 120 && r.height >= 60) return v;
    }
    return null;
  }

  // ---- UI ------------------------------------------------------------------
  const CSS = `
  .idm-pill {
    position: fixed; z-index: 2147483000; display: none; align-items: center; gap: 7px;
    height: 34px; padding: 0 12px 0 9px; border: 0; border-radius: 17px; cursor: pointer;
    background: rgba(16, 22, 36, .93); color: #eef3fb;
    font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
    box-shadow: 0 4px 16px rgba(0, 0, 0, .45), 0 0 0 1px rgba(255, 255, 255, .09);
    transition: transform .12s, background .12s; user-select: none; white-space: nowrap; opacity: .93;
  }
  .idm-pill.show { display: flex; }
  .idm-pill:hover { transform: scale(1.04); background: #1b2740; opacity: 1; }
  .idm-pill:active { transform: scale(.98); }
  .idm-pill svg { flex: none; }
  .idm-badge {
    min-width: 16px; height: 16px; padding: 0 4px 0 4px; border-radius: 8px; background: #2f7df6;
    color: #fff; font-size: 10px; font-weight: 700; display: none; align-items: center; justify-content: center;
  }
  .idm-dot { width: 7px; height: 7px; border-radius: 50%; background: #8899aa; flex: none; display: none; }
  .idm-dot.busy { display: inline-block; background: #f5a623; animation: idm-pulse 1s infinite ease-in-out; }
  @keyframes idm-pulse { 0%,100% { opacity: 1 } 50% { opacity: .35 } }

  .idm-panel {
    position: fixed; z-index: 2147483001; width: 340px; max-height: 70vh; overflow: auto;
    background: #101623; color: #e9eef7; border-radius: 12px; border: 1px solid #2a3852;
    box-shadow: 0 14px 44px rgba(0, 0, 0, .55);
    font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
  }
  .idm-panel * { box-sizing: border-box; }
  .idm-head { display: flex; align-items: flex-start; gap: 10px; padding: 12px 12px 8px; }
  .idm-thumb {
    width: 72px; height: 44px; border-radius: 6px; flex: none; background: #1c2940 center/cover no-repeat;
    border: 1px solid #2a3852;
  }
  .idm-title { font-weight: 650; font-size: 13px; overflow: hidden; line-height: 1.3;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; word-break: break-word; }
  .idm-sub { font-size: 11px; color: #90a0ba; margin-top: 2px; }
  .idm-panel-close {
    margin-left: auto; flex: none; width: 22px; height: 22px; border-radius: 5px; border: 0;
    background: transparent; color: #90a0ba; cursor: pointer; font-size: 16px; line-height: 1;
  }
  .idm-panel-close:hover { background: #1d2a42; color: #fff; }
  .idm-sec { padding: 2px 12px 6px; font-size: 10.5px; letter-spacing: .06em; text-transform: uppercase;
    color: #8291aa; font-weight: 650; }
  .idm-rows { padding: 0 8px 10px; }
  .idm-row {
    display: flex; align-items: center; gap: 8px; width: 100%; text-align: left;
    padding: 8px 9px; margin-bottom: 4px; border-radius: 8px; border: 1px solid #243350;
    background: #172235; color: #e9eef7; cursor: pointer; font: inherit;
  }
  .idm-row:hover:not(:disabled) { background: #1e2d47; border-color: #36507a; }
  .idm-row:disabled { opacity: .55; cursor: default; }
  .idm-row-main { flex: 1; min-width: 0; }
  .idm-row-q { display: block; font-weight: 650; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .idm-row-meta { display: block; font-size: 11px; color: #8b9bb6; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .idm-tag { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 10px; font-weight: 650;
    text-transform: uppercase; letter-spacing: .04em; background: #233454; color: #93b7f7; flex: none; }
  .idm-tag.audio { background: #3a2f18; color: #edc26b; }
  .idm-note { padding: 4px 12px 10px; font-size: 11.5px; color: #8b9bb6; }
  .idm-err { margin: 0 10px 10px; padding: 8px 10px; border-radius: 8px; background: #3a1d20;
    color: #ff9c9c; font-size: 12px; }
  .idm-spin { padding: 18px 12px 22px; text-align: center; color: #8b9bb6; font-size: 12px; }
  .idm-spin i { display: inline-block; width: 16px; height: 16px; border: 2px solid #2a3852;
    border-top-color: #4c8dff; border-radius: 50%; animation: idm-rot .8s linear infinite; vertical-align: -3px; margin-right: 6px; }
  @keyframes idm-rot { to { transform: rotate(360deg) } }
  .idm-done { margin: 0 10px 10px; padding: 8px 10px; border-radius: 8px; background: #16321f;
    color: #8ce6ab; font-size: 12px; }
  `;

  const style = document.createElement('style');
  style.textContent = CSS;
  try {
    // Constructed stylesheet when the browser has it: unaffected by strict CSP.
    if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in Document.prototype) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    } else {
      (document.head || document.documentElement).appendChild(style);
    }
  } catch {
    (document.head || document.documentElement).appendChild(style);
  }

  const ICON = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v10m0 0 4.2-4.2M12 14 7.8 9.8M5 19h14"/></svg>`;

  let pill = null, panel = null;
  let video = null;          // the largest visible <video>
  let state = null;          // last csDetect answer: {eligible, pageUrl, title, uploader, duration, thumbnail, count}
  let pageUrl = '';
  let busy = false;

  function ensurePill() {
    if (pill) return;
    pill = document.createElement('button');
    pill.id = 'idm-video-pill';
    pill.type = 'button';
    pill.className = 'idm-pill';
    pill.innerHTML = `${ICON}<span>Download this video</span><span class="idm-badge"></span><span class="idm-dot"></span>`;
    document.documentElement.appendChild(pill);
    pill.addEventListener('click', (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      openPanel();
    });
    pill.addEventListener('mousedown', (ev) => ev.stopPropagation());
    pill.addEventListener('pointerdown', (ev) => ev.stopPropagation());
  }

  // Put the pill over the top-left of the video, fixed to the viewport so it
  // follows scrolling and player resizes alike. On YouTube the top bar sits at
  // the top right of the player, like IDM's. If the page has no visible
  // <video> yet (players that mount late, embedded players) the pill docks at
  // the top-right of the window instead of hiding, so the page is still usable.
  function placePill() {
    if (!pill) return;
    if (!state || !state.eligible) { pill.classList.remove('show'); return; }
    const hasVideo = video && video.isConnected;
    const r = hasVideo ? video.getBoundingClientRect() : null;
    const visible = r && r.width >= 120 && r.height >= 60 && r.bottom > 0 && r.top < innerHeight;
    if (!hasVideo || !visible) {
      pill.classList.add('show');
      pill.style.top = '12px';
      pill.style.left = 'auto';
      pill.style.right = '12px';
      if (panel) placePanel();
      return;
    }
    const isYt = /(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(location.hostname);
    const top = Math.max(8, Math.min(r.top + 10, innerHeight - 44));
    pill.classList.add('show');
    pill.style.top = top + 'px';
    if (isYt) {
      pill.style.left = 'auto';
      pill.style.right = Math.max(8, innerWidth - (r.right - 10)) + 'px';
    } else {
      pill.style.right = 'auto';
      pill.style.left = Math.max(8, Math.min(r.left + 10, innerWidth - 220)) + 'px';
    }
    if (panel) placePanel();
  }

  function placePanel() {
    if (!panel || !pill) return;
    const p = pill.getBoundingClientRect();
    const w = 340, h = Math.min(panel.scrollHeight || 240, innerHeight * 0.7);
    let left = p.left;
    if (left + w > innerWidth - 8) left = Math.max(8, p.right - w);
    if (left < 8) left = 8;
    let top = p.bottom + 8;
    if (top + h > innerHeight - 8) top = Math.max(8, p.top - h - 8);
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
  }

  function setBusy(b) {
    busy = b;
    if (!pill) return;
    pill.querySelector('.idm-dot').className = 'idm-dot' + (b ? ' busy' : '');
  }

  function closePanel() {
    if (panel) { panel.remove(); panel = null; }
    if (pill) pill.querySelector('.idm-badge').style.display = state && state.count > 1 ? 'inline-flex' : 'none';
  }

  function panelShell(html) {
    closePanel();
    panel = document.createElement('div');
    panel.className = 'idm-panel';
    panel.id = 'idm-video-panel';
    panel.innerHTML = html;
    document.documentElement.appendChild(panel);
    panel.addEventListener('mousedown', (e) => e.stopPropagation());
    panel.addEventListener('click', (e) => e.stopPropagation());
    const c = panel.querySelector('.idm-panel-close');
    if (c) c.addEventListener('click', (e) => { e.preventDefault(); closePanel(); });
    placePanel();
    return panel;
  }

  function headerHtml() {
    const st = state || {};
    const t = st.title || document.title || 'Video';
    const sub = [siteName(pageUrl), st.uploader || '', st.duration ? dur(st.duration) : ''].filter(Boolean).join(' · ');
    let th = '';
    if (st.thumbnail && /^https?:/i.test(st.thumbnail)) {
      th = `style="background-image:url('${esc(st.thumbnail).replace(/'/g, '%27').replace(/"/g, '%22')}')"`;
    }
    return `<div class="idm-head">
      <div class="idm-thumb" ${th}></div>
      <div style="min-width:0;flex:1"><div class="idm-title">${esc(t)}</div><div class="idm-sub">${esc(sub)}</div></div>
      <button class="idm-panel-close" type="button" title="Close">×</button>
    </div>`;
  }

  function row(label, meta, tag, attrs) {
    return `<button class="idm-row" type="button" ${attrs}>
      <span class="idm-row-main"><span class="idm-row-q">${esc(label)}</span><span class="idm-row-meta">${esc(meta || '')}</span></span>
      ${tag || ''}</button>`;
  }

  function renderRows(info) {
    const p = panelShell(headerHtml());
    const items = (info && info.items) || [];
    if (!items.length) {
      p.insertAdjacentHTML('beforeend', `<div class="idm-note">No downloadable media found on this page yet. If the video only loads after pressing Play, press Play and retry.</div>`);
      return;
    }
    if (info.kind === 'ytdlp') {
      let html = `<div class="idm-sec">Pick a quality</div><div class="idm-rows">`;
      for (const f of items) {
        const label = f.audioOnly ? (f.label || 'Audio only') : (f.label || f.ext || 'video');
        const meta = [f.audioOnly ? (f.ext || 'm4a') : (f.ext || 'mp4'),
          f.filesize ? bytes(f.filesize) : '',
          f.hasAudio === false ? 'video track + best audio' : '',
          f.formatNote || ''].filter(Boolean).join(' · ');
        const tag = `<span class="idm-tag ${f.audioOnly ? 'audio' : ''}">${f.audioOnly ? 'audio' : 'video'}</span>`;
        html += row(label, meta, tag,
          `data-kind="fmt" data-fmt="${esc(f.formatId)}" data-selector="${esc(f.selector)}" data-audio="${f.audioOnly ? '1' : '0'}"`);
      }
      html += `</div>`;
      p.insertAdjacentHTML('beforeend', html);
    } else {
      p.insertAdjacentHTML('beforeend', `<div class="idm-sec">${items.length === 1 ? 'Media on this page' : 'Pick a quality'}</div><div class="idm-rows">`);
      for (const it of items) {
        // Only show a suffix when it adds something (not "demo.mp4" + "demo.mp4")
        const meta = [KIND_LABEL[it.kind] || it.kind, it.note || ''].filter(Boolean).join(' · ');
        const tag = `<span class="idm-tag ${it.kind === 'audio' ? 'audio' : ''}">${esc((it.kind || 'media').toUpperCase())}</span>`;
        p.insertAdjacentHTML('beforeend', row(it.label || it.filename || 'media', meta, tag,
          `data-kind="media" data-url="${esc(it.url)}" data-video="${it.kind === 'hls' || it.kind === 'dash' ? '1' : '0'}" data-filename="${it.kind === 'file' || it.kind === 'audio' ? esc(it.filename || it.label || '') : ''}"`));
      }
      p.insertAdjacentHTML('beforeend', `</div>`);
    }
    if (info.note) p.insertAdjacentHTML('beforeend', `<div class="idm-note">${esc(info.note)}</div>`);
    p.addEventListener('click', onPanelClick);
  }

  function onPanelClick(ev) {
    const b = ev.target.closest('.idm-row');
    if (!b || b.disabled) return;
    b.disabled = true;
    const q = b.querySelector('.idm-row-q');
    const orig = q ? q.textContent : '';
    if (q) q.textContent = 'Sending to Download Manager…';

    let payload;
    if (b.dataset.kind === 'fmt') {
      payload = { url: pageUrl, selector: b.dataset.selector, formatId: b.dataset.fmt, audioOnly: b.dataset.audio === '1' };
    } else {
      payload = { url: b.dataset.url, video: b.dataset.video === '1', filename: b.dataset.filename || undefined, referer: pageUrl };
    }
    ask('addVideo', payload, 90000).then((res) => {
      if (res && res.ok) {
        const name = res.data && res.data.download && res.data.download.filename;
        b.insertAdjacentHTML('afterend', `<div class="idm-done">Added to Download Manager${name ? ': ' + esc(name) : ''}. Watch progress on the dashboard.</div>`);
        b.remove();
      } else {
        b.disabled = false;
        if (q) q.textContent = orig;
        const msg = (res && (res.error || (res.data && res.data.error))) || 'The Download Manager refused the job.';
        b.insertAdjacentHTML('afterend', `<div class="idm-err">${esc(msg)}</div>`);
      }
    });
  }

  async function openPanel() {
    if (!state || !state.eligible) return;
    setBusy(true);
    panelShell(headerHtml() + `<div class="idm-spin"><i></i>Reading available qualities…</div>`);
    const res = await ask('inspect', { url: pageUrl, candidates: domCandidates() }, 120000);
    setBusy(false);
    if (res && res.ok && res.info) {
      // merge the inspection's metadata into what the header shows
      state = { ...state, ...res.info, count: (res.info.items || []).length };
      renderRows(res.info);
      if (pill) {
        const badge = pill.querySelector('.idm-badge');
        if (state.count > 1) { badge.textContent = String(state.count); badge.style.display = 'inline-flex'; }
        else badge.style.display = 'none';
      }
    } else {
      const p = panel;
      if (p) {
        const body = p.querySelector('.idm-spin');
        const err = (res && (res.error || (res.data && res.data.error))) || 'Could not read the available qualities.';
        if (body) body.outerHTML = `<div class="idm-err">${esc(err)}</div>`;
        else p.insertAdjacentHTML('beforeend', `<div class="idm-err">${esc(err)}</div>`);
      }
    }
  }

  // ---- refresh / detect ----------------------------------------------------
  async function refresh() {
    const v = hasPlayableVideo();
    if (v) video = v;
    const res = await ask('csDetect', { pageUrl: location.href, hasVideo: Boolean(v), candidates: domCandidates(), poster: (video && video.poster && /^https?:/i.test(video.poster)) ? video.poster : '' }, 15000);
    if (!res || !res.ok || !res.eligible) {
      state = res && res.ok ? res : null;
      if (pill) pill.classList.remove('show');
      if (panel) closePanel();
      return;
    }
    state = res;
    const nextUrl = res.pageUrl || location.href;
    if (pageUrl && nextUrl !== pageUrl && panel && !busy) closePanel();
    pageUrl = nextUrl;
    ensurePill();
    const badge = pill.querySelector('.idm-badge');
    if (res.count > 1) { badge.textContent = String(res.count); badge.style.display = 'inline-flex'; }
    else badge.style.display = 'none';
    placePill();
  }

  // On URL change (YouTube is an SPA) reset and re-detect.
  let lastHref = '';
  function tick() {
    if (location.href !== lastHref) {
      lastHref = location.href;
      if (panel) closePanel();
      refresh();
      setTimeout(() => { if (lastHref === location.href) refresh(); }, 1800);
      setTimeout(() => { if (lastHref === location.href) refresh(); }, 4500);
      return;
    }
    const v = hasPlayableVideo();
    if (v && v !== video) { video = v; refresh(); return; }
    placePill();
  }

  window.addEventListener('scroll', placePill, { passive: true, capture: true });
  window.addEventListener('resize', placePill);
  window.addEventListener('popstate', () => { lastHref = ''; });
  document.addEventListener('fullscreenchange', placePill);
  tick();
  setInterval(tick, 1500);
  setInterval(placePill, 500);
})();
