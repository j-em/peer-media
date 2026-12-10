import { describe, expect, it } from 'bun:test';
import { createPeerMediaSession, summarizePeerStat, type PeerStatInput, type Rendezvous } from '../src/index';
import { ControlLinks } from '../src/controlLinks';
import {
  applyTrackerAnnounce,
  applyTrackerWarning,
  createTrackerStates,
  trackerPeerCounts,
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

  it('keeps an attributed error when a later announce clears the pending rest', () => {
    const warned = applyTrackerWarning(createTrackerStates(urls), 'wss://tracker-a.example refused');
    const announced = applyTrackerAnnounce(warned);
    expect(announced.get('wss://tracker-a.example')).toBe('error');
    expect(announced.get('wss://tracker-b.example')).toBe('ok');
  });
});

describe('trackerPeerCounts', () => {
  it('reads websocket tracker offer counts defensively', () => {
    const counts = trackerPeerCounts({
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
    expect(trackerPeerCounts(null).size).toBe(0);
    expect(trackerPeerCounts(undefined).size).toBe(0);
    expect(trackerPeerCounts({}).size).toBe(0);
    expect(trackerPeerCounts({ tracker: null }).size).toBe(0);
  });
});
