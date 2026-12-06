import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { RoomPeek, type RoomPreview } from '../../src/peek';
import { SIGNAL_KIND, deriveRoomKeys, encryptSignal, hostFingerprint, newRoomSecret, type RoomKeys, type RoomLink } from '../../src/room';

function hello(keys: RoomKeys, sk: Uint8Array, extra: Record<string, unknown>) {
  const from = getPublicKey(sk);
  const m = { v: 1, type: 'hello', from, role: 'host', ts: Date.now(), ...extra };
  return finalizeEvent({ kind: SIGNAL_KIND, created_at: Math.floor(Date.now() / 1000), tags: [['t', keys.tag]], content: encryptSignal(keys.key, JSON.stringify(m)) }, sk);
}

describe('RoomPeek (no relays: events are fed in directly)', () => {
  it('v2: shows the hello of the key matching the fingerprint; a forged host hello is ignored', async () => {
    const hostSk = generateSecretKey();
    const link: RoomLink = { v: 2, secret: newRoomSecret(), hostFp: hostFingerprint(getPublicKey(hostSk)) };
    const keys = await deriveRoomKeys(link.secret);
    const seen: RoomPreview[] = [];
    const peek = new RoomPeek(link, keys, [], (p) => seen.push({ ...p }));
    peek.onEvent(hello(keys, generateSecretKey(), { mode: 'named-everyone', roomName: 'Fake', profile: { name: 'Mallory' } }));
    expect(seen).toEqual([]);
    peek.onEvent(hello(keys, hostSk, { mode: 'anonymous', roomName: 'Real', profile: { name: 'Hana' } }));
    expect(seen).toEqual([{ hostPubkey: getPublicKey(hostSk), mode: 'anonymous', roomName: 'Real', hostName: 'Hana' }]);
    // Still pinned after the forged key speaks again.
    peek.onEvent(hello(keys, generateSecretKey(), { roomName: 'Fake 2', profile: { name: 'Mallory' } }));
    expect(seen).toHaveLength(1);
    peek.close();
  });

  it('v1: the link mode and the hello mode, the stricter wins; a hello under another room key is ignored', async () => {
    const hostSk = generateSecretKey();
    const link: RoomLink = { v: 1, secret: crypto.getRandomValues(new Uint8Array(32)), hostPubkey: getPublicKey(hostSk), mode: 'anonymous', name: 'Link name' };
    const keys = await deriveRoomKeys(link.secret);
    const other = await deriveRoomKeys(crypto.getRandomValues(new Uint8Array(32)));
    const seen: RoomPreview[] = [];
    const peek = new RoomPeek(link, keys, [], (p) => seen.push({ ...p }));
    peek.onEvent(hello({ tag: keys.tag, key: other.key }, hostSk, { mode: 'named-everyone', roomName: 'x' }));
    expect(seen).toEqual([]);
    peek.onEvent(hello(keys, hostSk, { mode: 'named-everyone', profile: { name: 'Hana' } }));
    expect(seen).toEqual([{ hostPubkey: getPublicKey(hostSk), mode: 'anonymous', roomName: 'Link name', hostName: 'Hana' }]);
    peek.close();
  });
});
