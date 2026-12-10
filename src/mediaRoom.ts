/**
 * The room's media rendezvous, as pure arithmetic. A host owns storage and sockets;
 * this module decides who coordinates playback, when the term and
 * policy revision move, and which relay frames are allowed.
 *
 * Rules the room promises its clients:
 * - The coordinator is the earliest admitted live socket. A later join never preempts it.
 * - The term moves only when the roster changes the coordinator, or when the room
 *   empties. A browser's own WebRTC timeout is never a departure.
 * - The incarnation is minted when the room empties: media from the previous room can
 *   never be mistaken for this one.
 * - The policy revision moves when who-may-control changes, and never otherwise.
 */
export type MediaRoomState = {
  incarnation: string;
  /** Monotonic across hibernation; clients drop anything older than what they hold. */
  revision: number;
  term: number;
  policyRevision: number;
  /** The identity of whoever orders playback; empty while the room is empty. */
  coordinator: string;
  /** Display-only filename summary, for the sign out in the woods. */
  nowPlaying: string | null;
  /** The control policy the revision describes: mode and host. */
  policy: string;
  /** The roster the revision describes. */
  roster: string;
};

export type MediaMember = { id: string; joinedAtMs: number };

/** Most senior first; ties break on session id so two rooms never disagree. */
export function orderedRoster(members: MediaMember[]): string[] {
  return [...members]
    .sort((a, b) => a.joinedAtMs - b.joinedAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((member) => member.id);
}

/** The policy string the revision describes: changing either field is a new revision. */
export function policyKey(controlMode: 'everyone' | 'host', hostId: string): string {
  return controlMode + '|' + hostId;
}

export function emptyMediaRoom(incarnation: string): MediaRoomState {
  return { incarnation, revision: 0, term: 1, policyRevision: 0, coordinator: '', nowPlaying: null, policy: '', roster: '' };
}

/**
 * Fold the current roster and policy into the stored room. The caller persists the
 * result; `changed` says whether clients need a new view.
 */
export function settleMediaRoom(
  previous: MediaRoomState,
  roster: string[],
  policy: string,
  mintIncarnation: () => string,
): { state: MediaRoomState; changed: boolean } {
  const key = roster.join('\u0000');
  if (roster.length === 0) {
    // Already quiet: minting again on every alarm would churn the incarnation.
    if (previous.coordinator === '' && previous.nowPlaying === null && previous.roster === '') return { state: previous, changed: false };
    return {
      state: {
        ...previous,
        incarnation: mintIncarnation(),
        revision: previous.revision + 1,
        term: 1,
        coordinator: '',
        nowPlaying: null,
        roster: '',
      },
      changed: true,
    };
  }
  const coordinator = roster[0];
  let term = previous.term;
  if (coordinator !== previous.coordinator) term = previous.coordinator === '' ? 1 : previous.term + 1;
  const policyRevision = policy === previous.policy ? previous.policyRevision : previous.policyRevision + 1;
  const changed = key !== previous.roster || coordinator !== previous.coordinator || term !== previous.term || policyRevision !== previous.policyRevision || policy !== previous.policy;
  if (!changed) return { state: previous, changed: false };
  return {
    state: {
      ...previous,
      revision: previous.revision + 1,
      term,
      policyRevision,
      coordinator,
      policy,
      roster: key,
      // A guest who left may have been the one showing the film: only its author speaks for it.
      nowPlaying: previous.coordinator === coordinator ? previous.nowPlaying : null,
    },
    changed: true,
  };
}

/** Filenames reach the outdoor sign: bounded, one line, no control characters. */
export function sanitizeSummary(value: unknown, max = 256): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return clean ? clean.slice(0, max) : null;
}

/**
 * One relayed handshake step is legal only between two admitted occupants, on the
 * current incarnation and term, with the current coordinator on one end. Identity is
 * stamped by the room, never read from the frame.
 */
export function canRelayMedia(input: {
  roster: string[];
  coordinator: string;
  incarnation: string;
  term: number;
  from: string;
  to: string;
  claimIncarnation: string;
  claimTerm: number;
}): boolean {
  if (!input.from || input.from === input.to) return false;
  if (!input.roster.includes(input.from) || !input.roster.includes(input.to)) return false;
  if (input.claimIncarnation !== input.incarnation || input.claimTerm !== input.term) return false;
  return input.from === input.coordinator || input.to === input.coordinator;
}

/** Only the current coordinator may report what the room is showing, for this term. */
export function canReportSummary(state: MediaRoomState, from: string, term: number): boolean {
  return !!from && state.coordinator === from && state.term === term;
}
