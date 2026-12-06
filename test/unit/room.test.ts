import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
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
  HostPin,
  hostFingerprint,
  linkNamesHost,
  type RoomLink,
  type RoomLinkV1,
  type RoomLinkV2,
  type RoomMode,
} from '../../src/room';

/** Parses a link expected to be v1 (old, long). */
const v1 = (hash: string) => parseRoomFragment(hash) as RoomLinkV1 | null;

const fixed = new Uint8Array(32).map((_, i) => i);
// Known tags for `fixed` (Node's hkdfSync): v1 salt `nostr-call/v1`, v2 salt `getupcha/v2` on the first 16 bytes.
const V1_TAG = '73b05c751a20e5ec55a51b36192fe50b';
const V2_TAG = '60b3b49b66c0697d00cd7d73779c75a3';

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

  it('rejects a secret that is not 32 (v1) or 16 (v2) bytes', async () => {
    await expect(deriveRoomKeys(new Uint8Array(24))).rejects.toThrow();
    await expect(deriveRoomKeys(new Uint8Array(0))).rejects.toThrow();
  });

  it('v1 (32-byte) and v2 (16-byte) secrets use different salts: a v2 secret that is a v1 prefix gives other keys', async () => {
    const a = await deriveRoomKeys(fixed);
    const b = await deriveRoomKeys(fixed.slice(0, 16));
    expect(b.tag).toMatch(/^[0-9a-f]{32}$/);
    expect(b.key).toHaveLength(32);
    expect(b.tag).not.toBe(a.tag);
    expect(Array.from(b.key)).not.toEqual(Array.from(a.key));
    // Known values pin the derivation (salt `nostr-call/v1` for v1, `getupcha/v2` for v2).
    expect(a.tag).toBe(V1_TAG);
    expect(b.tag).toBe(V2_TAG);
  });
});

describe('secret encoding and room fragment', () => {
  it('round-trips a random secret: new rooms get 16 bytes (22 chars); 32-byte v1 secrets still decode', () => {
    const s = newRoomSecret();
    expect(s).toHaveLength(16);
    const text = encodeSecret(s);
    expect(text).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(Array.from(decodeSecret(text)!)).toEqual(Array.from(s));
    expect(Array.from(decodeSecret(encodeSecret(fixed))!)).toEqual(Array.from(fixed));
    expect(decodeSecret('abc')).toBeNull();
  });

  it('round-trips the fragment with the host pubkey and rejects junk', () => {
    const host = 'ab'.repeat(32);
    const frag = '#' + formatRoomFragment({ v: 1, secret: fixed, hostPubkey: host, mode: 'named-host' });
    const parsed = v1(frag)!;
    expect(parsed.hostPubkey).toBe(host);
    expect(Array.from(parsed.secret)).toEqual(Array.from(fixed));
    expect(parseRoomFragment('#nope')).toBeNull();
    expect(parseRoomFragment('#' + encodeSecret(fixed))).toBeNull();
    expect(parseRoomFragment('#' + encodeSecret(fixed) + '.' + 'AB'.repeat(32))).toBeNull();
  });
});

describe('v2 short link', () => {
  const host = 'ab'.repeat(32);
  const secret = fixed.slice(0, 16);

  it('the fingerprint is the first 9 bytes of SHA-256 of the 32-byte pubkey, base64url (12 chars)', () => {
    const fp = hostFingerprint(host);
    expect(fp).toMatch(/^[A-Za-z0-9_-]{12}$/);
    const digest = createHash('sha256').update(Buffer.from(host, 'hex')).digest();
    expect(fp).toBe(digest.subarray(0, 9).toString('base64url'));
    expect(hostFingerprint('ac'.repeat(32))).not.toBe(fp);
  });

  it('formats #<secret>.<fp> (35 chars) and parses it back; no pubkey, mode or name', () => {
    const link: RoomLinkV2 = { v: 2, secret, hostFp: hostFingerprint(host) };
    const frag = formatRoomFragment(link);
    expect(frag).toMatch(/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{12}$/);
    expect(frag).toHaveLength(35);
    expect(frag).not.toContain(host);
    const parsed = parseRoomFragment('#' + frag)!;
    expect(parsed.v).toBe(2);
    expect(Array.from(parsed.secret)).toEqual(Array.from(secret));
    expect((parsed as RoomLinkV2).hostFp).toBe(link.hostFp);
    expect(Object.keys(parsed).sort()).toEqual(['hostFp', 'secret', 'v']);
  });

  it('rejects malformed short links', () => {
    const fp = hostFingerprint(host);
    expect(parseRoomFragment(`#${encodeSecret(secret)}`)).toBeNull();
    expect(parseRoomFragment(`#${encodeSecret(secret)}.${fp}x`)).toBeNull();
    expect(parseRoomFragment(`#${encodeSecret(secret)}.${fp}.m=a`)).toBeNull();
    expect(parseRoomFragment(`#${encodeSecret(secret).slice(1)}.${fp}`)).toBeNull();
    expect(parseRoomFragment(`#${encodeSecret(secret)}.${fp.slice(1)}=`)).toBeNull();
  });

  it('v1 and v2 links both parse, and the same secret bytes give different rooms', async () => {
    const old = v1(`#${encodeSecret(fixed)}.${host}.m=n-h`)!;
    expect(old.v).toBe(1);
    const short = parseRoomFragment(`#${encodeSecret(secret)}.${hostFingerprint(host)}`)!;
    expect(short.v).toBe(2);
    const [a, b] = await Promise.all([deriveRoomKeys(old.secret), deriveRoomKeys(short.secret)]);
    expect(a.tag).not.toBe(b.tag);
  });

  it('linkNamesHost: v1 by equality, v2 by fingerprint', () => {
    const short: RoomLink = { v: 2, secret, hostFp: hostFingerprint(host) };
    expect(linkNamesHost(short, host)).toBe(true);
    expect(linkNamesHost(short, 'cd'.repeat(32))).toBe(false);
    expect(linkNamesHost(short, 'not hex')).toBe(false);
    const old: RoomLink = { v: 1, secret: fixed, hostPubkey: host, mode: 'named-host' };
    expect(linkNamesHost(old, host)).toBe(true);
    expect(linkNamesHost(old, 'cd'.repeat(32))).toBe(false);
  });
});

