import { describe, expect, it } from 'vitest';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { formatRoomFragment, hostFingerprint, newRoomSecret, roomFragmentFromText, type RoomLink } from '../../src/room';

const pk = getPublicKey(generateSecretKey());
const v2: RoomLink = { v: 2, secret: newRoomSecret(), hostFp: hostFingerprint(pk) };
const v1: RoomLink = { v: 1, secret: crypto.getRandomValues(new Uint8Array(32)), hostPubkey: pk, mode: 'anonymous', name: '金曜' };

describe('roomFragmentFromText (paste a room link)', () => {
  for (const [name, link] of [['v2', v2], ['v1', v1]] as const) {
    const frag = '#' + formatRoomFragment(link);
    it(`${name}: a full URL, any origin, with surrounding whitespace`, () => {
      expect(roomFragmentFromText(`https://getupchat.app/${frag}`)).toBe(frag);
      expect(roomFragmentFromText(`  https://example.invalid/some/path?x=1${frag}\n`)).toBe(frag);
    });
    it(`${name}: without the scheme, as #fragment and as the bare fragment`, () => {
      expect(roomFragmentFromText(`getupchat.app/${frag}`)).toBe(frag);
      expect(roomFragmentFromText(frag)).toBe(frag);
      expect(roomFragmentFromText(frag.slice(1))).toBe(frag);
    });
  }
  it('rejects text without a valid room fragment', () => {
    expect(roomFragmentFromText('')).toBeNull();
    expect(roomFragmentFromText('   ')).toBeNull();
    expect(roomFragmentFromText('https://getupchat.app/')).toBeNull();
    expect(roomFragmentFromText('https://getupchat.app/#')).toBeNull();
    expect(roomFragmentFromText('hello world')).toBeNull();
    const frag = formatRoomFragment(v2);
    expect(roomFragmentFromText('https://getupchat.app/#' + frag.slice(0, -1))).toBeNull();
    expect(roomFragmentFromText('https://getupchat.app/#' + frag + ' trailing')).toBeNull();
  });
  it('never takes the secret from a query string', () => {
    expect(roomFragmentFromText('https://getupchat.app/?' + formatRoomFragment(v2))).toBeNull();
  });
});
