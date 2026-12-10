import { describe, expect, it } from 'bun:test';
import { pickPlayableFile } from '../src/index';

const file = (name: string) => ({ name });

describe('pickPlayableFile', () => {
  it('prefers the exact file the chalet chose', () => {
    const files = [file('a.mp4'), file('b.mkv')];
    expect(pickPlayableFile(files, 'b.mkv')).toEqual({ name: 'b.mkv' });
  });

  it('falls back to the first video when the name does not match', () => {
    const files = [file('notes.txt'), file('film.WEBM'), file('other.mkv')];
    expect(pickPlayableFile(files, 'missing.mp4')).toEqual({ name: 'film.WEBM' });
  });

  it('takes a lone oddly named file rather than nothing', () => {
    expect(pickPlayableFile([file('download')], 'film.mp4')).toEqual({ name: 'download' });
  });

  it('reports absence for an empty torrent', () => {
    expect(pickPlayableFile([], 'film.mp4')).toBeNull();
  });
});
