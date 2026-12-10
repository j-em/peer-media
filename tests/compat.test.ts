import { describe, expect, it } from 'bun:test';
import { assembleProbeResult, compatOf, COMPAT_TIMEOUT_MS, type ProbeOutcome } from '../src/index';

/** A file that decodes, has a duration and one audio track. */
const good: ProbeOutcome = { readyState: 4, duration: 92.5, errorCode: null, audioTrackCount: 1 };

describe('compatOf', () => {
  it('accepts a file that decodes with sound', () => {
    expect(compatOf(good, 'MP4')).toEqual({ ok: true, silent: false, warning: null });
  });

  it('names the codec when the element refused the file', () => {
    const verdict = compatOf({ ...good, readyState: 0, duration: NaN, errorCode: 4 }, 'MKV');
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.reason).toMatch(/codec MKV/);
      expect(verdict.reason).toMatch(/cannot be played here/);
    }
  });

  it('treats a metadata-only decode as unplayable: no first frame, no share', () => {
    const verdict = compatOf({ ...good, readyState: 1 }, 'MP4');
    expect(verdict.ok).toBe(false);
  });

  it('treats a zero or unknown duration as unplayable', () => {
    expect(compatOf({ ...good, duration: 0 }, 'MP4').ok).toBe(false);
    expect(compatOf({ ...good, duration: Number.POSITIVE_INFINITY }, 'MP4').ok).toBe(false);
  });

  it('lets a file with no audio track through, with the silent warning', () => {
    const verdict = compatOf({ ...good, audioTrackCount: 0 }, 'WEBM');
    expect(verdict).toEqual({
      ok: true,
      silent: true,
      warning: 'No audio track in this file — it will play silently',
    });
  });

  it('does not claim silence when the browser exposes no track list', () => {
    expect(compatOf({ ...good, audioTrackCount: null }, 'MP4')).toMatchObject({ ok: true, silent: false });
  });

  it('keeps the probe inside the four second bound', () => {
    expect(COMPAT_TIMEOUT_MS).toBeLessThanOrEqual(4_000);
  });
});

describe('assembleProbeResult', () => {
  it('carries the outcome, dimensions and codec through with the compatOf verdict', () => {
    const detailed = assembleProbeResult(good, 1920, 1080, 'MP4');
    expect(detailed.compat).toEqual(compatOf(good, 'MP4'));
    expect(detailed.outcome).toEqual({ ...good, videoWidth: 1920, videoHeight: 1080, codec: 'MP4' });
  });

  it('keeps the failure verdict and reads missing dimensions as zero', () => {
    const refused: ProbeOutcome = { readyState: 0, duration: NaN, errorCode: 4, audioTrackCount: null };
    const detailed = assembleProbeResult(refused, 0, 0, 'MKV');
    expect(detailed.compat).toEqual(compatOf(refused, 'MKV'));
    expect(detailed.outcome).toEqual({ ...refused, videoWidth: 0, videoHeight: 0, codec: 'MKV' });
  });

  it('normalizes non-finite dimensions to zero and carries the silent verdict', () => {
    const detailed = assembleProbeResult({ ...good, audioTrackCount: 0 }, NaN, Number.POSITIVE_INFINITY, 'WEBM');
    expect(detailed.outcome.videoWidth).toBe(0);
    expect(detailed.outcome.videoHeight).toBe(0);
    expect(detailed.compat).toMatchObject({ ok: true, silent: true });
  });
});
