import { describe, expect, it, vi, afterEach } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { Event } from 'nostr-tools/core';
import {
  ENDED_TTL_S,
  LISTING_REFRESH_MS,
  LISTING_TTL_S,
  LIVE_KIND,
  LIVE_LIST_LIMIT,
  LiveAnnouncer,
  LiveList,
  deletionTemplate,
  listingMatchesRoom,
  listingTemplate,
  liveFilter,
  parseListing,
  type ListingInfo,
  type LiveRoom,
} from '../../src/live';
import { deriveRoomKeys, formatRoomFragment, hostFingerprint, newRoomSecret, type RoomLinkV2 } from '../../src/room';

async function room(sk = generateSecretKey(), name = 'Night talk') {
  const link: RoomLinkV2 = { v: 2, secret: newRoomSecret(), hostFp: hostFingerprint(getPublicKey(sk)) };
  const keys = await deriveRoomKeys(link.secret);
  const info: ListingInfo = { roomTag: keys.tag, roomName: name, mode: 'anonymous', startedAt: 1_700_000_000, url: `https://getupchat.app/#${formatRoomFragment(link)}` };
  return { sk, link, info };
}

const NOW = 1_700_000_100;
/** Signed, then through JSON like a relay's event (drops nostr-tools' cached "verified" mark). */
const signed = (tmpl: Parameters<typeof finalizeEvent>[0], sk: Uint8Array): Event => JSON.parse(JSON.stringify(finalizeEvent(tmpl, sk)));

