import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { Event } from 'nostr-tools/core';
import { npubEncode } from 'nostr-tools/nip19';
import {
  BINDING_TTL_SEC,
  BLUESKY_BINDING_COLLECTION,
  IdentityVerifier,
  NOSTR_BINDING_KIND,
  bindingRkey,
  blindedCallKey,
  checkNostrProof,
  nostrBindingTemplate,
  nostrProofFromEvent,
  parseIdentityProof,
  resolvePds,
  roomTagHash,
  safeImageUrl,
  shortNpub,
  verifyBlueskyIdentity,
  verifyNostrIdentity,
  type BlueskyIdentityProof,
} from '../../src/identity';
import { parseSealed, parseSignal, profilePlacement } from '../../src/signal';

const roomKey = new Uint8Array(32).map((_, i) => i + 1);
const otherRoomKey = new Uint8Array(32).map((_, i) => 200 - i);
const NOW = 1_800_000_000_000;
const nowSec = NOW / 1000;

/** Emulates NIP-07: `window.nostr.signEvent` with a nostr-tools key. */
function fakeNip07(sk: Uint8Array) {
  return {
    getPublicKey: async () => getPublicKey(sk),
    signEvent: async (t: any) => finalizeEvent(t, sk),
  };
}

async function nostrProof(accountSk: Uint8Array, callPk: string, key = roomKey, at = nowSec) {
  const ev = await fakeNip07(accountSk).signEvent(nostrBindingTemplate(callPk, await roomTagHash(key), at));
  return nostrProofFromEvent(ev);
}

describe('room hash and blinding', () => {
  it('roomTagHash is a keyed hash per room, not the relay tag', async () => {
    const a = await roomTagHash(roomKey);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await roomTagHash(roomKey)).toBe(a);
    expect(await roomTagHash(otherRoomKey)).not.toBe(a);
  });

  it('blindedCallKey hides K: differs per room and per key; rkey is 16 hex of it', async () => {
    const k = getPublicKey(generateSecretKey());
    const b = await blindedCallKey(roomKey, k);
    expect(b).not.toContain(k);
    expect(await blindedCallKey(otherRoomKey, k)).not.toBe(b);
    expect(await blindedCallKey(roomKey, getPublicKey(generateSecretKey()))).not.toBe(b);
    expect(bindingRkey(b)).toBe(b.slice(0, 16));
  });
});

