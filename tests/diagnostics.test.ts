import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { createPeerMediaSession, summarizePeerStat, type PeerStatInput, type Rendezvous } from '../src/index';
import { ControlLinks } from '../src/controlLinks';
import {
  applyTrackerAnnounce,
  applyTrackerWarning,
  createTrackerStates,
  TorrentMedia,
  trackerOfferCounts,
  TrackerStateTracker,
} from '../src/TorrentMedia';

const states = { connectionState: 'connected', iceConnectionState: 'completed', dataChannelState: 'open' };

const succeededPair: PeerStatInput[] = [
  { type: 'local-candidate', id: 'l1', candidateType: 'srflx' },
  { type: 'remote-candidate', id: 'r1', candidateType: 'relay' },
  { type: 'candidate-pair', id: 'p0', nominated: true, state: 'inProgress', localId: 'l1', remoteId: 'r1', protocol: 'tcp', currentRoundTripTime: 9 },
  { type: 'candidate-pair', id: 'p1', nominated: true, state: 'succeeded', localId: 'l1', remoteId: 'r1', protocol: 'udp', currentRoundTripTime: 0.0423, packetsLost: 3 },
];

describe('summarizePeerStat', () => {
  it('resolves the succeeded nominated pair against candidate stats', () => {
    const stat = summarizePeerStat('peer-1', states, succeededPair);
    expect(stat).toEqual({
      peerId: 'peer-1',
      ...states,
      pair: { localType: 'srflx', remoteType: 'relay', protocol: 'udp', rttMs: 42, packetsLost: 3 },
    });
  });

  it('accepts any iterable of plain stats', () => {
    const stat = summarizePeerStat('peer-1', states, new Set(succeededPair));
    expect(stat.pair?.rttMs).toBe(42);
  });

  it('reports pair null when no nominated pair exists', () => {
    expect(summarizePeerStat('peer-1', states, []).pair).toBeNull();
    const unnominated = succeededPair.map((entry) => ({ ...entry, nominated: false }));
    expect(summarizePeerStat('peer-1', states, unnominated).pair).toBeNull();
  });

  it('turns missing or non-numeric fields into nulls, never NaN', () => {
    const stat = summarizePeerStat('peer-1', states, [
      { type: 'candidate-pair', id: 'p1', nominated: true, state: 'succeeded', localId: 'gone', remoteId: 'also-gone', currentRoundTripTime: NaN },
    ]);
    expect(stat.pair).toEqual({ localType: null, remoteType: null, protocol: null, rttMs: null, packetsLost: null });
  });
});

describe('ControlLinks.peerStats', () => {
  it('isolates a peer whose getStats rejects', async () => {
    const links = new ControlLinks({
      iceServers: [],
      send() {},
      opened() {},
      closed() {},
      message() {},
    });
    const injected = (links as unknown as { links: Map<string, unknown> }).links;
    injected.set('good', {
      pc: {
        connectionState: 'connected',
        iceConnectionState: 'completed',
        getStats: async () => new Map(succeededPair.map((entry) => [entry.id, entry])),
      },
      ice: [],
      work: Promise.resolve(),
    });
    injected.set('bad', {
      pc: {
        connectionState: 'connected',
        iceConnectionState: 'completed',
        getStats: async () => { throw new Error('closed'); },
      },
      channel: { readyState: 'open' },
      ice: [],
      work: Promise.resolve(),
    });

    const stats = await links.peerStats();
    expect(stats).toHaveLength(2);
    expect(stats[0]?.pair).toMatchObject({ localType: 'srflx', remoteType: 'relay', protocol: 'udp', rttMs: 42 });
    expect(stats[1]).toEqual({ peerId: 'bad', ...states, pair: null });
  });
});

describe('session getPeerStats', () => {
  it('resolves with no live links', async () => {
    const rendezvous: Rendezvous = { connect: () => ({ send() {}, close() {} }) };
    const video = { pause() {}, load() {}, removeAttribute() {}, playbackRate: 1 } as unknown as HTMLVideoElement;
    const session = createPeerMediaSession({
      video,
      rendezvous,
      canControl: () => true,
      trackerUrls: ['wss://localhost:8000'],
      serviceWorkerUrl: '/webtorrent-sw.js',
    });
    try {
      await expect(session.getPeerStats()).resolves.toEqual([]);
    } finally {
      session.dispose();
    }
  });
});

