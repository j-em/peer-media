/// <reference path="./webtorrent.d.ts" />
import type WebTorrent from 'webtorrent/dist/webtorrent.min.js';
import type { MediaDescriptor } from './descriptor';
import { sanitizeMedia } from './timeline';
import { pickPlayableFile, VIDEO_EXTENSIONS } from './playableFile';
import { probeLocalFile, type Compat } from './compat';

export type TorrentMediaOptions = {
  video: () => HTMLVideoElement;
  trackerUrls: string[];
  iceServers?: RTCIceServer[];
  serviceWorkerUrl: string;
};

function bounded<T>(signal: AbortSignal, ms: number, message: string,
  start: (resolve: (value: T) => void, reject: (error: unknown) => void) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    };
    const fail = (error: unknown) => { finish(); reject(error); };
    const abort = () => fail(signal.reason);
    const timer = setTimeout(() => fail(new Error(message)), ms);
    signal.addEventListener('abort', abort, { once: true });
    try { start((value) => { finish(); resolve(value); }, fail); }
    catch (error) { fail(error); }
  });
}

export type MediaStatus =
  | { state: 'idle' }
  | { state: 'joining'; mediaId: string }
  | { state: 'ready'; mediaId: string }
  | { state: 'error'; message: string };

export type MediaStats = {
  peers: number;
  downloadBps: number;
  uploadBps: number;
  bufferedSeconds: number;
  progress: number;
};

export type TrackerState = 'pending' | 'ok' | 'error';

export type TrackerStatus = { url: string; state: TrackerState; peers: number | null };

/** Every announce URL starts pending until the torrent says otherwise. */
export function createTrackerStates(urls: Iterable<string>): Map<string, TrackerState> {
  const states = new Map<string, TrackerState>();
  for (const url of urls) {
    if (typeof url === 'string' && url) states.set(url, 'pending');
  }
  return states;
}

/**
 * WebTorrent re-emits discovery's `trackerAnnounce` with no tracker identity,
 * so the first announce can only clear trackers still pending; a tracker
 * already blamed by name for a warning keeps its error.
 */
export function applyTrackerAnnounce(states: ReadonlyMap<string, TrackerState>): Map<string, TrackerState> {
  const next = new Map(states);
  for (const [url, state] of next) {
    if (state === 'pending') next.set(url, 'ok');
  }
  return next;
}

function trackerWarningTexts(error: unknown, depth = 0): string[] {
  if (depth > 4) return [];
  if (typeof error === 'string') return error ? [error] : [];
  if (Array.isArray(error)) return error.flatMap((entry) => trackerWarningTexts(entry, depth + 1));
  if (error instanceof Error) {
    const extra = error as Error & { announce?: unknown; tracker?: unknown; url?: unknown };
    return [error.message, ...trackerWarningTexts(extra.announce, depth + 1), ...trackerWarningTexts(extra.tracker, depth + 1), ...trackerWarningTexts(extra.url, depth + 1)].filter(Boolean);
  }
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    const texts: string[] = [];
    for (const key of ['message', 'announce', 'announceUrl', 'tracker', 'trackerUrl', 'url']) {
      if (key in record) texts.push(...trackerWarningTexts(record[key], depth + 1));
    }
    return texts;
  }
  return [];
}

/**
 * A warning/error blames the trackers whose URL its text names. When it names
 * none (most websocket tracker failures), every still-pending tracker takes
 * the error; trackers already reporting `ok` are left alone.
 */
export function applyTrackerWarning(
  states: ReadonlyMap<string, TrackerState>,
  error: unknown,
): Map<string, TrackerState> {
  const next = new Map(states);
  const texts = trackerWarningTexts(error);
  const matched = [...next.keys()].filter((url) => {
    const bare = url.endsWith('/') ? url.slice(0, -1) : url;
    return texts.some((text) => text.includes(url) || (bare !== url && text.includes(bare)));
  });
  if (matched.length) {
    for (const url of matched) next.set(url, 'error');
  } else {
    for (const [url, state] of next) {
      if (state === 'pending') next.set(url, 'error');
    }
  }
  return next;
}

function trackerPeerCountValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.length;
  if (value instanceof Map || value instanceof Set) return value.size;
  if (value && typeof value === 'object') return Object.keys(value).length;
  return null;
}

/**
 * Per-tracker peer counts from torrent-discovery internals
 * (`discovery.tracker._trackers[]`, each with `announceUrl` and, for websocket
 * trackers, a `peers` offer map). Best-effort only: any shape that is not
 * there at runtime yields no entry, and this never throws.
 */
export function trackerPeerCounts(discovery: unknown): Map<string, number> {
  const counts = new Map<string, number>();
  try {
    const root = discovery as { tracker?: { _trackers?: unknown }; _trackers?: unknown; trackers?: unknown } | null | undefined;
    const trackers = [root?.tracker?._trackers, root?._trackers, root?.trackers].find((candidate) => Array.isArray(candidate));
    if (!Array.isArray(trackers)) return counts;
    for (const entry of trackers) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      const url = typeof record.announceUrl === 'string' ? record.announceUrl
        : typeof record.url === 'string' ? record.url : null;
      if (!url) continue;
      const count = trackerPeerCountValue(record.peers);
      if (count !== null) counts.set(url, count);
    }
  } catch { /* internals moved: counts stay unknown */ }
  return counts;
}

function trackerPeerCountFor(counts: ReadonlyMap<string, number>, url: string): number | null {
  const direct = counts.get(url);
  if (direct !== undefined) return direct;
  const bare = url.endsWith('/') ? url.slice(0, -1) : url;
  return counts.get(bare) ?? counts.get(`${bare}/`) ?? null;
}

// WebTorrent's published types lag the browser runtime; keep the surface narrow.
type Torrent = {
  infoHash: string;
  magnetURI: string;
  name?: string;
  length?: number;
  announce?: string[];
  // torrent-discovery instance after discovery starts; shape is internal, read defensively.
  discovery?: unknown;
  numPeers: number;
  downloadSpeed: number;
  uploadSpeed: number;
  progress: number;
  ready?: boolean;
  files: Array<{ name: string; length: number; streamTo: (el: HTMLVideoElement) => HTMLVideoElement }>;
  wires?: Array<{ peerId: string; type: string }>;
  destroy: (cb?: () => void) => void;
  on: (event: string, handler: (...args: unknown[]) => void) => void;
};

