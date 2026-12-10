const CORRECTION_INTERVAL_MS = 1500;

export type PlaybackDecision = {
  rate: number;
  /** Absolute position to jump to, or null to leave the element alone. */
  seekTo: number | null;
  play: boolean;
  pause: boolean;
};

export type PlaybackInput = {
  /** The shared clock says the film is running. */
  playing: boolean;
  /** The element has run past the end of the clip. */
  ended: boolean;
  paused: boolean;
  currentTime: number;
  target: number;
  duration: number | null;
  /** Buffered spans in seconds. */
  buffered: Array<[number, number]>;
  nowMs: number;
  lastCorrectionMs: number;
};

function bufferedAhead(buffered: Array<[number, number]>, target: number): boolean {
  return buffered.some(([start, end]) => target >= start - 0.5 && target <= end - 0.25);
}

/**
 * How to move the local element toward the shared clock. Never seeks into a hole:
 * that restarts the stream behind the service worker and the element never catches
 * up, so a late joiner lags until the pieces arrive and then snaps forward once.
 */
export function decidePlayback(input: PlaybackInput): PlaybackDecision {
  const clamp = (seconds: number) =>
    Math.min(Math.max(seconds, 0), input.duration ? input.duration - 0.2 : seconds);
  if (input.ended) return { rate: 1, seekTo: null, play: false, pause: false }; // the clock may run past the clip

  if (!input.playing) {
    return {
      rate: 1,
      seekTo: Math.abs(input.currentTime - input.target) > 0.75 ? clamp(input.target) : null,
      play: false,
      pause: !input.paused,
    };
  }

  const drift = input.currentTime - input.target;
  const aligned = bufferedAhead(input.buffered, input.target);
  const farOff = Math.abs(drift) > 0.9;
  return {
    // Gentle resampling beats seeking: it is inaudible and never re-buffers.
    rate:
      aligned && !farOff && Math.abs(drift) >= 0.06
        ? Math.min(1.15, Math.max(0.85, 1 - drift * 0.5))
        : 1,
    seekTo:
      aligned && farOff && input.nowMs - input.lastCorrectionMs > CORRECTION_INTERVAL_MS
        ? clamp(input.target)
        : null,
    play: input.paused,
    pause: false,
  };
}
