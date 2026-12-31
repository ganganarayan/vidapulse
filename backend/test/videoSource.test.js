'use strict';

/** Tests for link settling and the peak drop-off. Run: npm test (no network, no database). */

process.env.APP_URL      = process.env.APP_URL      || 'https://app.example.test';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://stub:stub@127.0.0.1:1/stub';
process.env.LOG_LEVEL    = 'error';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { detectSourceType, resolveSource, dropboxFileUrl } = require('../src/services/videoSource');
const { peakDropoff } = require('../src/services/videoAnalytics');

const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; });

const answer = (status, headers = {}, url = 'https://final.example.test/') => {
  global.fetch = async () => ({ status, ok: status < 300, url, headers: new Headers(headers), body: null });
};
const settle = (url) => resolveSource(url, detectSourceType(url));

const DBX = 'https://www.dropbox.com/scl/fi/abc123/vsl.mp4?rlkey=k9&st=x&dl=0';
const ONE = 'https://1drv.ms/v/c/0c7d/IQSv7U';

test('dropbox link becomes a direct file link and keeps its key', () => {
  const u = new URL(dropboxFileUrl(DBX));
  assert.equal(u.searchParams.get('raw'), '1');
  assert.equal(u.searchParams.get('rlkey'), 'k9');
  assert.equal(u.searchParams.has('dl'), false);
  assert.equal(dropboxFileUrl('https://www.dropbox.com/scl/fo/abc/xyz?rlkey=k'), null); // folder
});

test('dropbox: file plays, sign-in page and missing file do not, no answer lets the player try', async () => {
  answer(206, { 'content-type': 'video/mp4' });
  const ok = await settle(DBX);
  assert.equal(ok.processingStatus, 'completed');
  assert.equal(ok.usingIframe, false);
  assert.match(ok.playableUrl, /raw=1/);
  answer(200, { 'content-type': 'text/html; charset=utf-8' });
  assert.equal((await settle(DBX)).processingError, 'not_public');
  answer(404);
  assert.equal((await settle(DBX)).processingError, 'not_public');
  answer(200, { 'content-type': 'application/pdf' });
  assert.equal((await settle(DBX)).processingError, 'unsupported');
  global.fetch = async () => { throw new Error('offline'); };
  assert.equal((await settle(DBX)).processingStatus, 'completed');
});

test('onedrive: plays in an iframe only when OneDrive allows framing', async () => {
  answer(200, { 'content-type': 'text/html' });
  const ok = await settle(ONE);
  assert.deepEqual([ok.processingStatus, ok.usingIframe], ['completed', true]);
  answer(200, { 'x-frame-options': 'SAMEORIGIN' });
  assert.equal((await settle(ONE)).processingError, 'not_embeddable');
  answer(200, { 'content-security-policy': "frame-ancestors 'self' *.office.com https://*.sharepoint.com" });
  assert.equal((await settle(ONE)).processingError, 'not_embeddable');
  answer(200, { 'content-security-policy': 'frame-ancestors *' });
  assert.equal((await settle(ONE)).processingError, null);
  answer(200, {}, 'https://login.live.com/login.srf');
  assert.equal((await settle(ONE)).processingError, 'not_public');
});

test('nothing is ever left pending', async () => {
  answer(500);
  for (const url of [DBX, ONE, 'https://example.test/page', 'https://youtu.be/abc', 'https://x.test/a.mp4',
    'https://www.veed.io/view/0123456789ab', 'https://mega.nz/file/abc']) {
    assert.ok(['completed', 'failed'].includes((await settle(url)).processingStatus), url);
  }
});

test('peak drop-off: steepest fall past the intro, or null', () => {
  const rows = [{ bucket: 2, cnt: 6 }, { bucket: 39, cnt: 8 }, { bucket: 100, cnt: 6 }];
  assert.deepEqual(peakDropoff(rows, 200), { second: 80, pct_lost: 40, pct_left: 30, players: 20 });
  assert.equal(peakDropoff([{ bucket: 39, cnt: 9 }], 200), null);   // too few players
  assert.equal(peakDropoff([{ bucket: 100, cnt: 50 }], 200), null); // nobody left
  assert.equal(peakDropoff(rows, null), null);                      // unknown duration
});
