import type { RoomView, Signal, SignalEnvelope } from './rendezvous';

type Link = { pc: RTCPeerConnection; channel?: RTCDataChannel; ice: RTCIceCandidateInit[]; work: Promise<void>; watchdog?: ReturnType<typeof setTimeout> };

/** Diagnostics view of one live control link, for a host network inspector. */
export type PeerStat = {
  peerId: string;
  connectionState: string;
  iceConnectionState: string;
  dataChannelState: string | null;
  pair: {
    localType: string | null;
    remoteType: string | null;
    protocol: string | null;
    rttMs: number | null;
    packetsLost: number | null;
  } | null;
};

/** Plain candidate stats only: what `RTCPeerConnection.getStats()` is reduced to, so the summarizer needs no RTC objects. */
export type PeerStatInput = {
  type?: string;
  id?: string;
  localId?: string;
  remoteId?: string;
  nominated?: boolean;
  state?: string;
  candidateType?: string;
  protocol?: string;
  currentRoundTripTime?: number;
  packetsLost?: number;
};

/** Synchronous link states the summarizer carries through untouched. */
export type PeerLinkStates = {
  connectionState: string;
  iceConnectionState: string;
  dataChannelState: string | null;
};

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Summarize one peer's stats report into a `PeerStat`. Pure: the nominated
 * candidate-pair (preferring a succeeded one) is resolved against the local
 * and remote candidate stats by id. Missing or non-numeric fields become
 * null, never NaN.
 */
export function summarizePeerStat(
  peerId: string,
  states: PeerLinkStates,
  stats: Iterable<PeerStatInput>,
): PeerStat {
  const entries = [...stats];
  const byId = new Map<string, PeerStatInput>();
  for (const entry of entries) {
    if (entry && typeof entry.id === 'string') byId.set(entry.id, entry);
  }
  const pairs = entries.filter((entry) => entry?.type === 'candidate-pair' && entry.nominated === true);
  const pairStat = pairs.find((entry) => entry.state === 'succeeded') ?? pairs[0];
  if (!pairStat) {
    return { peerId, ...states, pair: null };
  }
  const local = pairStat.localId ? byId.get(pairStat.localId) : undefined;
  const remote = pairStat.remoteId ? byId.get(pairStat.remoteId) : undefined;
  const rtt = finiteNumber(pairStat.currentRoundTripTime);
  return {
    peerId,
    ...states,
    pair: {
      localType: stringOrNull(local?.candidateType),
      remoteType: stringOrNull(remote?.candidateType),
      protocol: stringOrNull(pairStat.protocol) ?? stringOrNull(local?.protocol) ?? stringOrNull(remote?.protocol),
      rttMs: rtt === null ? null : Math.round(rtt * 1000),
      packetsLost: finiteNumber(pairStat.packetsLost),
    },
  };
}

function plainStats(report: RTCStatsReport): PeerStatInput[] {
  const out: PeerStatInput[] = [];
  for (const entry of report.values()) {
    // Pick by name: stat objects are not reliably spreadable across browsers,
    // and this TS lib's RTC stat types do not name every field we read.
    const stat = entry as unknown as PeerStatInput;
    out.push({
      type: stat.type,
      id: stat.id,
      localId: stat.localId,
      remoteId: stat.remoteId,
      nominated: stat.nominated,
      state: stat.state,
      candidateType: stat.candidateType,
      protocol: stat.protocol,
      currentRoundTripTime: stat.currentRoundTripTime,
      packetsLost: stat.packetsLost,
    });
  }
  return out;
}

/** One ordered, reliable control channel per viewer. Only the coordinator offers. */
export class ControlLinks {
  private links = new Map<string, Link>();
  private view: RoomView | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(private options: {
    iceServers: RTCIceServer[];
    send(signal: SignalEnvelope): void;
    opened(peer: string): void;
    closed(peer: string): void;
    message(peer: string, data: string): void;
  }) {}

  update(view: RoomView | null) {
    if (view?.incarnation !== this.view?.incarnation || view?.term !== this.view?.term || view?.self !== this.view?.self) this.clear();
    this.view = view;
    for (const peer of this.links.keys()) if (!this.allowed(peer)) this.drop(peer);
    this.offerMissing();
  }

  private allowed(peer: string) {
    const view = this.view;
    return view && view.self !== peer && view.roster.includes(peer) && (view.self === view.roster[0] || peer === view.roster[0]);
  }

  private offerMissing() {
    const view = this.view;
    if (!view || view.self !== view.roster[0]) return;
    for (const peer of view.roster.slice(1)) {
      if (this.links.has(peer)) continue;
      const link = this.create(peer);
      this.bind(peer, link, link.pc.createDataChannel('peer-media-v1'));
      this.queue(peer, link, async () => {
        await link.pc.setLocalDescription(await link.pc.createOffer());
        this.send(peer, link, { description: link.pc.localDescription!.toJSON() });
      });
    }
  }

  private send(peer: string, link: Link, signal: Signal) {
    if (this.view && this.links.get(peer) === link) this.options.send({ peer, signal, incarnation: this.view.incarnation, term: this.view.term });
  }

