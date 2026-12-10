import { expect, test } from 'bun:test';
import { TorrentMedia } from '../src/TorrentMedia';

const hash = '0123456789abcdef0123456789abcdef01234567';
const media = { mediaId: hash, magnetURI: `magnet:?xt=urn:btih:${hash}`, filename: 'clip.webm', sizeBytes: 1 };

function fixture() {
  const video = { pause() {}, removeAttribute() {}, load() {} } as unknown as HTMLVideoElement;
  const transport = new TorrentMedia({ video: () => video, trackerUrls: ['ws://localhost:8000'], serviceWorkerUrl: '/webtorrent-sw.js' });
  return transport;
}

test('does not initialize a worker or tracker for a mismatched descriptor', async () => {
  const transport = fixture();
  await expect(transport.setActiveMedia({ ...media, mediaId: 'f'.repeat(40) })).rejects.toThrow('Mismatched torrent identity');
  expect(transport.status.state).toBe('error');
});

test('discarded selection cannot publish a late error after leaving', async () => {
  const transport = fixture();
  let reject!: (error: Error) => void;
  transport.joinMedia = () => new Promise((_, fail) => { reject = fail; });
  const selected = transport.setActiveMedia(media);
  expect(transport.status.state).toBe('joining');
  transport.dispose();
  reject(new Error('late callback'));
  await selected;
  expect(transport.status.state).toBe('idle');
});