/** Metadata sometimes lands a beat after the torrent object, so wait before failing. */
function waitForFiles(torrent: Torrent, timeoutMs: number): Promise<void> {
  if (torrent.files?.length) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    torrent.on('ready', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * WebTorrent seeding/joining behind a small interface.
 * File bytes never touch the Worker: pieces flow peer to peer.
 */
export class TorrentMedia {
  private client: WebTorrent | null = null;
  private server: unknown = null;
  private pendingServer: Promise<void> | null = null;
  private lifetime = new AbortController();
  private selection = 0;
  private joined = new Map<string, Torrent>();
  private seeded = new Map<string, Torrent>();
  // Per-torrent tracker states, keyed by the torrent object itself so cleanup
  // does not depend on the infoHash having landed yet. Deleted everywhere a
  // torrent is dropped, and cleared on dispose.
  private trackerStates = new Map<Torrent, Map<string, TrackerState>>();
  private activeMediaId: string | null = null;
  constructor(private readonly options: TorrentMediaOptions) {}
  private listeners = new Set<() => void>();

  status: MediaStatus = { state: 'idle' };

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setStatus(status: MediaStatus): void {
    this.status = status;
    for (const listener of this.listeners) listener();
  }

  private async ensureClient(signal: AbortSignal): Promise<WebTorrent> {
    if (!this.client) {
      const { default: WebTorrent } = await import('webtorrent/dist/webtorrent.min.js');
      signal.throwIfAborted();
      if (this.client) return this.client;
      this.client = new WebTorrent({ tracker: { announce: this.options.trackerUrls, rtcConfig: { iceServers: this.options.iceServers ?? [] } } });
      // WebTorrent emits 'error' for e.g. re-seeding a file already in the client;
      // without a listener that becomes an unhandled page error.
      const client = this.client;
      client.on('error', (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        // A background torrent's error must not tear down a healthy active stream:
        // once ready, only the active torrent's own join/play path reports failure.
        if (this.client === client && !signal.aborted && !message.includes('duplicate torrent') && this.status.state !== 'ready') {
          this.setStatus({ state: 'error', message });
        }
      });
    }
    return this.client;
  }

  private ensureServer(): Promise<void> {
    if (this.server) return Promise.resolve();
    if (this.pendingServer) return this.pendingServer;
    const signal = this.lifetime.signal;
    let waitingForWorker = true;
    let removeControllerListener: (() => void) | undefined;
    const pending = bounded<ServiceWorkerRegistration>(signal, 15_000, 'Service worker not ready', async (resolve, reject) => {
      try {
        if (!navigator.serviceWorker) throw new Error('Media requires HTTPS or localhost');
        const registration = await navigator.serviceWorker.register(this.options.serviceWorkerUrl);
        const active = await navigator.serviceWorker.ready;
        if (active.scope !== registration.scope) throw new Error('Streaming worker must cover this page');
        const workers = navigator.serviceWorker;
        const scriptURL = registration.installing?.scriptURL ?? registration.waiting?.scriptURL ?? registration.active?.scriptURL;
        if (!scriptURL) throw new Error('Streaming worker not installed');
        const controlled = () => {
          if (workers.controller?.scriptURL === scriptURL) resolve(registration);
        };
        if (!waitingForWorker) return;
        removeControllerListener = () => workers.removeEventListener('controllerchange', controlled);
        workers.addEventListener('controllerchange', controlled);
        controlled();
      } catch (error) { reject(error); }
    }).finally(() => {
      removeControllerListener?.();
      waitingForWorker = false;
    }).then(async (registration) => {
      const client = await this.ensureClient(signal);
      signal.throwIfAborted();
      client.createServer({ controller: registration });
      this.server = { ready: true };
    }).finally(() => {
      if (this.pendingServer === pending) this.pendingServer = null;
    });
    this.pendingServer = pending;
    return pending;
  }

  async seedLocalFile(file: File, checked?: Compat): Promise<MediaDescriptor> {
    const signal = this.lifetime.signal;
    if (!VIDEO_EXTENSIONS.test(file.name)) throw new Error('Pick an MP4/WebM video.');
    const compat = checked ?? await probeLocalFile(file);
    if (!compat.ok) throw new Error(compat.reason);
    signal.throwIfAborted();
    await this.ensureServer();
    signal.throwIfAborted();
    const client = this.client!;
    // Sharing the same file twice reuses the existing seed instead of erroring.
    const already = ((client as unknown as { torrents?: Torrent[] }).torrents ?? []).find(
      (candidate) => candidate.name === file.name && candidate.length === file.size,
    );
    if (already?.files?.length) return this.descriptorFor(already, file, compat.silent);
    let torrent = await this.seedOnce(client, file, signal);
    if (!torrent.files?.length) {
      // A descriptor replayed by the room made us join our own file first; that stub
      // never gets metadata and seeding reuses it, so drop it and hash again.
      torrent.destroy();
      this.joined.delete(torrent.infoHash);
      this.seeded.delete(torrent.infoHash);
      this.untrackTorrent(torrent);
      await new Promise((resolve) => setTimeout(resolve, 250));
      signal.throwIfAborted();
      torrent = await this.seedOnce(client, file, signal);
    }
    signal.throwIfAborted();
    return this.descriptorFor(torrent, file, compat.silent);
  }

  private seedOnce(client: WebTorrent, file: File, signal: AbortSignal): Promise<Torrent> {
    let candidate: Torrent | undefined;
    return bounded<Torrent>(signal, 120_000, 'File seeding timed out', (resolve, reject) => {
      candidate = client.seed(file, { announce: this.options.trackerUrls }, resolve);
      this.trackTorrent(candidate);
      candidate.on('error', reject);
    }).catch((error) => { candidate?.destroy(); this.untrackTorrent(candidate); throw error; });
  }

  /** Announce URLs a torrent is actually using, falling back to the configured trackers. */
  private announceUrlsOf(torrent: Torrent): string[] {
    const announce = torrent.announce;
    if (Array.isArray(announce)) {
      const urls = announce.filter((url): url is string => typeof url === 'string');
      if (urls.length) return urls;
    }
    return this.options.trackerUrls;
  }

  /**
   * Start deriving tracker states from a torrent's own events. Idempotent:
   * seeded/joined torrents are tracked from creation so an early
   * `trackerAnnounce` is not missed while metadata is still landing.
   */
  private trackTorrent(torrent: Torrent): void {
    if (this.trackerStates.has(torrent)) return;
    this.trackerStates.set(torrent, createTrackerStates(this.announceUrlsOf(torrent)));
    const applyWarning = (error: unknown) => {
      // Diagnostics must never break the torrent's own error path: this
      // listener runs ahead of the join/seed reject handler on 'error'.
      try {
        const states = this.trackerStates.get(torrent);
        if (states) this.trackerStates.set(torrent, applyTrackerWarning(states, error));
      } catch { /* keep prior states */ }
    };
    try {
      torrent.on('trackerAnnounce', () => {
        try {
          const states = this.trackerStates.get(torrent);
          if (states) this.trackerStates.set(torrent, applyTrackerAnnounce(states));
        } catch { /* keep prior states */ }
      });
      // Discovery warnings are re-emitted on the torrent; tracker failures
      // arrive there without a URL most of the time (see applyTrackerWarning).
      torrent.on('warning', applyWarning);
      torrent.on('error', applyWarning);
    } catch { /* states stay pending; debugSwarm defaults missing entries to pending */ }
  }

  private untrackTorrent(torrent: Torrent | undefined): void {
    if (torrent) this.trackerStates.delete(torrent);
  }

  private descriptorFor(torrent: Torrent, file: File, silent: boolean): MediaDescriptor {
    this.seeded.set(torrent.infoHash, torrent);
    this.joined.set(torrent.infoHash, torrent);
    this.trackTorrent(torrent);
    return {
      mediaId: torrent.infoHash,
      magnetURI: torrent.magnetURI,
      filename: file.name,
      sizeBytes: file.size,
      // The room gets to say "this film has no sound" without decoding it themselves.
      ...(silent ? { silent: true } : {}),
    };
  }

  private downloads = new Map<string, Promise<void>>();

  async joinMedia(media: MediaDescriptor): Promise<void> {
    const { magnetURI: magnet } = sanitizeMedia(media);
    if (this.joined.has(media.mediaId)) return;
    const existing = this.downloads.get(media.mediaId);
    if (existing) return existing;
    const signal = this.lifetime.signal;
    const pending = this.ensureServer().then(async () => {
      signal.throwIfAborted();
      let candidate: Torrent | undefined;
      const torrent = await bounded<Torrent>(signal, 25_000, 'No peer/metadata yet. Ask the sharer to stay online.', (resolve, reject) => {
        // The descriptor is sanitized to its infohash and name, so the tracker this
        // client is configured with is the only announce list a join ever uses.
        candidate = this.client!.add(magnet, { announce: this.options.trackerUrls }, resolve);
        this.trackTorrent(candidate);
        candidate.on('error', reject);
      }).catch((error) => { candidate?.destroy(); this.untrackTorrent(candidate); throw error; });
      signal.throwIfAborted();
      if (torrent.infoHash !== media.mediaId) {
        torrent.destroy();
        this.untrackTorrent(torrent);
        throw new Error('Mismatched torrent identity');
      }
      this.joined.set(media.mediaId, torrent);
      this.trackTorrent(torrent);
    }).finally(() => {
      if (this.downloads.get(media.mediaId) === pending) this.downloads.delete(media.mediaId);
    });
    this.downloads.set(media.mediaId, pending);
    return pending;
  }

  /** Point the shared <video> at the active media, or detach when null. */
  async setActiveMedia(media: MediaDescriptor | null): Promise<void> {
    const video = this.options.video();
    const selection = ++this.selection;
    if (!media) {
      if (this.activeMediaId) {
        video.pause();
        video.removeAttribute('src');
        video.load();
        this.activeMediaId = null;
      }
      this.setStatus({ state: 'idle' });
      return;
    }
    if (this.activeMediaId === media.mediaId) return;
    if (this.activeMediaId) {
      video.pause();
      video.removeAttribute('src');
      video.load();
      this.activeMediaId = null;
    }
    this.setStatus({ state: 'joining', mediaId: media.mediaId });
    try { await this.joinMedia(media); }
    catch (error) {
      if (selection !== this.selection) return;
      this.setStatus({ state: 'error', message: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    if (selection !== this.selection) return;
    const torrent = this.joined.get(media.mediaId);
    if (!torrent) {
      this.setStatus({ state: 'error', message: 'Media not available in this browser session' });
      return;
    }
    if (!torrent.files?.length) await waitForFiles(torrent, 20_000);
    if (selection !== this.selection) return;
    const files = torrent.files ?? [];
    const file = pickPlayableFile(files, media.filename);
    if (!file) {
      this.setStatus({ state: 'error', message: 'Torrent has no playable file yet' });
      return;
    }
    file.streamTo(video);
    video.load();
    this.activeMediaId = media.mediaId;
    this.setStatus({ state: 'ready', mediaId: media.mediaId });
  }

  /**
   * Start the same media over. A failed join left nothing behind; a stuck one is
   * dropped first so the next attempt is a real one, not a cache hit.
   */
  async retry(media: MediaDescriptor): Promise<void> {
    const torrent = this.joined.get(media.mediaId);
    if (torrent && !this.seeded.has(media.mediaId)) {
      torrent.destroy();
      this.joined.delete(media.mediaId);
      this.untrackTorrent(torrent);
    }
    this.activeMediaId = null;
    this.setStatus({ state: 'idle' });
    await this.setActiveMedia(media);
  }

  /** Test hook: live swarm links and per-torrent state, including trackers. */
  debugSwarm(): Array<{ mediaId: string; announce: string[]; numPeers: number; ready: boolean; wires: number; progress: number; trackers: TrackerStatus[] }> {
    return [...this.joined.entries()].map(([mediaId, torrent]) => {
      let peerCounts = new Map<string, number>();
      try { peerCounts = trackerPeerCounts(torrent.discovery); } catch { /* counts stay unknown */ }
      const states = this.trackerStates.get(torrent);
      return {
        mediaId,
        progress: torrent.progress,
        announce: Array.isArray((torrent as unknown as { announce?: string[] }).announce) ? (torrent as unknown as { announce: string[] }).announce : [],
        numPeers: torrent.numPeers,
        ready: !!torrent.ready,
        wires: torrent.wires?.length ?? 0,
        // Announce URLs the tracker-state map has not seen yet (the list grows
        // when parsed torrent data lands) are pending by definition.
        trackers: this.announceUrlsOf(torrent).map((url) => ({
          url,
          state: states?.get(url) ?? 'pending',
          peers: trackerPeerCountFor(peerCounts, url),
        })),
      };
    });
  }

  getPeers(): Array<{ mediaId: string; peerId: string; type: string }> {
    const peers: Array<{ mediaId: string; peerId: string; type: string }> = [];
    for (const [mediaId, torrent] of this.joined) {
      for (const wire of torrent.wires ?? []) {
        peers.push({ mediaId, peerId: wire.peerId, type: wire.type });
      }
    }
    return peers;
  }

  getStats(): MediaStats {
    const video = this.options.video();
    let buffered = 0;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.currentTime >= video.buffered.start(i) - 0.5) {
        buffered = video.buffered.end(i) - video.currentTime;
      }
    }
    const torrent = this.activeMediaId ? this.joined.get(this.activeMediaId) : null;
    return {
      peers: torrent?.numPeers ?? 0,
      downloadBps: torrent?.downloadSpeed ?? 0,
      uploadBps: torrent?.uploadSpeed ?? 0,
      bufferedSeconds: Math.max(0, buffered),
      progress: torrent?.progress ?? 0,
    };
  }

  dispose(): void {
    ++this.selection;
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.pendingServer = null;
    this.downloads.clear();
    const video = this.options.video();
    video.pause();
    video.removeAttribute('src');
    video.load();
    this.joined.clear();
    this.seeded.clear();
    this.trackerStates.clear();
    this.client?.destroy();
    this.client = null;
    this.server = null;
    this.activeMediaId = null;
    this.setStatus({ state: 'idle' });
  }
}

