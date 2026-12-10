import type { RoomView, Signal, SignalEnvelope } from './rendezvous';

type Link = { pc: RTCPeerConnection; channel?: RTCDataChannel; ice: RTCIceCandidateInit[]; work: Promise<void>; watchdog?: ReturnType<typeof setTimeout> };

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
