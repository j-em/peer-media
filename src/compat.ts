/**
 * Is a file the guest picked playable *here*? A file that cannot decode, or that has
 * no sound, is the picker's business: the room only ever hears about files that play.
 *
 * One throwaway element (never the shared one), one bounded wait, no torrent.
 */
export type Compat =
  | { ok: true; silent: boolean; warning: string | null }
  | { ok: false; reason: string };

export type ProbeOutcome = {
  /** 2 is HAVE_CURRENT_DATA: a real first frame, not just a container header. */
  readyState: number;
  duration: number;
  /** HTMLMediaElement error code, when the element gave up on the file. */
  errorCode: number | null;
  /** The element's audio track count, or null when this browser exposes no list. */
  audioTrackCount: number | null;
};

/** Four seconds is enough for metadata, short enough that a huge file cannot hang the picker. */
export const COMPAT_TIMEOUT_MS = 4_000;

/**
 * The decision, with no DOM in it. The decode is the authority: canPlayType is not,
 * because it rejects containers (MKV) this browser then decodes fine.
 */
export function compatOf(outcome: ProbeOutcome, codec: string): Compat {
  const { readyState, duration, errorCode, audioTrackCount } = outcome;
  if (errorCode !== null || readyState < 2) {
    return { ok: false, reason: `This file cannot be played here (codec ${codec})` };
  }
  if (!Number.isFinite(duration) || duration <= 0) {
    return { ok: false, reason: 'This file has no playable duration' };
  }
  if (audioTrackCount === 0) {
    return { ok: true, silent: true, warning: 'No audio track in this file — it will play silently' };
  }
  return { ok: true, silent: false, warning: null };
}

/** The compat verdict plus everything the probe element measured, for a host inspector. */
export type DetailedProbeResult = {
  compat: Compat;
  outcome: ProbeOutcome & { videoWidth: number; videoHeight: number; codec: string };
};

/**
 * Assemble a `DetailedProbeResult` from a probe outcome, the element's
 * dimensions and the codec label. Pure and DOM-free; dimensions the
 * element never got (non-finite or non-positive) read as 0.
 */
export function assembleProbeResult(
  outcome: ProbeOutcome,
  videoWidth: number,
  videoHeight: number,
  codec: string,
): DetailedProbeResult {
  return {
    compat: compatOf(outcome, codec),
    outcome: {
      ...outcome,
      videoWidth: Number.isFinite(videoWidth) && videoWidth > 0 ? videoWidth : 0,
      videoHeight: Number.isFinite(videoHeight) && videoHeight > 0 ? videoHeight : 0,
      codec,
    },
  };
}

type TrackCapable = HTMLVideoElement & { audioTracks?: ArrayLike<unknown>; webkitAudioTracks?: ArrayLike<unknown> };

/**
 * Chromium hides audioTracks behind a flag; null means "this browser will not say".
 * shortcut: no AudioContext analyser, so a silent soundtrack reads as unknown, never
 * as silent. Add one if browsers keep hiding the track list and silent shares matter.
 */
function audioTrackCountOf(video: HTMLVideoElement): number | null {
  const capable = video as TrackCapable;
  const tracks = capable.audioTracks ?? capable.webkitAudioTracks;
  return tracks ? tracks.length : null;
}

/** What the picker calls the thing that would not decode. */
function codecLabel(file: File): string {
  const fromType = file.type.split('/')[1];
  const fromName = file.name.split('.').pop();
  return (fromType || fromName || 'unknown').toUpperCase();
}

function whenFirstFrame(video: HTMLVideoElement, timeoutMs: number): Promise<void> {
  if (video.readyState >= 2 || video.error) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      video.removeEventListener('loadeddata', finish);
      video.removeEventListener('error', finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    video.addEventListener('loadeddata', finish);
    video.addEventListener('error', finish);
  });
}

/** Everything one detached-element probe measures; the shared core of both probe entry points. */
type ProbeMeasurement = {
  outcome: ProbeOutcome;
  videoWidth: number;
  videoHeight: number;
  codec: string;
};

async function probeElement(file: File, timeoutMs: number): Promise<ProbeMeasurement> {
  const video = document.createElement('video');
  video.preload = 'auto';
  video.muted = true;
  video.playsInline = true;
  let url = '';
  try {
    url = URL.createObjectURL(file);
    video.src = url;
    video.load();
    await whenFirstFrame(video, timeoutMs);
    return {
      outcome: {
        readyState: video.readyState,
        duration: video.duration,
        errorCode: video.error ? video.error.code : null,
        audioTrackCount: audioTrackCountOf(video),
      },
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      codec: codecLabel(file),
    };
  } finally {
    video.pause();
    video.removeAttribute('src');
    video.load();
    if (url) URL.revokeObjectURL(url);
  }
}

/**
 * Decode the picked file in a detached element: metadata, a first frame, a duration
 * and the audio track list. Bounded by COMPAT_TIMEOUT_MS, and it never rejects.
 */
export async function probeLocalFile(file: File, timeoutMs = COMPAT_TIMEOUT_MS): Promise<Compat> {
  const measured = await probeElement(file, timeoutMs);
  return compatOf(measured.outcome, measured.codec);
}

/**
 * Same bounded detached-element probe as `probeLocalFile`, but the caller also
 * gets the raw measurements (dimensions, codec label, error code, track
 * count) next to the verdict — for a host network/video inspector.
 */
export async function probeLocalFileDetailed(
  file: File,
  timeoutMs = COMPAT_TIMEOUT_MS,
): Promise<{ compat: Compat; outcome: ProbeOutcome & { videoWidth: number; videoHeight: number; codec: string } }> {
  const measured = await probeElement(file, timeoutMs);
  return assembleProbeResult(measured.outcome, measured.videoWidth, measured.videoHeight, measured.codec);
}
