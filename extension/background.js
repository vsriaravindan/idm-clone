// Background service worker: watches network requests for media and records
// what it finds per tab, so the popup can show "videos on this page".
//
// Detected kinds:
//   - direct media files (mp4/webm/mkv/mp3/m4a...) by URL or Content-Type
//   - HLS playlists (.m3u8) by URL
//   - DASH manifests (.mpd) by URL
//   - YouTube video pages (handled specially: yt-dlp resolves them server-side)

const SERVER = 'http://localhost:8770';

// Map<tabId, Map<key, mediaItem>>
const perTab = new Map();

const MEDIA_EXT = /\.(mp4|m4v|webm|mkv|mov|avi|flv|mp3|m4a|aac|ogg|opus|wav|flac)(\?|#|$)/i;
const STREAM_EXT = /\.(m3u8|mpd)(\?|#|$)/i;
const MEDIA_MIME = /^(video\/|audio\/|application\/(x-mpegurl|vnd\.apple\.mpegurl|dash\+xml))/i;
const SKIP_MIME = /^(image\/|text\/|application\/(javascript|json|font|x-font))/i;

function tabBucket(tabId) {
  if (!perTab.has(tabId)) perTab.set(tabId, new Map());
  return perTab.get(tabId);
}

function classify(url, contentType) {
  if (STREAM_EXT.test(url)) return /\.mpd/i.test(url) ? 'dash' : 'hls';
  if (MEDIA_EXT.test(url)) return 'file';
  if (MEDIA_MIME.test(contentType || '')) {
    if (/mpegurl/i.test(contentType)) return 'hls';
    if (/dash\+xml/i.test(contentType)) return 'dash';
    if (/^video\//i.test(contentType)) return 'file';
    if (/^audio\//i.test(contentType)) return 'audio';
  }
  return null;
}

function guessName(url, contentType) {
  try {
    const u = new URL(url);
    let base = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    if (!base) base = u.hostname;
    if (!/\.[a-z0-9]{2,5}$/i.test(base)) {
      if (/mpegurl/i.test(contentType || '')) base += '.m3u8';
      else if (/dash\+xml/i.test(contentType || '')) base += '.mpd';
      else if (/^video\//i.test(contentType || '')) base += '.mp4';
    }
    return base.slice(0, 100);
  } catch {
    return 'media';
  }
}

// Remember media without flooding: same URL (ignoring query) counts once.
function record(tabId, url, contentType, kind) {
  if (tabId < 0 || !url) return;
  if (url.startsWith('data:') || url.startsWith('blob:')) return;
  const key = classify(url, contentType) === 'hls' || classify(url, contentType) === 'dash'
    ? url
    : url.split('?')[0];
  const bucket = tabBucket(tabId);
  if (bucket.has(key)) {
    const item = bucket.get(key);
    item.count++;
    item.contentType = contentType || item.contentType;
    return;
  }
  bucket.set(key, {
    key,
    url,
    kind: kind || classify(url, contentType),
    contentType: contentType || '',
    name: guessName(url, contentType),
    host: (() => { try { return new URL(url).hostname; } catch { return ''; } })(),
    foundAt: Date.now(),
    count: 1,
  });
}

// Watch responses: use Content-Type + URL, and Content-Disposition for names.
chrome.webRequest.onResponseStarted.addListener(
  (details) => {
    const ct = (details.responseHeaders || [])
      .find((h) => h.name.toLowerCase() === 'content-type')?.value || '';
    const kind = classify(details.url, ct);
    if (!kind) return;
    if (SKIP_MIME.test(ct)) return;
    // Only record after seeing a real response (not a redirect chain)
    record(details.tabId, details.url, ct, kind);
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders'],
);

// Also catch HLS/MEDIA URLs seen in requests even if the response was opaque.
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    const kind = classify(details.url, '');
    if (kind === 'hls' || kind === 'dash') record(details.tabId, details.url, '', kind);
  },
  { urls: ['<all_urls>'] },
);

// Clear a tab's media when it navigates to a fresh page.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === 'loading' && change.url) {
    // drop stale entries from the previous document, keep it simple
    perTab.delete(tabId);
  }
});
chrome.tabs.onRemoved.addListener((tabId) => perTab.delete(tabId));

// ---- in-page "Download this video" panel support ---------------------------
// Sites yt-dlp knows: the panel asks the server to inspect the page URL and
// offers the real formats. Everywhere else the panel offers the media the
// extension saw on the page (plus what the DOM exposes).
const YTDLP_HOSTS = [
  'youtube.com', 'youtu.be', 'youtube-nocookie.com',
  'vimeo.com', 'twitter.com', 'x.com', 'instagram.com', 'tiktok.com',
  'facebook.com', 'fb.watch', 'reddit.com', 'v.redd.it', 'dailymotion.com',
  'twitch.tv', 'soundcloud.com', 'streamable.com', 'bilibili.com',
  'rumble.com', 'odysee.com', 'pinterest.com', 'linkedin.com',
];

function isYtdlpHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^www\./, '');
  return YTDLP_HOSTS.some((k) => h === k || h.endsWith('.' + k));
}

function candidateKey(kind, url) {
  return kind === 'hls' || kind === 'dash' ? url : url.split('?')[0];
}

