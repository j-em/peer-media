import type { createPeerMediaSession } from './session';

export { probeLocalFile, probeLocalFileDetailed, compatOf, assembleProbeResult, COMPAT_TIMEOUT_MS, type Compat, type ProbeOutcome, type DetailedProbeResult } from './compat';
export { summarizePeerStat, type PeerStat, type PeerStatInput, type PeerLinkStates } from './controlLinks';
// TorrentMedia stays internal: hosts drive the session, which owns transport,
// coordinator election and clock sync. Direct transport use bypasses all three.
export type { MediaDescriptor } from './descriptor';
export { magnetForConfiguredTracker } from './magnet';
export { pickPlayableFile, VIDEO_EXTENSIONS } from './playableFile';
export { decidePlayback, type PlaybackDecision, type PlaybackInput } from './playback';
export { createPeerMediaSession, PeerMediaError, type SessionOptions } from './session';
export type { MediaAction, MediaIntent, Timeline } from './timeline';
/** The live session a host page keeps for its room. */
export type PeerMediaSession = ReturnType<typeof createPeerMediaSession>;
/** One render-ready view of the session: media, playback, transfer and control. */
export type PeerMediaSnapshot = ReturnType<PeerMediaSession['getSnapshot']>;
export type { Rendezvous, RoomView, Signal, SignalEnvelope } from './rendezvous';