  private create(peer: string) {
    const pc = new RTCPeerConnection({ iceServers: this.options.iceServers });
    const link: Link = { pc, work: Promise.resolve(), ice: [] };
    this.links.set(peer, link);
    pc.onicecandidate = ({ candidate }) => { if (candidate) this.send(peer, link, { candidate: candidate.toJSON() }); };
    pc.ondatachannel = ({ channel }) => this.bind(peer, link, channel);
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') this.fail(peer, link); };
    // A handshake can be lost at the far end (a viewer that had not opened its session
    // yet, a dropped relay frame). With no answer the channel never opens and no event
    // fires, so a link that never hears back is rebuilt quickly. Once an answer has
    // arrived the peers are negotiating, and a busy machine can take many seconds:
    // tearing that down only throws away the progress it was making.
    const started = Date.now();
    const watch = () => {
      if (this.links.get(peer) !== link || link.channel?.readyState === 'open') return;
      const waited = Date.now() - started;
      const state = link.pc.connectionState;
      if (state === 'failed' || state === 'closed' || (!link.pc.remoteDescription && waited >= 4000) || waited >= 30_000) {
        this.fail(peer, link);
        return;
      }
      link.watchdog = setTimeout(watch, 2000);
    };
    link.watchdog = setTimeout(watch, 4000);
    return link;
  }

  private bind(peer: string, link: Link, channel: RTCDataChannel) {
    if (channel.label !== 'peer-media-v1' || link.channel || this.links.get(peer) !== link) { channel.close(); return; }
    link.channel = channel;
    channel.onopen = () => { if (this.links.get(peer) === link) this.options.opened(peer); };
    channel.onclose = () => this.fail(peer, link);
    channel.onmessage = ({ data }) => {
      if (this.links.get(peer) === link && typeof data === 'string' && data.length <= 16384) this.options.message(peer, data);
    };
  }

  private queue(peer: string, link: Link, run: () => Promise<void>) {
    link.work = link.work.then(async () => { if (this.links.get(peer) === link) await run(); }).catch(() => this.fail(peer, link));
  }

  receive({ peer, incarnation, term, signal }: SignalEnvelope) {
    const view = this.view;
    if (!view || !this.allowed(peer) || view.incarnation !== incarnation || view.term !== term || !signal) return;
    const leader = view.self === view.roster[0];
    if ('description' in signal && signal.description?.type !== (leader ? 'answer' : 'offer')) return;
    if (!leader && 'description' in signal && this.links.get(peer)?.pc.remoteDescription) this.drop(peer);
    const link = this.links.get(peer) ?? (!leader ? this.create(peer) : undefined);
    if (!link) return;
    this.queue(peer, link, async () => {
      if ('description' in signal) {
        await link.pc.setRemoteDescription(signal.description);
        for (const ice of link.ice.splice(0)) await link.pc.addIceCandidate(ice);
        if (!leader) {
          await link.pc.setLocalDescription(await link.pc.createAnswer());
          this.send(peer, link, { description: link.pc.localDescription!.toJSON() });
        }
      } else if ('candidate' in signal && signal.candidate) {
        if (link.pc.remoteDescription) await link.pc.addIceCandidate(signal.candidate);
        else if (link.ice.length < 128) link.ice.push(signal.candidate);
      }
    });
  }

  transmit(peer: string, message: object): boolean {
    const channel = this.links.get(peer)?.channel;
    if (channel?.readyState !== 'open' || channel.bufferedAmount > 65536) return false;
    try { channel.send(JSON.stringify({ v: 1, ...message })); return true; } catch { return false; }
  }

  /**
   * Snapshot every live link's WebRTC stats. A peer whose connection is
   * closed or whose `getStats()` rejects still appears, with the states
   * read synchronously and `pair: null`; one bad peer never fails the call.
   */
  async peerStats(): Promise<PeerStat[]> {
    const snapshot = [...this.links.entries()];
    return Promise.all(snapshot.map(async ([peerId, link]) => {
      let states: PeerLinkStates = { connectionState: 'closed', iceConnectionState: 'closed', dataChannelState: null };
      try {
        states = {
          connectionState: link.pc.connectionState,
          iceConnectionState: link.pc.iceConnectionState,
          dataChannelState: link.channel?.readyState ?? null,
        };
      } catch { /* keep the closed defaults above */ }
      try {
        return summarizePeerStat(peerId, states, plainStats(await link.pc.getStats()));
      } catch {
        return summarizePeerStat(peerId, states, []);
      }
    }));
  }

  private fail(peer: string, link: Link) {
    if (this.links.get(peer) !== link) return;
    this.drop(peer);
    this.options.closed(peer);
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.offerMissing(), 500);
  }

  private drop(peer: string) {
    const link = this.links.get(peer);
    this.links.delete(peer);
    if (link?.watchdog) clearTimeout(link.watchdog);
    link?.channel?.close();
    link?.pc.close();
  }

  private clear() {
    clearTimeout(this.retry);
    for (const peer of this.links.keys()) this.drop(peer);
  }
}
