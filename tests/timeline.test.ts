import { expect, test } from 'bun:test';
import { advanceTimeline, emptyTimeline, projectedPosition, sampleClock, sanitizeMedia } from '../src/timeline';

const mediaId = '0123456789abcdef0123456789abcdef01234567';
const media = { mediaId, magnetURI: `magnet:?xt=urn:btih:${mediaId}&tr=wss://untrusted.test`, filename: 'movie.webm', sizeBytes: 10 };
const stamp = (action: 'share' | 'play' | 'pause' | 'seek') => ({ action, peerId: 'alice', policyRevision: 1, id: action });

test('coordinator applies receipt order and pauses at its projected position', () => {
  const shared = advanceTimeline(emptyTimeline(1, 10), { action: 'share', media }, stamp('share'), 20);
  const playing = advanceTimeline(shared, { action: 'play', mediaId }, stamp('play'), 100);
  const sought = advanceTimeline(playing, { action: 'seek', mediaId, seconds: 12 }, stamp('seek'), 2100);
  const paused = advanceTimeline(sought, { action: 'pause', mediaId }, stamp('pause'), 3100);
  expect(paused.seq).toBe(4);
  expect(projectedPosition(paused, 15_000)).toBe(13);
  expect(() => advanceTimeline(paused, { action: 'seek', mediaId: 'old', seconds: 2 }, stamp('seek'), 4000)).toThrow('replaced');
});

test('descriptors drop endpoints and enforce matching identities', () => {
  expect(sanitizeMedia(media).magnetURI).toBe(`magnet:?xt=urn:btih:${mediaId}`);
  expect(() => sanitizeMedia({ ...media, mediaId: 'f'.repeat(40) })).toThrow('Mismatched');
});

test('clock sample uses round-trip midpoint', () => {
  expect(sampleClock(100, 120, 1010)).toEqual({ rttMs: 20, offsetMs: 900 });
});
