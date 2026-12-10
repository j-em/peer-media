import { describe, expect, it } from 'bun:test';
import { magnetForConfiguredTracker } from '../src/index';

describe('magnetForConfiguredTracker', () => {
  it('keeps the hash and name while dropping trackers, web seeds, and direct peers', () => {
    const hash = '0123456789abcdef0123456789abcdef01234567';
    const magnet = `magnet:?xt=urn:btih:${hash}&dn=Movie&tr=wss%3A%2F%2Foutside.test&ws=https%3A%2F%2Foutside.test&as=https%3A%2F%2Foutside.test&xs=https%3A%2F%2Foutside.test&x.pe=outside.test%3A1234`;
    const safeMagnet = magnetForConfiguredTracker(magnet);
    expect(safeMagnet).toContain(`xt=urn:btih:${hash}`);
    const safe = new URL(safeMagnet);
    expect([...safe.searchParams.keys()]).toEqual(['xt', 'dn']);
    expect(safe.searchParams.get('xt')).toBe(`urn:btih:${hash}`);
    expect(safe.searchParams.get('dn')).toBe('Movie');
  });

  it('accepts base32 hashes and rejects non-BitTorrent magnets', () => {
    expect(magnetForConfiguredTracker('magnet:?xt=URN:BTIH:ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')).toBe('magnet:?xt=urn:btih:00443214c74254b635cf84653a56d7c675be77df');
    expect(() => magnetForConfiguredTracker('magnet:?xt=urn:btmh:1234')).toThrow('Invalid BitTorrent magnet URI');
    expect(() => magnetForConfiguredTracker('https://outside.test/?xt=urn:btih:0123456789abcdef0123456789abcdef01234567')).toThrow();
  });
});