describe('tracker state derivation', () => {
  const urls = ['wss://tracker-a.example', 'wss://tracker-b.example'];

  it('starts pending and turns ok on the first announce, without mutating prior state', () => {
    const pending = createTrackerStates(urls);
    expect([...pending.values()]).toEqual(['pending', 'pending']);
    const announced = applyTrackerAnnounce(pending);
    expect([...announced.values()]).toEqual(['ok', 'ok']);
    expect([...pending.values()]).toEqual(['pending', 'pending']);
  });

  it('blames only the tracker named in a warning', () => {
    const announced = applyTrackerAnnounce(createTrackerStates(urls));
    const warned = applyTrackerWarning(announced, new Error('failed to reach wss://tracker-b.example (timeout)'));
    expect(warned.get('wss://tracker-a.example')).toBe('ok');
    expect(warned.get('wss://tracker-b.example')).toBe('error');
  });

  it('reads tracker URLs out of an error array', () => {
    const warned = applyTrackerWarning(createTrackerStates(urls), [new Error('bad tracker wss://tracker-a.example')]);
    expect(warned.get('wss://tracker-a.example')).toBe('error');
    expect(warned.get('wss://tracker-b.example')).toBe('pending');
  });

  it('marks still-pending trackers error on an unattributed warning, leaving ok ones alone', () => {
    const pending = createTrackerStates(urls);
    const warned = applyTrackerWarning(pending, new Error('Connection error: socket closed'));
    expect([...warned.values()]).toEqual(['error', 'error']);

    const announced = applyTrackerAnnounce(createTrackerStates(urls));
    const afterOk = applyTrackerWarning(announced, new Error('Connection error: socket closed'));
    expect([...afterOk.values()]).toEqual(['ok', 'ok']);
  });

  it('recovers from an attributed error on a later announce', () => {
    const warned = applyTrackerWarning(createTrackerStates(urls), 'wss://tracker-a.example refused');
    expect(warned.get('wss://tracker-a.example')).toBe('error');
    const announced = applyTrackerAnnounce(warned);
    expect(announced.get('wss://tracker-a.example')).toBe('ok');
    expect(announced.get('wss://tracker-b.example')).toBe('ok');
  });

  it('recovers from unattributed errors on a later announce too', () => {
    const warned = applyTrackerWarning(createTrackerStates(urls), new Error('Connection error: socket closed'));
    expect([...warned.values()]).toEqual(['error', 'error']);
    const announced = applyTrackerAnnounce(warned);
    expect([...announced.values()]).toEqual(['ok', 'ok']);
  });
});

describe('trackerOfferCounts', () => {
  it('reads websocket tracker offer counts defensively', () => {
    const counts = trackerOfferCounts({
      tracker: {
        _trackers: [
          { announceUrl: 'wss://tracker-a.example', peers: { one: {}, two: {} } },
          { announceUrl: 'wss://tracker-b.example' },
          'junk',
        ],
      },
    });
    expect(counts.get('wss://tracker-a.example')).toBe(2);
    expect(counts.has('wss://tracker-b.example')).toBe(false);
  });

  it('never throws on absent internals', () => {
    expect(trackerOfferCounts(null).size).toBe(0);
    expect(trackerOfferCounts(undefined).size).toBe(0);
    expect(trackerOfferCounts({}).size).toBe(0);
    expect(trackerOfferCounts({ tracker: null }).size).toBe(0);
  });
});

class FakeTorrent extends EventEmitter {
  destroyed = false;
  constructor(public announce: string[], public discovery: unknown = undefined) { super(); }
  destroy() { this.destroyed = true; }
}

const trackerUrls = ['wss://tracker-a.example', 'wss://tracker-b.example'];

