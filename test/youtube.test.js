// Unit tests for the YouTube/yt-dlp helpers (no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  isYoutube,
  looksLikeYtdlpSite,
  humanError,
  sanitizeFilename,
  parseProgressLine,
  ytdlpConfig,
  cookieArgs,
  jsRuntimeArgs,
  normalizeInfo,
} from '../src/youtube.js';

test('isYoutube recognises every YouTube URL shape', () => {
  for (const u of [
    'https://www.youtube.com/watch?v=abc123',
    'https://youtu.be/abc123',
    'https://m.youtube.com/watch?v=abc123',
    'https://music.youtube.com/watch?v=abc123',
    'https://www.youtube.com/shorts/abc123',
    'https://youtube.com/watch?v=abc123',
  ]) {
    assert.equal(isYoutube(u), true, u);
  }
  for (const u of [
    'https://vimeo.com/123',
    'https://example.com/watch?v=abc',
    'https://notyoutube.com/watch?v=abc',
  ]) {
    assert.equal(isYoutube(u), false, u);
  }
});

test('looksLikeYtdlpSite covers the well-known extractors', () => {
  assert.equal(looksLikeYtdlpSite('https://www.youtube.com/watch?v=x'), true);
  assert.equal(looksLikeYtdlpSite('https://vimeo.com/1'), true);
  assert.equal(looksLikeYtdlpSite('https://x.com/user/status/1'), true);
  assert.equal(looksLikeYtdlpSite('https://www.tiktok.com/@u/video/1'), true);
  assert.equal(looksLikeYtdlpSite('https://example.com/file.zip'), false);
  assert.equal(looksLikeYtdlpSite('not a url'), false);
});

test('humanError turns the YouTube bot block into an actionable message', () => {
  const msg = humanError('ERROR: [youtube] abc: Sign in to confirm you’re not a bot. Use --cookies-from-browser');
  assert.match(msg, /sign-in confirmation/i);
  assert.match(msg, /Settings/);
  assert.match(msg, /cookies/i);
});

test('humanError maps age-restricted, private, members-only and unavailable', () => {
  assert.match(humanError('Sign in to confirm your age'), /age-restricted/i);
  assert.match(humanError('Private video'), /private/i);
  assert.match(humanError('members-only'), /members-only/i);
  assert.match(humanError('Video unavailable'), /unavailable/i);
});

test('humanError strips the ERROR: prefix and caps length', () => {
  const m = humanError('ERROR: something odd happened ' + 'x'.repeat(800));
  assert.ok(!m.startsWith('ERROR:'));
  assert.ok(m.length <= 400);
});

test('sanitizeFilename removes unsafe characters and whitespace runs', () => {
  assert.equal(sanitizeFilename('a/b\\c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j');
  assert.equal(sanitizeFilename('  hello    world  '), 'hello world');
  assert.equal(sanitizeFilename(''), 'video');
  assert.equal(sanitizeFilename(null), 'video');
  assert.ok(sanitizeFilename('x'.repeat(500)).length <= 140);
});

test('parseProgressLine reads the PROG template line', () => {
  const p = parseProgressLine('PROG 1048576 10485760 10485760 524288.5');
  assert.deepEqual(p, { downloaded: 1048576, total: 10485760, speed: 524288.5 });
});

test('parseProgressLine falls back to the estimate when total is NA', () => {
  const p = parseProgressLine('PROG 500 NA 2000 100');
  assert.equal(p.total, 2000);
  assert.equal(p.speed, 100);
});

test('parseProgressLine returns null for non-progress lines', () => {
  assert.equal(parseProgressLine('[download] Destination: /tmp/x.mp4'), null);
  assert.equal(parseProgressLine(''), null);
});

test('cookieArgs prefers a cookies file, else a browser, else nothing', () => {
  assert.deepEqual(cookieArgs({}), []);
  assert.deepEqual(cookieArgs({ cookiesBrowser: 'chrome' }), ['--cookies-from-browser', 'chrome']);
  // cookiesFile pointing at a missing path is ignored
  assert.deepEqual(cookieArgs({ cookiesFile: '/nope/cookies.txt' }), []);
});

test('jsRuntimeArgs points yt-dlp at the running Node', () => {
  const args = jsRuntimeArgs('/usr/bin/node');
  assert.deepEqual(args, ['--js-runtimes', 'node:/usr/bin']);
  assert.deepEqual(jsRuntimeArgs(''), []);
  assert.deepEqual(jsRuntimeArgs('/definitely/not/here/node'), []);
});

test('normalizeInfo keeps formats with no codec info (Streamable plain mp4)', () => {
  const info = normalizeInfo({
    id: 'moo', title: 'me irl', duration: 12,
    formats: [{ format_id: 'mp4', ext: 'mp4', resolution: '852x480', height: 480, url: 'https://x/v.mp4' }],
  });
  assert.equal(info.formats.length, 1);
  assert.equal(info.formats[0].id, 'mp4');
  assert.equal(info.formats[0].height, 480);
  assert.equal(info.hasAudioOnly, false);
});

test('normalizeInfo drops audio-only and storyboard entries from the video list but flags audio-only', () => {
  const info = normalizeInfo({
    id: 'x', title: 't',
    formats: [
      { format_id: '251', ext: 'webm', vcodec: 'none', acodec: 'opus', url: 'https://x/a.webm' },
      { format_id: 'sb0', ext: 'mhtml', vcodec: 'none', acodec: 'none', format_note: 'storyboard', url: 'https://x/sb' },
      { format_id: '137', ext: 'mp4', resolution: '1920x1080', height: 1080, vcodec: 'avc1', acodec: 'none', protocol: 'https', url: 'https://x/v.mp4' },
    ],
  });
  assert.equal(info.formats.length, 1);
  assert.equal(info.formats[0].id, '137');
  assert.equal(info.hasAudioOnly, true);
});