describe('Nostr binding (NIP-07 / NIP-46 signed, not published)', () => {
  const account = generateSecretKey();
  const accountPk = getPublicKey(account);
  const callSk = generateSecretKey();
  const K = getPublicKey(callSk);

  it('a binding for K and this room verifies', async () => {
    const p = await nostrProof(account, K);
    expect(p.subject).toBe(accountPk);
    expect(p.proof.event.kind).toBe(NOSTR_BINDING_KIND);
    expect(p.expiresAt).toBe(nowSec + BINDING_TTL_SEC);
    expect(checkNostrProof(p, K, await roomTagHash(roomKey), NOW)).toBe(true);
    // Survives the wire format.
    expect(parseIdentityProof(JSON.parse(JSON.stringify(p)))).toEqual(JSON.parse(JSON.stringify(p)));
  });

  it('rejects another call key (replay by someone else)', async () => {
    const p = await nostrProof(account, K);
    expect(checkNostrProof(p, getPublicKey(generateSecretKey()), await roomTagHash(roomKey), NOW)).toBe(false);
  });

  it('rejects another room', async () => {
    const p = await nostrProof(account, K, otherRoomKey);
    expect(checkNostrProof(p, K, await roomTagHash(roomKey), NOW)).toBe(false);
    // Claiming our room hash on the outside does not help: the signed tag says otherwise.
    const forged = { ...p, roomTagHash: await roomTagHash(roomKey) };
    expect(checkNostrProof(forged, K, await roomTagHash(roomKey), NOW)).toBe(false);
  });

  it('rejects an expired proof, and one with a stretched expiry', async () => {
    const p = await nostrProof(account, K, roomKey, nowSec - BINDING_TTL_SEC - 1);
    expect(checkNostrProof(p, K, await roomTagHash(roomKey), NOW)).toBe(false);
    const fresh = await nostrProof(account, K);
    expect(checkNostrProof({ ...fresh, expiresAt: fresh.expiresAt + 10 }, K, await roomTagHash(roomKey), NOW)).toBe(false);
  });

  it('rejects a bad signature, a tampered tag, and a subject that is not the signer', async () => {
    const p = await nostrProof(account, K);
    const badSig = { ...p, proof: { event: { ...p.proof.event, sig: p.proof.event.sig.replace(/^./, (c) => (c === 'a' ? 'b' : 'a')) } } };
    expect(checkNostrProof(badSig, K, await roomTagHash(roomKey), NOW)).toBe(false);
    const other = getPublicKey(generateSecretKey());
    const tampered = { ...p, proof: { event: { ...p.proof.event, tags: p.proof.event.tags.map((t) => (t[0] === 'k' ? ['k', other] : t)) } } };
    expect(checkNostrProof(tampered, other, await roomTagHash(roomKey), NOW)).toBe(false);
    expect(checkNostrProof({ ...p, subject: other }, K, await roomTagHash(roomKey), NOW)).toBe(false);
  });

  it('takes name and picture from kind 0 on the room relays; falls back to the short npub', async () => {
    const p = await nostrProof(account, K);
    const kind0 = finalizeEvent(
      { kind: 0, created_at: nowSec - 100, tags: [], content: JSON.stringify({ name: 'alice', display_name: 'Alice', picture: 'https://img.example/a.png' }) },
      account,
    );
    const queryMetadata = vi.fn(async () => kind0 as Event);
    const v = await verifyNostrIdentity(p, K, await roomTagHash(roomKey), { queryMetadata }, NOW);
    expect(queryMetadata).toHaveBeenCalledWith(accountPk);
    expect(v).toMatchObject({ source: 'nostr', subject: accountPk, name: 'Alice', iconUrl: 'https://img.example/a.png', handle: npubEncode(accountPk) });

    const none = await verifyNostrIdentity(p, K, await roomTagHash(roomKey), { queryMetadata: async () => null }, NOW);
    expect(none).toMatchObject({ handle: npubEncode(accountPk) });
    expect(none!.name).toBeUndefined();
    expect(shortNpub(accountPk)).toMatch(/^npub1[a-z0-9]{5}…[a-z0-9]{4}$/);

    // A kind 0 signed by someone else, or with an http picture, is not used.
    const fake = finalizeEvent({ kind: 0, created_at: nowSec, tags: [], content: JSON.stringify({ name: 'Mallory' }) }, generateSecretKey());
    const v2 = await verifyNostrIdentity(p, K, await roomTagHash(roomKey), { queryMetadata: async () => ({ ...fake, pubkey: accountPk }) }, NOW);
    expect(v2!.name).toBeUndefined();
    const httpPic = finalizeEvent({ kind: 0, created_at: nowSec, tags: [], content: JSON.stringify({ name: 'a', picture: 'http://x/a.png' }) }, account);
    expect((await verifyNostrIdentity(p, K, await roomTagHash(roomKey), { queryMetadata: async () => httpPic }, NOW))!.iconUrl).toBeUndefined();
  });

  it('safeImageUrl only allows plain https URLs', () => {
    expect(safeImageUrl('https://a.example/x.png')).toBe('https://a.example/x.png');
    expect(safeImageUrl('http://a.example/x.png')).toBeUndefined();
    expect(safeImageUrl('javascript:alert(1)')).toBeUndefined();
    expect(safeImageUrl('data:image/png;base64,AAAA')).toBeUndefined();
    expect(safeImageUrl('https://u:p@a.example/x.png')).toBeUndefined();
  });
});

