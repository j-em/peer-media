// Demo video: two independent browsers on the plain POC page. Player A shares
// and presses Play/Pause; player B receives every command with zero input on
// its page. Records each browser with Playwright video, then hstacks them
// into one mp4. Run: start `bun run poc:peer-media`, then
// `bun run test:peer-media:demo` (DEMO_VIDEO=/path/to.mp4 overrides the
// generated fixture, DEMO_OUT overrides the output path).
import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const base = process.env.POC_URL ?? 'http://127.0.0.1:4174';
const out = process.env.DEMO_OUT ?? join(dirname(fileURLToPath(import.meta.url)), 'demo.mp4');
const dir = await mkdtemp(join(tmpdir(), 'peer-media-demo-'));
const fixture = process.env.DEMO_VIDEO ?? join(dir, 'fixture.webm');
const recordDir = join(dir, 'recordings');
const room = `demo-${Date.now()}`;
const wait = (page, fn, arg) => page.waitForFunction(fn, arg, { timeout: 30000 });
const time = (page) => page.evaluate(() => document.querySelector('video').currentTime);
const hold = (ms) => new Promise(r => setTimeout(r, ms));
const browsers = [];

async function open(label, color) {
  const browser = await chromium.launch();
  browsers.push(browser);
  const context = await browser.newContext({
    viewport: { width: 900, height: 720 },
    recordVideo: { dir: recordDir, size: { width: 900, height: 720 } },
  });
  const createdAt = Date.now(); // recording starts ~now; used to align the hstack
  const page = await context.newPage();
  page.on('pageerror', (error) => console.error(error));
  await page.addInitScript(([text, bg]) => {
    document.addEventListener('DOMContentLoaded', () => {
      const el = document.createElement('div');
      el.textContent = text;
      el.style.cssText = `position:fixed;top:0;left:0;z-index:9999;padding:10px 18px;font:700 26px system-ui,sans-serif;color:#fff;background:${bg}`;
      document.body.append(el);
    });
  }, [label, color]);
  await page.goto(new URL('?debug=1', base).href);
  await wait(page, () => !!window.peerMedia);
  page.createdAt = createdAt;
  return page;
}

async function joinRoom(page) {
  await page.locator('#room').fill(room);
  await page.locator('#join').click();
  await wait(page, () => window.peerMedia.getSnapshot().status === 'ready');
}

let aVideo, bVideo, aCreatedAt, bCreatedAt;
try {
  if (!process.env.DEMO_VIDEO) {
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24', '-t', '60', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', fixture]);
  }
  // Both contexts created back-to-back so recordings share a timeline.
  const a = await open('PLAYER A — sharing', '#1a7f37');
  const b = await open('PLAYER B — synced, no input', '#0969da');
  await joinRoom(a);
  await a.locator('#file').setInputFiles(fixture);
  await a.locator('#share').click();
  await wait(a, () => window.peerMedia.getSnapshot().transfer.state === 'ready');
  await joinRoom(b);
  for (const page of [a, b]) await wait(page, () => !!window.peerMedia.getSnapshot().media && window.peerMedia.getStats().peers > 0);
  await hold(1500); // both paused, media loaded — the calm before Play

  await a.locator('#play').click(); // A acts; B gets nothing from us after this line
  await hold(6000);
  const skewMs = Math.abs(await time(a) - await time(b)) * 1000;
  console.log(`Both playing from A's Play click alone. Skew: ${skewMs.toFixed(1)} ms`);
  assert(skewMs <= 250, `Playback skew ${skewMs.toFixed(1)} ms exceeds target`);
  assert(await time(b) > 3, 'Player B did not start playing without input');
  for (const page of [a, b]) assert(await page.evaluate(() => document.querySelector('video').getVideoPlaybackQuality().totalVideoFrames > 5), 'Browser not decoding frames');

  await a.locator('#pause').click();
  for (const page of [a, b]) await wait(page, () => !window.peerMedia.getSnapshot().playback.playing && document.querySelector('video').paused);
  await hold(2500); // both stopped — sync proof

  await a.locator('#play').click();
  await hold(4000);
  assert(await time(b) > await time(a) - 0.25 && await time(b) < await time(a) + 0.25, 'Players drifted apart after resume');

  aVideo = await a.video().path();
  bVideo = await b.video().path();
  aCreatedAt = a.createdAt;
  bCreatedAt = b.createdAt;
} finally {
  await Promise.all(browsers.map(browser => browser.close()));
}

execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', aVideo, '-itsoffset', ((bCreatedAt - aCreatedAt) / 1000).toFixed(3), '-i', bVideo,
  '-filter_complex', '[0:v]scale=640:-2[left];[1:v]scale=640:-2[right];[left][right]hstack=inputs=2[v]',
  '-map', '[v]', '-c:v', 'libx264', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out], { stdio: 'inherit' });
await rm(dir, { recursive: true, force: true });
console.log(`Demo video written: ${out}`);