// Merge the tab's network-detected items with DOM candidates from the page.
function gatherCandidates(tabId, domList) {
  const out = [];
  const seen = new Set();
  const add = (url, kind, name) => {
    if (!url || !/^https?:/i.test(url)) return;
    const k = kind ? candidateKey(kind, url) : url.split('?')[0];
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ url, kind, name: name || guessName(url, '') });
  };
  for (const c of domList || []) {
    const kind = c.kind || classify(c.url, '') || 'file';
    add(c.url, kind, c.name);
  }
  for (const it of perTab.get(tabId)?.values() || []) add(it.url, it.kind, it.name);
  return out;
}

// ---- messaging with the popup and the content script ----------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender?.tab?.id;
  if (msg.type === 'getForTab') {
    const id = msg.tabId;
    const list = [...(perTab.get(id)?.values() || [])].sort((a, b) => b.foundAt - a.foundAt);
    sendResponse({ items: list, server: SERVER });
    return true;
  }
  if (msg.type === 'csDetect') {
    // Can the panel be shown on this page? Yes when the tab has detected media,
    // or the page is a video page on a yt-dlp site (player may mount late).
    const p = msg.payload || {};
    let host = '';
    let path = '';
    try { const u = new URL(p.pageUrl || ''); host = u.hostname; path = u.pathname + u.search; } catch {}
    const isYt = isYtdlpHost(host);
    const items = [...(perTab.get(tabId)?.values() || [])];
    const hasMedia = items.length > 0 || (p.candidates || []).length > 0;
    // A yt-dlp site counts only on a video-looking URL, never its home page.
    const videoUrl = /(^|\.)(youtube\.com|youtu\.be)$/i.test(host.replace(/^www\./, ''))
      ? /\/watch|\/shorts\/|youtu\.be\/|\/embed\//i.test(path)
      : isYt && path.length > 1 && !/^\/?(\?.*)?$/.test(path) && !/^\/(explore|watch|trending|@[^/]+$)/i.test(path);
    const eligible = hasMedia || videoUrl;
    sendResponse({ ok: true, eligible, pageUrl: p.pageUrl, ytdlp: isYt, title: '', uploader: '', duration: 0, thumbnail: p.poster || '', count: items.length });
    return true;
  }
  if (msg.type === 'inspect') {
    const p = msg.payload || {};
    let host = '';
    try { host = new URL(p.url || '').hostname; } catch {}
    const isYt = isYtdlpHost(host);
    const body = { url: p.url, candidates: gatherCandidates(tabId, p.candidates) };
    if (isYt) body.ytdlp = true;
    fetch(`${SERVER}/api/page/inspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
      .then(async (r) => {
        const data = await r.json().catch(() => ({}));
        if (!r.ok) return sendResponse({ ok: false, status: r.status, error: data.error || `HTTP ${r.status}` });
        sendResponse({ ok: true, info: data });
      })
      .catch((e) => sendResponse({ ok: false, error: 'Download Manager unreachable: ' + e.message }));
    return true;
  }
  if (msg.type === 'addVideo') {
    const p = msg.payload || {};
    // Format rows carry a full yt-dlp selector; media rows carry the stream URL.
    let url;
    let body;
    if (p.selector) {
      url = `${SERVER}/api/add`;
      body = { url: p.url, formatId: p.selector, ytdlp: true };
      if (p.audioOnly) body.audioOnly = true;
    } else {
      const isStream = p.video || /\.(m3u8|mpd)(\?|#|$)/i.test(p.url || '');
      url = `${SERVER}${isStream ? '/api/video/grab' : '/api/add'}`;
      body = { url: p.url, filename: p.filename, referer: p.referer };
    }
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
      .then(async (r) => {
        const data = await r.json().catch(() => ({}));
        sendResponse({ ok: r.ok, status: r.status, data });
      })
      .catch((e) => sendResponse({ ok: false, error: 'Download Manager unreachable: ' + e.message }));
    return true;
  }
  if (msg.type === 'getAllDetected') {
    // Everything recorded so far, grouped by tab. Used by tooling and handy
    // for debugging which pages have media.
    const out = [];
    for (const [tabId, bucket] of perTab.entries()) {
      const items = [...bucket.values()].map((i) => ({ name: i.name, kind: i.kind, url: i.url }));
      if (items.length) out.push({ tabId, items });
    }
    sendResponse({ tabs: out });
    return true;
  }
  if (msg.type === 'clearTab') {
    perTab.delete(msg.tabId);
    sendResponse({ ok: true });
    return true;
  }
  if (msg.type === 'addToIdm') {
    // Route to the right endpoint: HLS/DASH playlists need the ffmpeg grab path,
    // everything else (direct files, YouTube) goes through /api/add (which
    // itself hands YouTube/social URLs to yt-dlp).
    const p = msg.payload || {};
    const isStream = p.video || /\.(m3u8|mpd)(\?|#|$)/i.test(p.url || '');
    const endpoint = isStream ? '/api/video/grab' : '/api/add';
    fetch(`${SERVER}${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(p),
    })
      .then(async (r) => {
        const data = await r.json().catch(() => ({}));
        sendResponse({ ok: r.ok, status: r.status, data });
      })
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true; // async
  }
  if (msg.type === 'checkServer') {
    fetch(`${SERVER}/api/stats`)
      .then((r) => r.json().then((d) => sendResponse({ ok: r.ok, stats: d })))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
});
