import { TorrentMedia } from './TorrentMedia';
import { ControlLinks } from './controlLinks';
import { decidePlayback } from './playback';
import type { Compat } from './compat';
import type { Rendezvous, RoomView } from './rendezvous';
import { advanceTimeline, emptyTimeline, projectedPosition, sampleClock, sanitizeMedia, type MediaAction, type MediaIntent, type Timeline } from './timeline';
import type { MediaDescriptor } from './descriptor';

export class PeerMediaError extends Error {
  constructor(readonly code: 'denied' | 'disconnected' | 'unavailable' | 'invalid' | 'probe', message: string) { super(message); }
}
export type SessionOptions = {
  video: HTMLVideoElement;
  rendezvous: Rendezvous;
  trackerUrls: string[];
  iceServers?: RTCIceServer[];
  serviceWorkerUrl: string;
  canControl(context: { peerId: string; action: MediaAction; room: string; policyRevision: number }): boolean;
};
const actions = ['share', 'play', 'pause', 'seek'];
type Pending = { resolve(): void; reject(error: unknown): void; timer: ReturnType<typeof setTimeout> };
type Status = 'idle' | 'connecting' | 'ready' | 'unavailable';

function readTimeline(value: unknown): Timeline | null {
  try {
    const t = value as Timeline;
    if (!Number.isSafeInteger(t.term) || t.term < 1 || !Number.isSafeInteger(t.seq) || t.seq < 0 ||
      typeof t.playback.playing !== 'boolean' || !Number.isFinite(t.playback.anchorMs) ||
      !Number.isFinite(t.playback.positionSeconds) || t.playback.positionSeconds < 0 || t.playback.positionSeconds > 604800) return null;
    if (t.lastAction && (typeof t.lastAction.id !== 'string' || t.lastAction.id.length > 80 || typeof t.lastAction.peerId !== 'string' ||
      !actions.includes(t.lastAction.action) || !Number.isSafeInteger(t.lastAction.policyRevision))) return null;
    return { ...t, media: t.media === null ? null : sanitizeMedia(t.media) };
  } catch { return null; }
}