describe('listing events (kind 31333)', () => {
  it('builds a parameterized replaceable event: d = room tag, NIP-40 expiration now + 15 min, JSON content', async () => {
    const { info } = await room();
    const t = listingTemplate(info, 'live', NOW);
    expect(t.kind).toBe(LIVE_KIND);
    expect(LIVE_KIND).toBeGreaterThanOrEqual(30000);
    expect(LIVE_KIND).toBeLessThan(40000);
    expect(t.tags).toContainEqual(['d', info.roomTag]);
    expect(t.tags).toContainEqual(['expiration', String(NOW + LISTING_TTL_S)]);
    expect(JSON.parse(t.content)).toEqual({ v: 1, status: 'live', name: 'Night talk', mode: 'anonymous', started_at: info.startedAt, url: info.url });
    // Ended: a short expiration and no room data.
    const ended = listingTemplate(info, 'ended', NOW);
    expect(ended.tags).toContainEqual(['expiration', String(NOW + ENDED_TTL_S)]);
    expect(JSON.parse(ended.content)).toEqual({ v: 1, status: 'ended' });
  });

  it('parses its own listing back, with the fragment of the link only', async () => {
    const { sk, link, info } = await room();
    const r = parseListing(signed(listingTemplate(info, 'live', NOW), sk), NOW) as LiveRoom;
    expect(r).toMatchObject({ status: 'live', roomTag: info.roomTag, roomName: 'Night talk', mode: 'anonymous', startedAt: info.startedAt, expiresAt: NOW + LISTING_TTL_S, pubkey: getPublicKey(sk) });
    expect(r.fragment).toBe('#' + formatRoomFragment(link));
    expect(await listingMatchesRoom(r)).toBe(true);
    const ended = parseListing(signed(listingTemplate(info, 'ended', NOW + 1), sk), NOW + 1);
    expect(ended).toMatchObject({ status: 'ended', roomTag: info.roomTag });
  });

  it('keeps the room mode the host chose (public rooms are not forced to anonymous); unknown modes are dropped', async () => {
    const { sk, info } = await room();
    for (const mode of ['anonymous', 'named-host', 'named-everyone'] as const) {
      const r = parseListing(signed(listingTemplate({ ...info, mode }, 'live', NOW), sk), NOW) as LiveRoom;
      expect(r.mode).toBe(mode);
    }
    const bad = listingTemplate(info, 'live', NOW);
    bad.content = bad.content.replace('"anonymous"', '"secret"');
    expect(parseListing(signed(bad, sk), NOW)).toBeNull();
  });

  it('cleans the room name (control characters, length limit)', async () => {
    const { sk, info } = await room(undefined, '<b>x</b>\n\u0007' + 'あ'.repeat(100));
    const r = parseListing(signed(listingTemplate(info, 'live', NOW), sk), NOW) as LiveRoom;
    expect(r.roomName.startsWith('<b>x</b> あ')).toBe(true);
    expect(Array.from(r.roomName)).toHaveLength(60);
  });

  it('drops expired, malformed, forged and over-long listings', async () => {
    const { sk, info } = await room();
    const good = listingTemplate(info, 'live', NOW);
    const withTags = (tags: string[][]) => ({ ...good, tags });
    const withContent = (c: unknown) => ({ ...good, content: typeof c === 'string' ? c : JSON.stringify(c) });
    const content = JSON.parse(good.content);
    // expired, no expiration, an expiration beyond 15 min
    expect(parseListing(signed(good, sk), NOW + LISTING_TTL_S)).toBeNull();
    expect(parseListing(signed(withTags([['d', info.roomTag]]), sk), NOW)).toBeNull();
    expect(parseListing(signed(withTags([['d', info.roomTag], ['expiration', String(NOW + LISTING_TTL_S + 1)]]), sk), NOW)).toBeNull();
    // no or odd d tag
    expect(parseListing(signed(withTags([['expiration', String(NOW + 60)]]), sk), NOW)).toBeNull();
    expect(parseListing(signed(withTags([['d', 'room'], ['expiration', String(NOW + 60)]]), sk), NOW)).toBeNull();
    // created in the future
    expect(parseListing(signed({ ...good, created_at: NOW + 600, tags: [['d', info.roomTag], ['expiration', String(NOW + 700)]] }, sk), NOW)).toBeNull();
    // content
    expect(parseListing(signed(withContent('not json'), sk), NOW)).toBeNull();
    expect(parseListing(signed(withContent({ ...content, v: 2 }), sk), NOW)).toBeNull();
    expect(parseListing(signed(withContent({ ...content, status: 'paused' }), sk), NOW)).toBeNull();
    expect(parseListing(signed(withContent({ ...content, name: 42 }), sk), NOW)).toBeNull();
    expect(parseListing(signed(withContent({ ...content, mode: 'everyone' }), sk), NOW)).toBeNull();
    expect(parseListing(signed(withContent({ ...content, started_at: 'yesterday' }), sk), NOW)).toBeNull();
    expect(parseListing(signed(withContent({ ...content, url: 'https://getupchat.app/' }), sk), NOW)).toBeNull();
    expect(parseListing(signed(withContent({ ...content, url: 'javascript:alert(1)' }), sk), NOW)).toBeNull();
    expect(parseListing(signed(withContent({ ...content, pad: 'x'.repeat(2000) }), sk), NOW)).toBeNull();
    // someone else listing this room (the fingerprint names the host)
    expect(parseListing(signed(good, generateSecretKey()), NOW)).toBeNull();
    // a bad signature
    const ev = signed(good, sk);
    expect(parseListing({ ...ev, content: ev.content.replace('Night', 'Nite') }, NOW)).toBeNull();
    // wrong kind
    expect(parseListing(signed({ ...good, kind: 30311 }, sk), NOW)).toBeNull();
  });

  it('rejects a listing whose d tag is not the room the link opens', async () => {
    const { sk, info } = await room();
    const other = await room(sk);
    const r = parseListing(signed(listingTemplate({ ...info, url: other.info.url }, 'live', NOW), sk), NOW) as LiveRoom;
    expect(r).not.toBeNull();
    expect(await listingMatchesRoom(r)).toBe(false);
  });

  it('deletion: NIP-09 by address and id, with an expiration', () => {
    const t = deletionTemplate('ab'.repeat(32), 'cd'.repeat(16), 'ef'.repeat(32), NOW);
    expect(t.kind).toBe(5);
    expect(t.tags).toEqual([
      ['e', 'ef'.repeat(32)],
      ['a', `${LIVE_KIND}:${'ab'.repeat(32)}:${'cd'.repeat(16)}`],
      ['k', String(LIVE_KIND)],
      ['expiration', String(NOW + LISTING_TTL_S)],
    ]);
  });
});

