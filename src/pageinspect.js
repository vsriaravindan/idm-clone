// Builds the quality list for the in-page "Download this video" panel.
//
// Two modes:
//   - yt-dlp sites (YouTube, Vimeo, X, TikTok, Streamable ...): real formats
//     from yt-dlp's inspect(), collapsed to one row per resolution plus
//     audio-only, each with the exact yt-dlp format selector to run.
//   - any other page: whatever media the extension saw on the page. HLS
//     master playlists are expanded to their real variants (resolution,
//     bandwidth), direct files are probed for size, tiny preview noise is
//     dropped, dead URLs are skipped.
import { probe, UA } from './downloader.js';
import { looksLikeHls, fetchPlaylist, parsePlaylist } from './video.js';

export function heightFromResolution(res) {
  const s = String(res || '').trim();
  const wxh = /^\d+x(\d+)$/i.exec(s);
  if (wxh) return Number(wxh[1]) || 0;
  const p = /^(\d+)p$/i.exec(s);
  if (p) return Number(p[1]) || 0;
  return 0;
}

// Format selector for one picked row: a video-only track needs yt-dlp to pick
// an audio stream to merge in; a row that already carries audio is the whole
// download, and plain yt-dlp (`mp4`) is already a complete muxed file.
export function selectorFor(fmt) {
  const hasAudio = fmt.acodec && fmt.acodec !== 'none';
  if (hasAudio) return fmt.id;
  return `${fmt.id}+ba/b`;
}

function bestPerHeight(formats) {
  // Prefer progressive (has audio) over video-only at the same height so the
  // user gets one finished file; among equals, prefer https over HLS/DASH and
  // the biggest size hint.
  const byHeight = new Map();
  for (const f of formats) {
    const h = f.height || heightFromResolution(f.resolution);
    if (!h) continue;
    const prev = byHeight.get(h);
    const score = (x) => (x.acodec && x.acodec !== 'none' ? 4 : 0) + (/^https?$/.test(x.protocol || '') ? 2 : 0) + (/mp4/i.test(x.ext) ? 1 : 0);
    if (!prev || score(f) > score(prev)) byHeight.set(h, { ...f, height: h });
  }
  return [...byHeight.values()].sort((a, b) => b.height - a.height);
}

export function ytdlpQuality(info) {
  const items = [];
  for (const f of bestPerHeight(info.formats || [])) {
    const hasAudio = Boolean(f.acodec && f.acodec !== 'none');
    items.push({
      kind: 'fmt',
      formatId: f.id,
      selector: selectorFor(f),
      label: `${f.height}p`,
      height: f.height,
      ext: f.ext || 'mp4',
      filesize: f.filesize || 0,
      formatNote: f.note || '',
      hasAudio,
      audioOnly: false,
      codec: f.vcodec || '',
    });
  }
  if (info.hasAudioOnly) {
    items.push({
      kind: 'fmt',
      formatId: 'ba',
      selector: 'ba[ext=m4a]/ba/b',
      label: 'Audio only',
      height: 0,
      ext: 'm4a',
      filesize: 0,
      formatNote: 'audio track only',
      hasAudio: true,
      audioOnly: true,
      codec: '',
    });
  }
  return {
    kind: 'ytdlp',
    title: info.title || '',
    uploader: info.uploader || '',
    duration: info.duration || 0,
    thumbnail: info.thumbnail || '',
    items,
  };
}

function bandwidthNote(bandwidth) {
  const n = Number(bandwidth) || 0;
  if (!n) return '';
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)} Mbps` : `${Math.round(n / 1000)} kbps`;
}

async function isPlayable(url, referer) {
  const r = await probe(url, referer).catch(() => null);
  return r && r.ok;
}

// candidates: [{url, kind, name}] from the extension (detected on the page).
export async function genericQuality({ candidates, referer, minFileSize = 200 * 1024 }) {
  const list = Array.isArray(candidates) ? candidates : [];
  const seen = new Set();
  const items = [];
  const files = [];
  const streams = [];

  for (const c of list) {
    if (!c || !/^https?:/i.test(c.url || '')) continue;
    const key = c.kind === 'hls' || c.kind === 'dash' ? c.url : c.url.split('?')[0];
    if (seen.has(key)) continue;
    seen.add(key);
    if (c.kind === 'hls' || /\.m3u8(\?|$)/i.test(c.url)) streams.push(c);
    else if (c.kind === 'dash' || /\.mpd(\?|$)/i.test(c.url)) streams.push({ ...c, kind: 'dash' });
    else files.push(c);
  }

  // HLS: expand masters to real variants (fresh, so a short-lived URL works).
  for (const c of streams) {
    if (!looksLikeHls(c.url)) {
      // DASH: ffmpeg handles it as-is.
      if (await isPlayable(c.url, referer)) {
        items.push({ kind: 'dash', url: c.url, label: c.name || 'DASH stream', height: 0, note: 'DASH manifest', size: 0 });
      }
      continue;
    }
    let parsed = null;
    try {
      const text = await fetchPlaylist(c.url, referer);
      parsed = parsePlaylist(text, c.url);
    } catch {
      continue; // dead or expired link: leave it out
    }
    if (parsed.master && parsed.variants.length) {
      const variants = [...parsed.variants].sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
      const seenH = new Set();
      for (const v of variants) {
        const h = heightFromResolution(v.resolution);
        const dedupe = h ? 'h' + h : 'bw' + Math.round((v.bandwidth || 0) / 250000);
        if (seenH.has(dedupe)) continue;
        seenH.add(dedupe);
        items.push({
          kind: 'hls',
          url: v.url,
          label: h ? `${h}p` : bandwidthNote(v.bandwidth) || 'stream',
          height: h,
          note: bandwidthNote(v.bandwidth),
          size: 0,
        });
      }
    } else if (parsed.segments.length) {
      items.push({ kind: 'hls', url: c.url, label: c.name || 'HLS stream', height: 0, note: `${parsed.segments.length} segments`, size: 0 });
    }
  }

  // Direct files: probed so dead links are skipped and tiny previews dropped.
  const probed = await Promise.all(
    files.map(async (c) => {
      const info = await probe(c.url, referer).catch(() => null);
      if (!info || !info.ok) return null;
      const size = info.total || 0;
      const height = 0;
      return {
        kind: /^audio\//i.test(info.contentType) ? 'audio' : 'file',
        url: c.url,
        label: c.name || info.filename || 'media',
        filename: info.filename || c.name || '',
        height,
        note: [size ? `${Math.max(1, Math.round(size / 1024))} KB` : 'size unknown', info.contentType || ''].filter(Boolean).join(' · '),
        size,
      };
    }),
  );
  const alive = probed.filter(Boolean);
  const big = alive.filter((f) => f.size >= minFileSize);
  // If the page has streams or big files, small files are usually previews or
  // ad creative. If a tiny file is all there is, still offer it.
  const keepFiles = big.length || items.length ? big : alive;

  const all = [...items.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.size || 0) - (a.size || 0)), ...keepFiles];
  return { kind: 'generic', items: all };
}

// One entry point for the /api/page/inspect route.
export async function pageInspect({ url, isYtdlp, candidates, referer, ytInspect }) {
  if (isYtdlp) {
    const info = await ytInspect(url);
    return ytdlpQuality(info);
  }
  return await genericQuality({ candidates, referer });
}