describe('Bluesky binding (record in the user repo, checked with public fetches)', () => {
  const did = 'did:plc:abcdefghijklmnopqrstuvwx';
  const pds = 'https://pds.example';
  const K = getPublicKey(generateSecretKey());

  async function setup(over: { record?: any; recordStatus?: number; doc?: any; profile?: any; uri?: string } = {}) {
    const roomHash = await roomTagHash(roomKey);
    const key = await blindedCallKey(roomKey, K);
    const rkey = bindingRkey(key);
    const uri = over.uri ?? `at://${did}/${BLUESKY_BINDING_COLLECTION}/${rkey}`;
    const expiresAt = nowSec + 3600;
    const record = over.record ?? { $type: BLUESKY_BINDING_COLLECTION, key, room: roomHash, expiresAt: new Date(expiresAt * 1000).toISOString() };
    const doc = over.doc ?? { id: did, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: pds }] };
    const profile = over.profile ?? { did, handle: 'alice.example', displayName: 'Alice B', avatar: 'https://cdn.example/a.jpg' };
    const calls: string[] = [];
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const fetchFn = vi.fn(async (url: string) => {
      calls.push(url);
      if (url === `https://plc.directory/${did}`) return json(200, doc);
      if (url.startsWith(`${pds}/xrpc/com.atproto.repo.getRecord?`)) {
        const q = new URL(url).searchParams;
        if (q.get('rkey') !== rkey || q.get('collection') !== BLUESKY_BINDING_COLLECTION || q.get('repo') !== did) return json(400, { error: 'RecordNotFound' });
        if (over.recordStatus) return json(over.recordStatus, { error: 'RecordNotFound' });
        return json(200, { uri, cid: 'bafyreiabc123', value: record });
      }
      if (url.startsWith('https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?')) return json(200, profile);
      return json(404, {});
    });
    const proof: BlueskyIdentityProof = {
      source: 'bluesky',
      subject: did,
      proof: { did, handle: 'alice.example', uri, cid: 'bafyreiabc123' },
      roomTagHash: roomHash,
      expiresAt,
    };
    return { proof, fetchFn, calls, roomHash };
  }

  it('DID doc → PDS → record → profile: verified with the profile name and avatar', async () => {
    const { proof, fetchFn, calls, roomHash } = await setup();
    const v = await verifyBlueskyIdentity(proof, K, roomKey, roomHash, { fetch: fetchFn }, NOW);
    expect(v).toMatchObject({ source: 'bluesky', subject: did, handle: 'alice.example', name: 'Alice B', iconUrl: 'https://cdn.example/a.jpg' });
    // The only hosts contacted: plc.directory, the PDS, the public AppView.
    expect(calls.map((u) => new URL(u).origin)).toEqual(['https://plc.directory', pds, 'https://public.api.bsky.app']);
    expect(parseIdentityProof(JSON.parse(JSON.stringify(proof)))).toEqual(proof);
  });

  it('rejects when the record names another key, room or expiry', async () => {
    const roomHash = await roomTagHash(roomKey);
    const key = await blindedCallKey(roomKey, K);
    const exp = new Date((nowSec + 3600) * 1000).toISOString();
    for (const record of [
      { key: await blindedCallKey(roomKey, getPublicKey(generateSecretKey())), room: roomHash, expiresAt: exp },
      { key, room: await roomTagHash(otherRoomKey), expiresAt: exp },
      { key, room: roomHash, expiresAt: new Date((nowSec + 7200) * 1000).toISOString() },
      { key: K, room: roomHash, expiresAt: exp },
    ]) {
      const { proof, fetchFn } = await setup({ record });
      expect(await verifyBlueskyIdentity(proof, K, roomKey, roomHash, { fetch: fetchFn }, NOW)).toBeNull();
    }
  });

  it('rejects an expired proof, a missing record, another sender key and a uri outside our collection', async () => {
    const { proof, fetchFn, roomHash } = await setup();
    expect(await verifyBlueskyIdentity(proof, K, roomKey, roomHash, { fetch: fetchFn }, NOW + 3601 * 1000)).toBeNull();
    const missing = await setup({ recordStatus: 400 });
    expect(await verifyBlueskyIdentity(missing.proof, K, roomKey, roomHash, { fetch: missing.fetchFn }, NOW)).toBeNull();
    // Someone else replays the proof with their own call key: the rkey/blinded key do not match.
    expect(await verifyBlueskyIdentity(proof, getPublicKey(generateSecretKey()), roomKey, roomHash, { fetch: fetchFn }, NOW)).toBeNull();
    const other = await setup({ uri: `at://${did}/app.bsky.feed.post/abc` });
    expect(await verifyBlueskyIdentity(other.proof, K, roomKey, roomHash, { fetch: other.fetchFn }, NOW)).toBeNull();
    // Replayed into another room.
    expect(await verifyBlueskyIdentity(proof, K, otherRoomKey, await roomTagHash(otherRoomKey), { fetch: fetchFn }, NOW)).toBeNull();
  });

  it('rejects a DID doc for another DID or a non-https PDS', async () => {
    const roomHash = await roomTagHash(roomKey);
    const a = await setup({ doc: { id: 'did:plc:zzzzzzzzzzzzzzzzzzzzzzzz', service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: pds }] } });
    expect(await verifyBlueskyIdentity(a.proof, K, roomKey, roomHash, { fetch: a.fetchFn }, NOW)).toBeNull();
    const b = await setup({ doc: { id: did, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'http://pds.example' }] } });
    expect(await verifyBlueskyIdentity(b.proof, K, roomKey, roomHash, { fetch: b.fetchFn }, NOW)).toBeNull();
  });

  it('the handle comes from the AppView (bidirectionally checked), not from the proof', async () => {
    const roomHash = await roomTagHash(roomKey);
    const s = await setup({ profile: { did, handle: 'handle.invalid' } });
    s.proof.proof.handle = 'bsky.app';
    const v = await verifyBlueskyIdentity(s.proof, K, roomKey, roomHash, { fetch: s.fetchFn }, NOW);
    expect(v!.handle).toBe(did);
  });

  it('resolvePds handles did:web via .well-known', async () => {
    const f = vi.fn(async (url: string) =>
      new Response(JSON.stringify({ id: 'did:web:example.com', service: [{ id: 'did:web:example.com#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.com/' }] })),
    );
    expect(await resolvePds('did:web:example.com', f)).toBe('https://pds.example.com');
    expect(f).toHaveBeenCalledWith('https://example.com/.well-known/did.json', expect.anything());
    expect(await resolvePds('did:key:xyz', f)).toBeNull();
  });
});

