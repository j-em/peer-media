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

// WebTorrent's published types lag the browser runtime; keep the surface narrow.
type Torrent = {
  infoHash: string;
  magnetURI: string;
  name?: string;
  length?: number;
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
      candidate.on('error', reject);
    }).catch((error) => { candidate?.destroy(); throw error; });
  }

  private descriptorFor(torrent: Torrent, file: File, silent: boolean): MediaDescriptor {
    this.seeded.set(torrent.infoHash, torrent);
    this.joined.set(torrent.infoHash, torrent);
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
        candidate.on('error', reject);
      }).catch((error) => { candidate?.destroy(); throw error; });
      signal.throwIfAborted();
      if (torrent.infoHash !== media.mediaId) {
        torrent.destroy();
        throw new Error('Mismatched torrent identity');
      }
      this.joined.set(media.mediaId, torrent);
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
    }
    this.activeMediaId = null;
    this.setStatus({ state: 'idle' });
    await this.setActiveMedia(media);
  }

  /** Test hook: live swarm links and per-torrent state, including trackers. */
  debugSwarm(): Array<{ mediaId: string; announce: string[]; numPeers: number; ready: boolean; wires: number; progress: number }> {
    return [...this.joined.entries()].map(([mediaId, torrent]) => ({
      mediaId,
      progress: torrent.progress,
      announce: Array.isArray((torrent as unknown as { announce?: string[] }).announce) ? (torrent as unknown as { announce: string[] }).announce : [],
      numPeers: torrent.numPeers,
      ready: !!torrent.ready,
      wires: torrent.wires?.length ?? 0,
    }));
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
    this.client?.destroy();
    this.client = null;
    this.server = null;
    this.activeMediaId = null;
    this.setStatus({ state: 'idle' });
  }
}