describe('liveFilter', () => {
  it('is one REQ filter: the listing kind, since now − 15 min, a limit', () => {
    expect(liveFilter(NOW)).toEqual({ kinds: [LIVE_KIND], since: NOW - LISTING_TTL_S, limit: LIVE_LIST_LIMIT });
  });
});

describe('LiveList', () => {
  it('keeps the newest version per room; ended and expired rooms drop out; newest first', async () => {
    const a = await room();
    const b = await room();
    const list = new LiveList();
    const live = (r: Awaited<ReturnType<typeof room>>, at: number, startedAt: number) =>
      parseListing(signed(listingTemplate({ ...r.info, startedAt }, 'live', at), r.sk), at)!;
    expect(list.apply(live(a, NOW, NOW - 100))).toBe(true);
    expect(list.apply(live(b, NOW, NOW - 50))).toBe(true);
    expect(list.rooms(NOW).map((r) => r.roomTag)).toEqual([b.info.roomTag, a.info.roomTag]);
    // An older version does not replace a newer one.
    const ended = parseListing(signed(listingTemplate(a.info, 'ended', NOW + 5), a.sk), NOW + 5)!;
    expect(list.apply(live(a, NOW - 1, NOW - 100))).toBe(false);
    expect(list.apply(ended)).toBe(true);
    expect(list.apply(live(a, NOW + 4, NOW - 100))).toBe(false);
    expect(list.rooms(NOW + 5).map((r) => r.roomTag)).toEqual([b.info.roomTag]);
    // b expires without an end.
    expect(list.rooms(NOW + LISTING_TTL_S)).toEqual([]);
  });
});

describe('LiveAnnouncer', () => {
  afterEach(() => vi.useRealTimers());

  it('lists at start, refreshes every 10 min (not more), ends with an ended replacement plus a deletion', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW * 1000);
    const { sk, info } = await room();
    const sent: Event[] = [];
    const a = new LiveAnnouncer(info, sk, (ev) => sent.push(ev));
    a.start();
    a.start();
    expect(sent).toHaveLength(1);
    expect(parseListing(sent[0], NOW)?.status).toBe('live');
    vi.advanceTimersByTime(LISTING_REFRESH_MS - 1000);
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(2);
    expect(sent[1].created_at).toBe(NOW + LISTING_REFRESH_MS / 1000);
    expect(sent[1].tags).toContainEqual(['expiration', String(sent[1].created_at + LISTING_TTL_S)]);
    a.resend();
    expect(sent[2].id).toBe(sent[1].id);
    a.end();
    expect(sent).toHaveLength(5);
    expect(parseListing(sent[3], sent[3].created_at)?.status).toBe('ended');
    expect(sent[3].created_at).toBeGreaterThan(sent[1].created_at);
    expect(sent[4].kind).toBe(5);
    expect(sent[4].tags).toContainEqual(['e', sent[1].id]);
    a.end();
    a.resend();
    vi.advanceTimersByTime(LISTING_REFRESH_MS * 3);
    expect(sent).toHaveLength(5);
    expect(a.live).toBe(false);
  });

  it('a room never started publishes nothing on end', async () => {
    const { sk, info } = await room();
    const sent: Event[] = [];
    new LiveAnnouncer(info, sk, (ev) => sent.push(ev)).end();
    expect(sent).toEqual([]);
  });
});
