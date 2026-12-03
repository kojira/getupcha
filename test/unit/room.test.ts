import { describe, expect, it } from 'vitest';
import {
  decodeSecret,
  decryptSignal,
  deriveRoomKeys,
  encodeSecret,
  encryptSignal,
  cleanRoomName,
  formatRoomFragment,
  MAX_ROOM_NAME_LENGTH,
  newRoomSecret,
  parseRoomFragment,
  stricterMode,
  type RoomMode,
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
    const frag = '#' + formatRoomFragment({ secret: fixed, hostPubkey: host, mode: 'named-host' });
    const parsed = parseRoomFragment(frag)!;
    expect(parsed.hostPubkey).toBe(host);
    expect(Array.from(parsed.secret)).toEqual(Array.from(fixed));
    expect(parseRoomFragment('#nope')).toBeNull();
    expect(parseRoomFragment('#' + encodeSecret(fixed))).toBeNull();
    expect(parseRoomFragment('#' + encodeSecret(fixed) + '.' + 'AB'.repeat(32))).toBeNull();
  });
});

describe('room mode in the link', () => {
  const host = 'cd'.repeat(32);
  it('round-trips every mode as .m=<code>', () => {
    const codes: Record<RoomMode, string> = { anonymous: 'a', 'named-host': 'n-h', 'named-everyone': 'n-e' };
    for (const mode of Object.keys(codes) as RoomMode[]) {
      const frag = formatRoomFragment({ secret: fixed, hostPubkey: host, mode });
      expect(frag.endsWith(`.${host}.m=${codes[mode]}`)).toBe(true);
      const parsed = parseRoomFragment('#' + frag)!;
      expect(parsed.mode).toBe(mode);
      expect(parsed.hostPubkey).toBe(host);
      expect(Array.from(parsed.secret)).toEqual(Array.from(fixed));
    }
  });

  it('old links without a mode are named-host (v2 behaviour)', () => {
    expect(parseRoomFragment(`#${encodeSecret(fixed)}.${host}`)?.mode).toBe('named-host');
  });

  it('an unknown mode code is read as anonymous; junk after the pubkey is rejected', () => {
    expect(parseRoomFragment(`#${encodeSecret(fixed)}.${host}.m=zz`)?.mode).toBe('anonymous');
    expect(parseRoomFragment(`#${encodeSecret(fixed)}.${host}.x=a`)).toBeNull();
    expect(parseRoomFragment(`#${encodeSecret(fixed)}.${host}.m=`)).toBeNull();
  });

  it('stricter mode wins: anonymous > named-host > named-everyone', () => {
    expect(stricterMode('named-everyone', 'anonymous')).toBe('anonymous');
    expect(stricterMode('anonymous', 'named-host')).toBe('anonymous');
    expect(stricterMode('named-everyone', 'named-host')).toBe('named-host');
    expect(stricterMode('named-host', 'named-everyone')).toBe('named-host');
    expect(stricterMode('named-everyone', 'named-everyone')).toBe('named-everyone');
  });
});

describe('room name in the link', () => {
  const host = 'cd'.repeat(32);
  it('round-trips a UTF-8 name compactly as .n=<base64url> after the mode', () => {
    for (const name of ['金曜夜のおしゃべり 🎙', 'Friday <b>talk</b> & more', 'a.b=c#d']) {
      const frag = formatRoomFragment({ secret: fixed, hostPubkey: host, mode: 'anonymous', name });
      expect(frag).toMatch(new RegExp(`\\.${host}\\.m=a\\.n=[A-Za-z0-9_-]+$`));
      const parsed = parseRoomFragment('#' + frag)!;
      expect(parsed.name).toBe(name);
      expect(parsed.mode).toBe('anonymous');
    }
  });

  it('old links and links without a name have no name; an empty name adds nothing', () => {
    expect(parseRoomFragment(`#${encodeSecret(fixed)}.${host}`)?.name).toBeUndefined();
    expect(parseRoomFragment(`#${encodeSecret(fixed)}.${host}.m=n-h`)?.name).toBeUndefined();
    expect(formatRoomFragment({ secret: fixed, hostPubkey: host, mode: 'named-host', name: '  ' })).not.toContain('.n=');
  });

  it('a name that does not decode is ignored; the link still works', () => {
    const bad = parseRoomFragment(`#${encodeSecret(fixed)}.${host}.m=n-h.n=_w`)!;
    expect(bad).not.toBeNull();
    expect(bad.name).toBeUndefined();
  });

  it('cleanRoomName: one line, no control characters, at most 60 code points', () => {
    expect(MAX_ROOM_NAME_LENGTH).toBe(60);
    expect(cleanRoomName('  a\nb\u0007c  ')).toBe('a b c');
    expect(Array.from(cleanRoomName('あ'.repeat(100))!).length).toBe(60);
    expect(cleanRoomName(5)).toBeNull();
    const long = parseRoomFragment('#' + formatRoomFragment({ secret: fixed, hostPubkey: host, mode: 'named-host', name: '🎙'.repeat(80) }))!;
    expect(Array.from(long.name!).length).toBe(60);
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