describe('IdentityVerifier cache', () => {
  it('checks a proof once per (call key, source) and reuses the result', async () => {
    const account = generateSecretKey();
    const K = getPublicKey(generateSecretKey());
    const p = await nostrProof(account, K, roomKey, Math.floor(Date.now() / 1000));
    const queryMetadata = vi.fn(async () => null);
    const v = new IdentityVerifier({ roomKey, queryMetadata, fetch: vi.fn() as any });
    const a = await v.verify(p, K);
    const b = await v.verify(p, K);
    expect(a).not.toBeNull();
    expect(b).toEqual(a);
    expect(queryMetadata).toHaveBeenCalledTimes(1);
    // A proof for K replayed by another key does not verify.
    expect(await v.verify(p, getPublicKey(generateSecretKey()))).toBeNull();
  });
});

describe('identity in messages', () => {
  const K = 'a'.repeat(64);
  it('a self-asserted verified/handle in the profile is dropped', () => {
    const m = parseSignal(JSON.stringify({ v: 1, type: 'chat', from: K, text: 'hi', profile: { name: 'x', verified: true, handle: 'bsky.app', source: 'bluesky' }, ts: 1 }), K)!;
    expect(m.profile!.verified).toBeUndefined();
    expect(m.profile!.handle).toBeUndefined();
  });

  it('identity only travels with a profile; a malformed one is dropped, not the message', async () => {
    const p = await nostrProof(generateSecretKey(), K);
    const withProfile = parseSignal(JSON.stringify({ v: 1, type: 'hello', from: K, profile: { name: 'x' }, identity: p, ts: 1 }), K)!;
    expect(withProfile.identity).toEqual(JSON.parse(JSON.stringify(p)));
    const noProfile = parseSignal(JSON.stringify({ v: 1, type: 'hello', from: K, identity: p, ts: 1 }), K)!;
    expect(noProfile.identity).toBeUndefined();
    const junk = parseSignal(JSON.stringify({ v: 1, type: 'hello', from: K, profile: { name: 'x' }, identity: { source: 'x' }, ts: 1 }), K)!;
    expect(junk).not.toBeNull();
    expect(junk.identity).toBeUndefined();
    const sealed = parseSealed(JSON.stringify({ profile: { name: 'x' }, identity: p }), 'raise')!;
    expect(sealed.identity).toEqual(JSON.parse(JSON.stringify(p)));
  });

  it('anonymous room: the identity (like the name) goes out only with the first chat/raise', () => {
    // Before revealing: hello/lower carry no profile, so no identity either.
    expect(profilePlacement('anonymous', 'listener', 'hello', false)).toBe('none');
    expect(profilePlacement('anonymous', 'listener', 'lower', false)).toBe('none');
    // The first chat (clear, to everyone) or raise (sealed, to the host) carries it.
    expect(profilePlacement('anonymous', 'listener', 'chat', false)).toBe('clear');
    expect(profilePlacement('anonymous', 'listener', 'raise', false)).toBe('sealed');
    // After that the hello carries it sealed to the host.
    expect(profilePlacement('anonymous', 'listener', 'hello', true)).toBe('sealed');
  });
});
