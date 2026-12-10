import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const base = process.env.POC_URL ?? 'http://127.0.0.1:4174';
const dir = await mkdtemp(join(tmpdir(), 'peer-media-'));
const file = join(dir, 'fixture.webm');
const browsers = [];
const room = `probe-${Date.now()}`;
const wait = (page, fn, arg) => page.waitForFunction(fn, arg, { timeout: 30000 });
const ready = (page) => wait(page, () => window.peerMedia?.getSnapshot().status === 'ready');
const time = (page) => page.evaluate(() => document.querySelector('video').currentTime);
async function open() {
  const browser = await chromium.launch();
  browsers.push(browser);
  const page = await browser.newPage();
  page.on('pageerror', (error) => console.error(error));
  const mediaResponses = [];
  page.on('response', (response) => {
    if (response.url().includes('/webtorrent/') && response.status() === 206) mediaResponses.push(response.fromServiceWorker());
  });
  page.mediaResponses = mediaResponses;
  await page.goto(new URL('?debug=1', base).href);
  await wait(page, () => !!window.peerMedia);
  await page.locator('#room').fill(room);
  await page.locator('#join').click();
  await ready(page);
  return page;
}
try {
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24', '-t', '48', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', file]);
  const a = await open();
  await a.locator('#file').setInputFiles(file);
  await a.locator('#share').click();
  await wait(a, () => window.peerMedia.getSnapshot().transfer.state === 'ready');
  await a.locator('#play').click();
  await wait(a, () => document.querySelector('video').currentTime > 0.25);
  const b = await open();
  for (const page of [a, b]) await wait(page, () => document.querySelector('video').getVideoPlaybackQuality().totalVideoFrames > 5 && window.peerMedia.getStats().peers > 0);
  for (const page of [a, b]) assert(page.mediaResponses.length > 0 && page.mediaResponses.every(Boolean), 'Video range responses must come from the service worker');
  await new Promise(r => setTimeout(r, 3000));
  const skew = [];
  for (let i = 0; i < 40; i++) {
    const [left, right] = await Promise.all([time(a), time(b)]);
    skew.push(Math.abs(left - right) * 1000);
    await new Promise(r => setTimeout(r, 500));
  }
  skew.sort((x, y) => x - y);
  console.log(`Playback skew: median ${skew[20].toFixed(1)} ms, max ${skew.at(-1).toFixed(1)} ms`);
  assert(skew[20] <= 150 && skew.at(-1) <= 250, 'Playback skew exceeds target');
  await b.locator('#pause').click();
  for (const page of [a, b]) await wait(page, () => !window.peerMedia.getSnapshot().playback.playing && document.querySelector('video').paused);
  await b.locator('#seek').click();
  for (const page of [a, b]) await wait(page, () => Math.abs(document.querySelector('video').currentTime - 5) < 0.15);
  await wait(b, () => window.peerMedia.getStats().progress === 1);
  await a.locator('#leave').click();
  await wait(b, () => { const s = window.peerMedia.getSnapshot(); return s.peerCount === 1 && s.self === s.coordinator && s.status === 'ready' && s.media; });
  await b.locator('#play').click();
  await wait(b, () => document.querySelector('video').currentTime > 5.5);
  console.log('Two independent browsers decoded, synchronized, paused, sought, and survived coordinator departure.');
} finally {
  await Promise.all(browsers.map(browser => browser.close()));
  await rm(dir, { recursive: true, force: true });
}