export function createPeerMediaSession(options: SessionOptions) {
  const { video } = options;
  const transport = new TorrentMedia({ ...options, video: () => video });
  const now = () => performance.now();
  let timeline = emptyTimeline(0, now());
  let view: RoomView | null = null;
  let lastView: RoomView | null = null;
  let connection: ReturnType<Rendezvous['connect']> | undefined;
  let generation = 0;
  let disposed = false;
  let status: Status = 'idle';
  let offset = 0;
  let minRtt = Infinity;
  let lastPing = -Infinity;
  let ping: number | undefined;
  let correction = -Infinity;
  let explicitSeek = false;
  let autoplayBlocked = false;
  let lastPlay = -Infinity;
  let pendingPlay = false;
  let recovery: ReturnType<typeof setTimeout> | undefined;
  let survivor: Timeline | null = null;
  let readyTimeline = false;
  let joinResult: Pending | undefined;
  const pending = new Map<string, Pending>();
  const seen = new Map<string, { ok: boolean; message?: string }>();
  const listeners = new Set<() => void>();
  const makeSnapshot = () => ({ status, peerCount: view?.roster.length ?? 0, self: view?.self ?? null,
    coordinator: view?.roster[0] ?? null, media: timeline.media, playback: timeline.playback,
    lastAction: timeline.lastAction, transfer: transport.status, autoplayBlocked });
  let snapshot = makeSnapshot();
  function publish() { snapshot = makeSnapshot(); for (const listener of listeners) listener(); }
  const unsubscribe = transport.subscribe(publish);
  const expectedPosition = () => projectedPosition(timeline, now() + offset);
  const leader = () => !!view && view.self === view.roster[0];
  function allowed(peerId: string, action: MediaAction) {
    return !!view && view.roster.includes(peerId) && options.canControl({ peerId, action, room: view.room, policyRevision: view.policyRevision });
  }
  function settle(entry: Pending | undefined, error?: unknown) {
    if (!entry) return;
    clearTimeout(entry.timer);
    if (error) entry.reject(error); else entry.resolve();
  }
  function failPending() {
    for (const item of pending.values()) settle(item, new PeerMediaError('disconnected', 'Playback coordinator disconnected'));
    pending.clear();
  }
  function accept(next: Timeline, historical = false) {
    const replaced = next.media?.mediaId !== timeline.media?.mediaId;
    if (replaced || next.lastAction?.action === 'seek') explicitSeek = true;
    timeline = historical ? { ...next, lastAction: null } : next;
    if (replaced) void transport.setActiveMedia(timeline.media).catch(() => { /* transfer status reports failure */ });
    publish();
  }
  function sendSnapshot(peer: string, historical: boolean) {
    links.transmit(peer, { type: 'snapshot', timeline, historical, policy: view!.policyRevision });
  }
  function finishRecovery() {
    clearTimeout(recovery);
    recovery = undefined;
    if (!view || !leader()) return;
    if (survivor?.media) {
      accept({ ...survivor, term: view.term, seq: 0, lastAction: null,
        playback: { ...survivor.playback, playing: false, anchorMs: now() } }, true);
    } else {
      accept(emptyTimeline(view.term, now()), true);
    }
    readyTimeline = true;
    status = survivor?.media ? 'ready' : 'unavailable';
    for (const peer of view.roster.slice(1)) sendSnapshot(peer, true);
    publish();
  }
  function commit(peer: string, id: string, intent: MediaIntent, policy: number) {
    const key = JSON.stringify([peer, id]);
    const previous = seen.get(key);
    if (previous) return previous;
    let result: { ok: boolean; message?: string };
    try {
      if (!view || !leader() || !readyTimeline || policy !== view.policyRevision || !allowed(peer, intent.action)) throw new Error('Playback command denied');
      const next = advanceTimeline(timeline, intent, { id, peerId: peer, action: intent.action, policyRevision: policy }, now());
      status = 'ready';
      accept(next);
      for (const recipient of view.roster.slice(1)) sendSnapshot(recipient, false);
      result = { ok: true };
    } catch (error) { result = { ok: false, message: error instanceof Error ? error.message : 'Invalid playback command' }; }
    if (seen.size >= 1024) seen.delete(seen.keys().next().value!);
    seen.set(key, result);
    return result;
  }
  function synchronizeClock(peer: string) {
    ping = now();
    lastPing = ping;
    links.transmit(peer, { type: 'ping', at: ping });
  }
  const links = new ControlLinks({
    iceServers: options.iceServers ?? [],
    send: (signal) => connection?.send(signal),
    opened(peer) {
      if (leader()) {
        if (readyTimeline) sendSnapshot(peer, true);
        else links.transmit(peer, { type: 'recover' });
      } else { minRtt = Infinity; synchronizeClock(peer); }
    },
    closed() {
      if (leader()) return;
      readyTimeline = false;
      status = 'connecting';
      failPending();
      publish();
    },
    message(peer, data) {
      if (!view) return;
      try {
        const msg = JSON.parse(data);
        if (msg?.v !== 1) return;
        if (leader()) {
          if (msg.type === 'ping' && Number.isFinite(msg.at)) links.transmit(peer, { type: 'pong', at: msg.at, remote: now() });
          if (msg.type === 'survivor' && recovery) {
            const next = readTimeline(msg.timeline);
            if (next && next.term < view.term && (!survivor || next.term > survivor.term || (next.term === survivor.term && next.seq > survivor.seq))) {
              survivor = next;
              // A survivor answered: promoting now beats broadcasting an empty
              // timeline on a guessed timer while channels take seconds to open.
              finishRecovery();
            }
          }
          if (msg.type === 'command' && typeof msg.id === 'string' && msg.id.length <= 80 && actions.includes(msg.intent?.action)) {
            links.transmit(peer, { type: 'result', id: msg.id, ...commit(peer, msg.id, msg.intent, msg.policy) });
          }
          return;
        }
        if (peer !== view.roster[0]) return;
        if (msg.type === 'pong' && ping !== undefined && msg.at === ping && Number.isFinite(msg.remote)) {
          const sample = sampleClock(ping, now(), msg.remote);
          ping = undefined;
          if (sample.rttMs <= minRtt + 2) { minRtt = Math.min(sample.rttMs, minRtt); offset = sample.offsetMs; }
        }
        if (msg.type === 'recover' && timeline.term > 0 && timeline.term < view.term) {
          links.transmit(peer, { type: 'survivor', timeline: { ...timeline, playback: { ...timeline.playback,
            positionSeconds: expectedPosition(), playing: false } } });
        }
        if (msg.type === 'snapshot' && msg.policy === view.policyRevision) {
          const next = readTimeline(msg.timeline);
          if (!next || next.term !== view.term || (readyTimeline && next.seq <= timeline.seq)) return;
          if (!readyTimeline && timeline.term === next.term && next.seq < timeline.seq) return;
          if (!msg.historical && (!next.lastAction || next.lastAction.policyRevision !== view.policyRevision || !allowed(next.lastAction.peerId, next.lastAction.action))) return;
          status = 'ready';
          readyTimeline = true;
          accept(next, msg.historical === true);
        }
        if (msg.type === 'result' && typeof msg.ok === 'boolean') {
          settle(pending.get(msg.id), msg.ok ? undefined : new PeerMediaError('denied', String(msg.message ?? 'Command denied')));
          pending.delete(msg.id);
        }
      } catch { /* invalid peer frame */ }
    },
  });

  function updateView(next: RoomView | null) {
    if (next && (!next.roster.includes(next.self) || (lastView?.incarnation === next.incarnation && next.revision < lastView.revision))) return;
    const previous = lastView;
    const previousOffset = offset;
    const changed = next?.incarnation !== view?.incarnation || next?.term !== view?.term || next?.self !== view?.self;
    view = next;
    if (changed) {
      failPending();
      clearTimeout(recovery);
      recovery = undefined;
      ping = undefined;
      minRtt = Infinity;
      readyTimeline = false;
      status = 'connecting';
      if (next && previous?.incarnation !== next.incarnation) {
        accept(emptyTimeline(0, now()), true);
        seen.clear();
      }
      if (next && leader()) {
        offset = 0;
        if (next.term === 1 || timeline.term === next.term) {
          if (timeline.term !== next.term) accept(emptyTimeline(next.term, now()), true);
          readyTimeline = true;
          status = 'ready';
        } else {
          survivor = timeline.term > 0 ? { ...timeline, playback: { ...timeline.playback, positionSeconds: projectedPosition(timeline, now() + previousOffset) } } : null;
          // Wait for a survivor answer (finishRecovery fires on receipt); the timer
          // is only the bound for a room where nobody can answer. Solo: settle now.
          if (next.roster.length > 1) recovery = setTimeout(finishRecovery, 10_000);
          else finishRecovery();
        }
      }
    }
    if (next) lastView = next;
    links.update(next);
    if (next) {
      if (!changed && leader() && readyTimeline && previous?.policyRevision !== next.policyRevision) {
        for (const peer of next.roster.slice(1)) sendSnapshot(peer, true);
      }
      settle(joinResult); joinResult = undefined;
    }
    publish();
  }
  function tick() {
    if (view && !leader() && now() - lastPing > (minRtt === Infinity ? 250 : 2000)) synchronizeClock(view.roster[0]);
    if (!timeline.media || transport.status.state !== 'ready' || video.readyState < 1) return;
    if (!readyTimeline || !view) { video.pause(); return; }
    if (!leader() && minRtt === Infinity) return;
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null;
    const projected = expectedPosition();
    const target = duration === null ? projected : Math.min(projected, duration);
    const buffered: Array<[number, number]> = [];
    for (let i = 0; i < video.buffered.length; i++) buffered.push([video.buffered.start(i), video.buffered.end(i)]);
    if (explicitSeek) {
      const time = Math.min(target, duration ? Math.max(0, duration - 0.05) : target);
      explicitSeek = false;
      if (Math.abs(video.currentTime - time) > 0.05) { video.currentTime = time; correction = now(); }
    }
    const decision = decidePlayback({ playing: timeline.playback.playing && (duration === null || projected < duration), ended: video.ended,
      paused: video.paused, currentTime: video.currentTime, target, duration, buffered, nowMs: now(), lastCorrectionMs: correction });
    if (decision.pause) video.pause();
    if (!video.seeking && decision.seekTo !== null && now() - correction >= 1500) {
      const time = Math.max(0, decision.seekTo);
      if (Math.abs(video.currentTime - time) > 0.05) { correction = now(); video.currentTime = time; }
    }
    if (video.playbackRate !== decision.rate) video.playbackRate = decision.rate;
    if (decision.play && !video.seeking && !pendingPlay && now() - lastPlay > 500) {
      lastPlay = now();
      pendingPlay = true;
      const epoch = generation;
      void video.play().then(() => {
        if (generation === epoch && autoplayBlocked) { autoplayBlocked = false; publish(); }
      }, (error: DOMException) => {
        if (generation === epoch && error.name === 'NotAllowedError' && !autoplayBlocked) { autoplayBlocked = true; publish(); }
      }).finally(() => { if (generation === epoch) pendingPlay = false; });
    }
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  function leave() {
    generation++;
    clearInterval(timer);
    clearTimeout(recovery);
    recovery = undefined;
    connection?.close();
    connection = undefined;
    view = lastView = null;
    links.update(null);
    failPending();
    settle(joinResult, new PeerMediaError('disconnected', 'Room connection closed'));
    joinResult = undefined;
    status = 'idle';
    timeline = emptyTimeline(0, now());
    readyTimeline = false;
    offset = 0;
    minRtt = Infinity;
    lastPing = lastPlay = correction = -Infinity;
    pendingPlay = autoplayBlocked = false;
    explicitSeek = false;
    seen.clear();
    transport.dispose();
    video.playbackRate = 1;
    publish();
  }
  async function execute(intent: MediaIntent) {
    if (!view || !readyTimeline) throw new PeerMediaError('disconnected', 'Playback coordinator unavailable');
    if (!allowed(view.self, intent.action)) throw new PeerMediaError('denied', 'Playback command denied');
    const id = crypto.randomUUID();
    if (leader()) {
      const result = commit(view.self, id, intent, view.policyRevision);
      if (!result.ok) throw new PeerMediaError('invalid', result.message ?? 'Invalid command');
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new PeerMediaError('disconnected', 'Playback command timed out')); }, 5000);
      pending.set(id, { resolve, reject, timer });
      if (!links.transmit(view!.roster[0], { type: 'command', id, intent, policy: view!.policyRevision })) {
        settle(pending.get(id), new PeerMediaError('disconnected', 'Playback channel unavailable'));
        pending.delete(id);
      }
    });
  }
  function mediaId() {
    if (!timeline.media) throw new PeerMediaError('unavailable', 'No shared media');
    return timeline.media.mediaId;
  }
  return {
    async join(room: string) {
      if (disposed) throw new PeerMediaError('disconnected', 'Session disposed');
      leave();
      if (!room || room.length > 128) throw new PeerMediaError('invalid', 'Invalid room');
      status = 'connecting';
      const epoch = generation;
      const joined = new Promise<void>((resolve, reject) => {
        joinResult = { resolve, reject, timer: setTimeout(() => {
          joinResult = undefined;
          leave();
          reject(new PeerMediaError('disconnected', 'Room admission timed out'));
        }, 10000) };
      });
      try {
        connection = options.rendezvous.connect(room, {
          view: (next) => { if (generation === epoch && (!next || next.room === room)) updateView(next); },
          signal: (signal) => { if (generation === epoch) links.receive(signal); },
        });
      } catch (error) { settle(joinResult, error); joinResult = undefined; leave(); }
      if (generation === epoch) timer = setInterval(tick, 100);
      publish();
      await joined;
    },
    async share(file: File, checked?: Compat) {
      if (!view || !readyTimeline) throw new PeerMediaError('disconnected', 'Playback coordinator unavailable');
      if (!allowed(view.self, 'share')) throw new PeerMediaError('denied', 'Share command denied');
      const epoch = generation;
      const media = await transport.seedLocalFile(file, checked);
      if (epoch !== generation) throw new PeerMediaError('disconnected', 'Room changed');
      await execute({ action: 'share', media });
    },
    /**
     * Put an already-seeded descriptor on the shared screen. `share()` is the normal
     * path; a host page may use this to republish or to drive a test without a swarm.
     */
    async publish(media: MediaDescriptor) {
      await execute({ action: 'share', media: sanitizeMedia(media) });
    },
    async play() { await execute({ action: 'play', mediaId: mediaId() }); },
    async pause() { await execute({ action: 'pause', mediaId: mediaId() }); },
    async seek(seconds: number) { await execute({ action: 'seek', mediaId: mediaId(), seconds }); },
    async retry() { mediaId(); await transport.retry(timeline.media!); },
    leave,
    dispose() { if (!disposed) { disposed = true; leave(); unsubscribe(); listeners.clear(); } },
    expectedPosition,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
    getStats: () => ({ ...transport.getStats(), controlRttMs: minRtt === Infinity ? null : minRtt, controlClockOffsetMs: offset }),
    getPeers: () => transport.getPeers(),
    getPeerStats: () => links.peerStats(),
    debugSwarm: () => transport.debugSwarm(),
  };
}
