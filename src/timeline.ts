import type { MediaDescriptor } from './descriptor';
import { magnetForConfiguredTracker, normalizeInfoHash } from './magnet';

export type MediaAction = 'share' | 'play' | 'pause' | 'seek';
export type MediaIntent =
  | { action: 'share'; media: MediaDescriptor }
  | { action: 'play' | 'pause'; mediaId: string }
  | { action: 'seek'; mediaId: string; seconds: number };

export type Timeline = {
  term: number;
  seq: number;
  media: MediaDescriptor | null;
  playback: { playing: boolean; positionSeconds: number; anchorMs: number };
  lastAction: { id: string; peerId: string; action: MediaAction; policyRevision: number } | null;
};

export function emptyTimeline(term: number, now: number): Timeline {
  return { term, seq: 0, media: null, playback: { playing: false, positionSeconds: 0, anchorMs: now }, lastAction: null };
}

export function projectedPosition(timeline: Timeline, coordinatorNow: number): number {
  const { playing, positionSeconds, anchorMs } = timeline.playback;
  return positionSeconds + (playing ? Math.max(0, coordinatorNow - anchorMs) / 1000 : 0);
}

export function sanitizeMedia(value: unknown): MediaDescriptor {
  if (!value || typeof value !== 'object') throw new Error('Invalid media descriptor');
  const { mediaId, magnetURI, filename, sizeBytes, silent } = value as MediaDescriptor;
  const normalizedId = typeof mediaId === 'string' ? normalizeInfoHash(mediaId) : null;
  if (!normalizedId ||
      typeof magnetURI !== 'string' || magnetURI.length > 4096 ||
      typeof filename !== 'string' || filename.length === 0 || filename.length > 255 ||
      !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || (silent !== undefined && typeof silent !== 'boolean')) {
    throw new Error('Invalid media descriptor');
  }
  const safeMagnet = magnetForConfiguredTracker(magnetURI);
  if (safeMagnet.split('&', 1)[0] !== `magnet:?xt=urn:btih:${normalizedId}`) throw new Error('Mismatched torrent identity');
  return { mediaId: normalizedId, magnetURI: safeMagnet, filename, sizeBytes, ...(silent === true ? { silent: true } : {}) };
}

/** Apply one already-admitted intent in coordinator receipt order. */
export function advanceTimeline(timeline: Timeline, intent: MediaIntent, lastAction: NonNullable<Timeline['lastAction']>, now: number): Timeline {
  const next = { ...timeline, seq: timeline.seq + 1, lastAction };
  if (intent.action === 'share') {
    return { ...next, media: sanitizeMedia(intent.media), playback: { playing: false, positionSeconds: 0, anchorMs: now } };
  }
  if (!timeline.media || intent.mediaId !== timeline.media.mediaId) throw new Error('Media is unavailable or was replaced');
  const positionSeconds = intent.action === 'seek' ? intent.seconds : projectedPosition(timeline, now);
  if (!Number.isFinite(positionSeconds) || positionSeconds < 0 || positionSeconds > 604800) throw new Error('Invalid playback position');
  if (!['play', 'pause', 'seek'].includes(intent.action)) throw new Error('Invalid playback action');
  return { ...next, playback: { playing: intent.action === 'seek' ? timeline.playback.playing : intent.action === 'play', positionSeconds, anchorMs: now } };
}

export type ClockSample = { rttMs: number; offsetMs: number };
export function sampleClock(sentAt: number, receivedAt: number, remoteAt: number): ClockSample {
  return { rttMs: receivedAt - sentAt, offsetMs: remoteAt - (sentAt + receivedAt) / 2 };
}
