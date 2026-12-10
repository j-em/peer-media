// Only the info hash and display name are safe to take from an untrusted magnet.

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Any legal btih spelling (40 hex or 32 base32, either case) as lowercase hex. */
export function normalizeInfoHash(value: string): string | null {
  if (/^[a-f0-9]{40}$/i.test(value)) return value.toLowerCase();
  if (!/^[a-z2-7]{32}$/i.test(value)) return null;
  const lower = value.toLowerCase();
  let bits = 0;
  let bitCount = 0;
  let hex = '';
  for (const ch of lower) {
    bits = (bits << 5) | BASE32_ALPHABET.indexOf(ch);
    bitCount += 5;
    if (bitCount >= 8) {
      bitCount -= 8;
      hex += ((bits >>> bitCount) & 0xff).toString(16).padStart(2, '0');
    }
  }
  return hex.length === 40 ? hex : null;
}

export function magnetForConfiguredTracker(magnet: string): string {
  const url = new URL(magnet);
  const hash = url.protocol === 'magnet:' && url.searchParams.getAll('xt').find((value) =>
    /^urn:btih:(?:[a-f0-9]{40}|[a-z2-7]{32})$/i.test(value),
  );
  if (!hash) throw new Error('Invalid BitTorrent magnet URI');
  const hex = normalizeInfoHash(hash.slice(9));
  if (!hex) throw new Error('Invalid BitTorrent magnet URI');
  const name = url.searchParams.get('dn');
  return `magnet:?xt=urn:btih:${hex}${name ? `&${new URLSearchParams({ dn: name })}` : ''}`;
}