describe('TrackerStateTracker wiring', () => {
  it('pending -> ok on announce, warning attribution, then error recovery on announce', () => {
    const trackers = new TrackerStateTracker(trackerUrls);
    const torrent = new FakeTorrent(trackerUrls);
    trackers.track(torrent);
    expect(trackers.statusesFor(torrent).map((status) => status.state)).toEqual(['pending', 'pending']);

    torrent.emit('trackerAnnounce');
    expect(trackers.statusesFor(torrent).map((status) => status.state)).toEqual(['ok', 'ok']);

    torrent.emit('warning', new Error('failed to reach wss://tracker-b.example (timeout)'));
    expect(trackers.statusesFor(torrent).map((status) => status.state)).toEqual(['ok', 'error']);

    torrent.emit('trackerAnnounce');
    expect(trackers.statusesFor(torrent).map((status) => status.state)).toEqual(['ok', 'ok']);
  });

  it('an unattributed error while pending recovers on the next announce', () => {
    const trackers = new TrackerStateTracker(trackerUrls);
    const torrent = new FakeTorrent(trackerUrls);
    trackers.track(torrent);
    torrent.emit('error', new Error('Connection error: socket closed'));
    expect(trackers.statusesFor(torrent).map((status) => status.state)).toEqual(['error', 'error']);
    torrent.emit('trackerAnnounce');
    expect(trackers.statusesFor(torrent).map((status) => status.state)).toEqual(['ok', 'ok']);
  });

  it('reports peersOffered from discovery offer counts, with no peers field', () => {
    const trackers = new TrackerStateTracker(trackerUrls);
    const torrent = new FakeTorrent(trackerUrls, {
      tracker: { _trackers: [{ announceUrl: trackerUrls[0], peers: { offer1: {}, offer2: {} } }] },
    });
    trackers.track(torrent);
    const [first, second] = trackers.statusesFor(torrent);
    expect(first).toEqual({ url: trackerUrls[0], state: 'pending', peersOffered: 2 });
    expect(second?.peersOffered).toBeNull();
    expect(first && 'peers' in first).toBe(false);
  });

  it('untrack drops state, later events do not resurrect it, and clear drops everything', () => {
    const trackers = new TrackerStateTracker(trackerUrls);
    const dropped = new FakeTorrent(trackerUrls);
    const kept = new FakeTorrent(trackerUrls);
    trackers.track(dropped);
    trackers.track(kept);

    trackers.untrack(dropped);
    expect(trackers.has(dropped)).toBe(false);
    dropped.emit('trackerAnnounce');
    dropped.emit('warning', new Error('wss://tracker-a.example down'));
    expect(trackers.has(dropped)).toBe(false);
    expect(trackers.has(kept)).toBe(true);

    trackers.clear();
    expect(trackers.has(kept)).toBe(false);
  });

  it('discarding a duplicate candidate leaves the existing torrent tracked and unaffected', () => {
    const trackers = new TrackerStateTracker(trackerUrls);
    const existing = new FakeTorrent(trackerUrls);
    const duplicate = new FakeTorrent(trackerUrls);
    trackers.track(existing);
    trackers.track(duplicate);
    duplicate.emit('trackerAnnounce');

    duplicate.destroy();
    trackers.untrack(duplicate);
    expect(trackers.has(duplicate)).toBe(false);
    expect(trackers.has(existing)).toBe(true);
    expect(trackers.statusesFor(existing).map((status) => status.state)).toEqual(['pending', 'pending']);

    duplicate.emit('warning', new Error('wss://tracker-a.example down'));
    existing.emit('trackerAnnounce');
    expect(trackers.statusesFor(existing).map((status) => status.state)).toEqual(['ok', 'ok']);
  });
});

describe('TorrentMedia tracker wiring', () => {
  function fixture() {
    const video = { pause() {}, removeAttribute() {}, load() {} } as unknown as HTMLVideoElement;
    return new TorrentMedia({ video: () => video, trackerUrls, serviceWorkerUrl: '/webtorrent-sw.js' });
  }

  it('drives debugSwarm trackers from torrent events and clears them on dispose', () => {
    const transport = fixture();
    const torrent = new FakeTorrent(trackerUrls, {
      tracker: { _trackers: [{ announceUrl: trackerUrls[0], peers: { offer1: {} } }] },
    });
    const priv = transport as unknown as {
      joined: Map<string, unknown>;
      trackerStates: TrackerStateTracker;
      trackTorrent(torrent: unknown): void;
    };
    priv.joined.set('a'.repeat(40), torrent);
    priv.trackTorrent(torrent);

    expect(transport.debugSwarm()[0]?.trackers).toEqual([
      { url: trackerUrls[0], state: 'pending', peersOffered: 1 },
      { url: trackerUrls[1], state: 'pending', peersOffered: null },
    ]);

    torrent.emit('trackerAnnounce');
    torrent.emit('warning', new Error(`down ${trackerUrls[1]}`));
    expect(transport.debugSwarm()[0]?.trackers.map((status) => status.state)).toEqual(['ok', 'error']);

    torrent.emit('trackerAnnounce');
    expect(transport.debugSwarm()[0]?.trackers.map((status) => status.state)).toEqual(['ok', 'ok']);

    transport.dispose();
    expect(transport.debugSwarm()).toEqual([]);
    expect(priv.trackerStates.has(torrent)).toBe(false);
  });

  it('seedOnce untracks the duplicate candidate when seeding resolves to the existing torrent', async () => {
    const transport = fixture();
    const existing = new FakeTorrent(trackerUrls);
    const candidate = new FakeTorrent(trackerUrls);
    const client = {
      seed(_file: File, _options: unknown, onseed: (torrent: FakeTorrent) => void) {
        queueMicrotask(() => onseed(existing));
        return candidate;
      },
    };
    const priv = transport as unknown as {
      seedOnce(client: unknown, file: File, signal: AbortSignal): Promise<FakeTorrent>;
      trackerStates: TrackerStateTracker;
    };
    const resolved = await priv.seedOnce(client, new File(['x'], 'clip.webm'), new AbortController().signal);
    expect(resolved).toBe(existing);
    expect(priv.trackerStates.has(candidate)).toBe(false);
  });
});
