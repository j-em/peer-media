import { describe, expect, it } from 'bun:test';
import { decidePlayback, type PlaybackInput } from '../src/index';

const input = (overrides: Partial<PlaybackInput> = {}): PlaybackInput => ({
  playing: true,
  ended: false,
  paused: false,
  currentTime: 10,
  target: 10,
  duration: 100,
  buffered: [[0, 60]],
  nowMs: 10_000,
  lastCorrectionMs: 0,
  ...overrides,
});

const still = { rate: 1, seekTo: null, play: false, pause: false };

describe('decidePlayback', () => {
  it('does nothing once the clip has ended', () => {
    expect(decidePlayback(input({ ended: true, currentTime: 99 }))).toEqual(still);
  });

  it('starts a paused element when the clock is running', () => {
    expect(decidePlayback(input({ paused: true })).play).toBe(true);
  });

  it('holds a dead band at normal speed', () => {
    expect(decidePlayback(input({ currentTime: 10.04 }))).toEqual({ ...still, play: false });
  });

  it('speeds up gently when behind the clock', () => {
    expect(decidePlayback(input({ currentTime: 9.5 })).rate).toBe(1.15);
  });

  it('slows down gently when ahead of the clock', () => {
    expect(decidePlayback(input({ currentTime: 10.5 })).rate).toBe(0.85);
  });

  it('seeks once drift is past the seek band', () => {
    expect(decidePlayback(input({ currentTime: 8.9 })).seekTo).toBe(10);
  });

  it('rate limits corrections so a range request can finish', () => {
    expect(decidePlayback(input({ currentTime: 8.9, lastCorrectionMs: 9_000 })).seekTo).toBeNull();
  });

  it('never seeks into a buffered hole, and stops resampling', () => {
    expect(decidePlayback(input({ currentTime: 8.9, buffered: [[0, 5]] }))).toEqual(still);
    expect(decidePlayback(input({ currentTime: 9.5, buffered: [] }))).toEqual(still);
  });

  it('clamps a seek inside the clip', () => {
    const late = input({ currentTime: 0, target: 99.95, duration: 100, buffered: [[0, 100.5]] });
    expect(decidePlayback(late).seekTo).toBe(99.8);
  });

  it('pauses and re-syncs when the clock is stopped', () => {
    expect(decidePlayback(input({ playing: false, currentTime: 10.8 }))).toMatchObject({
      rate: 1,
      seekTo: 10,
      play: false,
      pause: true,
    });
  });

  it('leaves a stopped element alone when it is close enough', () => {
    expect(decidePlayback(input({ playing: false, currentTime: 10.5, paused: true }))).toEqual(still);
  });
});
