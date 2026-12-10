// Minimal WebTorrent typings: the published package ships no .d.ts and its
// browser API surface is small enough to describe locally.
declare module 'webtorrent/dist/webtorrent.min.js' {
  export type WebTorrentFile = {
    name: string;
    length: number;
    streamTo(element: HTMLVideoElement): HTMLVideoElement;
    get streamURL(): string;
  };

  export type WebTorrentTorrent = {
    infoHash: string;
    magnetURI: string;
    announce?: string[];
    // torrent-discovery instance; internal shape, read defensively at runtime.
    discovery?: unknown;
    numPeers: number;
    downloadSpeed: number;
    uploadSpeed: number;
    progress: number;
    files: WebTorrentFile[];
    destroy(callback?: () => void): void;
    on(event: string, handler: (...args: unknown[]) => void): void;
  };

  export default class WebTorrent {
    constructor(options?: Record<string, unknown>);
    torrents: WebTorrentTorrent[];
    seed(input: File | Blob, onseed: (torrent: WebTorrentTorrent) => void): WebTorrentTorrent;
    seed(input: File | Blob, options: unknown, onseed: (torrent: WebTorrentTorrent) => void): WebTorrentTorrent;
    add(torrentId: string, options: unknown, ontorrent: (torrent: WebTorrentTorrent) => void): WebTorrentTorrent;
    get(torrentId: string): WebTorrentTorrent | null;
    createServer(options: { controller: ServiceWorkerRegistration }): unknown;
    destroy(callback?: () => void): void;
    on(event: string, handler: (...args: unknown[]) => void): void;
  }
}