describe('HostPin', () => {
  const host = 'ab'.repeat(32);
  const mallory = 'cd'.repeat(32);
  const short: RoomLink = { v: 2, secret: fixed.slice(0, 16), hostFp: hostFingerprint(host) };

  it('v2: a host hello from a key with the wrong fingerprint is ignored; the first matching one is pinned', () => {
    const pin = new HostPin(short);
    expect(pin.pubkey).toBeNull();
    expect(pin.offer({ type: 'hello', role: 'host', from: mallory })).toBe(false);
    expect(pin.pubkey).toBeNull();
    // Only a host hello pins (not a listener hello or another message from the right key).
    expect(pin.offer({ type: 'hello', role: 'listener', from: host })).toBe(false);
    expect(pin.offer({ type: 'chat', role: 'host', from: host })).toBe(false);
    expect(pin.offer({ type: 'hello', role: 'host', from: host })).toBe(true);
    expect(pin.pubkey).toBe(host);
    // Pinned: nothing changes it.
    expect(pin.offer({ type: 'hello', role: 'host', from: mallory })).toBe(false);
    expect(pin.pubkey).toBe(host);
  });

  it('v2: a known host key is used only if it matches the fingerprint', () => {
    expect(new HostPin(short, host).pubkey).toBe(host);
    expect(new HostPin(short, mallory).pubkey).toBeNull();
  });

  it('v1: pinned by the link at once', () => {
    const pin = new HostPin({ v: 1, secret: fixed, hostPubkey: host, mode: 'named-host' });
    expect(pin.pubkey).toBe(host);
    expect(pin.offer({ type: 'hello', role: 'host', from: mallory })).toBe(false);
    expect(pin.pubkey).toBe(host);
  });
});

describe('room mode in the link', () => {
  const host = 'cd'.repeat(32);
  it('round-trips every mode as .m=<code>', () => {
    const codes: Record<RoomMode, string> = { anonymous: 'a', 'named-host': 'n-h', 'named-everyone': 'n-e' };
    for (const mode of Object.keys(codes) as RoomMode[]) {
      const frag = formatRoomFragment({ v: 1, secret: fixed, hostPubkey: host, mode });
      expect(frag.endsWith(`.${host}.m=${codes[mode]}`)).toBe(true);
      const parsed = v1('#' + frag)!;
      expect(parsed.mode).toBe(mode);
      expect(parsed.hostPubkey).toBe(host);
      expect(Array.from(parsed.secret)).toEqual(Array.from(fixed));
    }
  });

  it('old links without a mode are named-host (v2 behaviour)', () => {
    expect(v1(`#${encodeSecret(fixed)}.${host}`)?.mode).toBe('named-host');
  });

  it('an unknown mode code is read as anonymous; junk after the pubkey is rejected', () => {
    expect(v1(`#${encodeSecret(fixed)}.${host}.m=zz`)?.mode).toBe('anonymous');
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
      const frag = formatRoomFragment({ v: 1, secret: fixed, hostPubkey: host, mode: 'anonymous', name });
      expect(frag).toMatch(new RegExp(`\\.${host}\\.m=a\\.n=[A-Za-z0-9_-]+$`));
      const parsed = v1('#' + frag)!;
      expect(parsed.name).toBe(name);
      expect(parsed.mode).toBe('anonymous');
    }
  });

  it('old links and links without a name have no name; an empty name adds nothing', () => {
    expect(v1(`#${encodeSecret(fixed)}.${host}`)?.name).toBeUndefined();
    expect(v1(`#${encodeSecret(fixed)}.${host}.m=n-h`)?.name).toBeUndefined();
    expect(formatRoomFragment({ v: 1, secret: fixed, hostPubkey: host, mode: 'named-host', name: '  ' })).not.toContain('.n=');
  });

  it('a name that does not decode is ignored; the link still works', () => {
    const bad = v1(`#${encodeSecret(fixed)}.${host}.m=n-h.n=_w`)!;
    expect(bad).not.toBeNull();
    expect(bad.name).toBeUndefined();
  });

  it('cleanRoomName: one line, no control characters, at most 60 code points', () => {
    expect(MAX_ROOM_NAME_LENGTH).toBe(60);
    expect(cleanRoomName('  a\nb\u0007c  ')).toBe('a b c');
    expect(Array.from(cleanRoomName('あ'.repeat(100))!).length).toBe(60);
    expect(cleanRoomName(5)).toBeNull();
    const long = v1('#' + formatRoomFragment({ v: 1, secret: fixed, hostPubkey: host, mode: 'named-host', name: '🎙'.repeat(80) }))!;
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
