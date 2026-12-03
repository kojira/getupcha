import { describe, expect, it } from 'vitest';
import {
  decodeSecret,
  decryptSignal,
  deriveRoomKeys,
  encodeSecret,
  encryptSignal,
  formatRoomFragment,
  newRoomSecret,
  parseRoomFragment,
} from '../../src/room';

const fixed = new Uint8Array(32).map((_, i) => i);

describe('deriveRoomKeys', () => {
  it('is deterministic and gives a 32-hex tag and a 32-byte key', async () => {
    const a = await deriveRoomKeys(fixed);
    const b = await deriveRoomKeys(fixed.slice());
    expect(a.tag).toBe(b.tag);
    expect(a.tag).toMatch(/^[0-9a-f]{32}$/);
    expect(a.key).toHaveLength(32);
    expect(Array.from(a.key)).toEqual(Array.from(b.key));
  });

  it('gives different tag and key for different secrets, and the tag is not the key', async () => {
    const a = await deriveRoomKeys(fixed);
    const other = fixed.slice();
    other[0] ^= 1;
    const b = await deriveRoomKeys(other);
    expect(a.tag).not.toBe(b.tag);
    expect(Array.from(a.key)).not.toEqual(Array.from(b.key));
    const keyHex = Array.from(a.key, (x) => x.toString(16).padStart(2, '0')).join('');
    expect(keyHex.startsWith(a.tag)).toBe(false);
  });

  it('rejects a secret that is not 32 bytes', async () => {
    await expect(deriveRoomKeys(new Uint8Array(16))).rejects.toThrow();
  });
});

describe('secret encoding and room fragment', () => {
  it('round-trips a random secret', () => {
    const s = newRoomSecret();
    const text = encodeSecret(s);
    expect(text).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Array.from(decodeSecret(text)!)).toEqual(Array.from(s));
  });

  it('round-trips the fragment with the host pubkey and rejects junk', () => {
    const host = 'ab'.repeat(32);
    const frag = '#' + formatRoomFragment({ secret: fixed, hostPubkey: host });
    const parsed = parseRoomFragment(frag)!;
    expect(parsed.hostPubkey).toBe(host);
    expect(Array.from(parsed.secret)).toEqual(Array.from(fixed));
    expect(parseRoomFragment('#nope')).toBeNull();
    expect(parseRoomFragment('#' + encodeSecret(fixed))).toBeNull();
    expect(parseRoomFragment('#' + encodeSecret(fixed) + '.' + 'AB'.repeat(32))).toBeNull();
  });
});

describe('encryptSignal / decryptSignal', () => {
  it('round-trips, and fails with another room key', async () => {
    const { key } = await deriveRoomKeys(fixed);
    const msg = JSON.stringify({ type: 'hello', name: 'たろう' });
    const enc = encryptSignal(key, msg);
    expect(enc).not.toContain('hello');
    expect(decryptSignal(key, enc)).toBe(msg);
    const other = await deriveRoomKeys(newRoomSecret());
    expect(() => decryptSignal(other.key, enc)).toThrow();
  });

  it('uses a fresh nonce each time', async () => {
    const { key } = await deriveRoomKeys(fixed);
    expect(encryptSignal(key, 'x')).not.toBe(encryptSignal(key, 'x'));
  });
});

describe('pairKey', () => {
  it('is symmetric between two participants and differs for a third', async () => {
    const { generateSecretKey, getPublicKey } = await import('nostr-tools/pure');
    const { pairKey } = await import('../../src/room');
    const a = generateSecretKey();
    const b = generateSecretKey();
    const c = generateSecretKey();
    const ab = pairKey(a, getPublicKey(b));
    expect(pairKey(b, getPublicKey(a))).toEqual(ab);
    expect(pairKey(c, getPublicKey(a))).not.toEqual(ab);
  });
});
