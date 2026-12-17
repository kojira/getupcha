import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { Event } from 'nostr-tools/core';
import {
  ACCEPT_WINDOW_MS,
  INVITE_TIMEOUT_MS,
  LOCK_TIMEOUT_MS,
  MATCH_KIND,
  MatchCore,
  RANDOM_ROOM_KIND,
  ROOM_CAP,
  RANDOM_TYPES,
  WAITER_KIND,
  WAITER_TTL_S,
  groupWaiters,
  hasVoice,
  isListedType,
  isRandomType,
  matchEvent,
  matchFilters,
  openMatchEvent,
  openRoomsFor,
  parseRandomRoom,
  parseWaiter,
  peerCoordinator,
  planFor,
  randomRoomTemplate,
  rankOrder,
  sameKindWaiters,
  waiterFilter,
  waiterTemplate,
  waitingCounts,
  type MatchMessage,
  type OpenRoom,
  type RandomRoom,
  type RandomType,
  type Waiter,
} from '../../src/random';
import { LIVE_KIND } from '../../src/live';
import { formatRoomFragment, hostFingerprint, newRoomSecret } from '../../src/room';

const NOW = 1_700_000_000;
const signed = (tmpl: Parameters<typeof finalizeEvent>[0], sk: Uint8Array): Event => JSON.parse(JSON.stringify(finalizeEvent(tmpl, sk)));
const pk = (i: number) => i.toString(16).padStart(64, '0');

describe('kinds', () => {
  it('are parameterized replaceable next to 31333, and the handshake is ephemeral', () => {
    for (const k of [WAITER_KIND, RANDOM_ROOM_KIND]) {
      expect(k).toBeGreaterThanOrEqual(30000);
      expect(k).toBeLessThan(40000);
      expect(k).not.toBe(LIVE_KIND);
    }
    expect(MATCH_KIND).toBeGreaterThanOrEqual(20000);
    expect(MATCH_KIND).toBeLessThan(30000);
  });

  it('four kinds with their caps: voice 6, text 10, voice 1on1 2, text 1on1 2', () => {
    expect(RANDOM_TYPES).toEqual(['voice', 'text', 'voice1', 'text1']);
    expect(ROOM_CAP).toEqual({ voice: 6, text: 10, voice1: 2, text1: 2 });
    for (const k of RANDOM_TYPES) expect(isRandomType(k)).toBe(true);
    expect(isRandomType('live')).toBe(false);
    expect(isRandomType('voice2')).toBe(false);
    expect(RANDOM_TYPES.filter(hasVoice)).toEqual(['voice', 'voice1']);
    // 1on1 rooms are never listed (never refilled).
    expect(RANDOM_TYPES.filter(isListedType)).toEqual(['voice', 'text']);
  });
});

describe('waiter presence', () => {
  it('round-trips with its type, expires, and rejects bad signatures and stale events', () => {
    const sk = generateSecretKey();
    const ev = signed(waiterTemplate('text', true, NOW), sk);
    expect(ev.tags).toContainEqual(['expiration', String(NOW + WAITER_TTL_S)]);
    expect(parseWaiter(ev, NOW + 1)).toMatchObject({ pubkey: getPublicKey(sk), type: 'text', waiting: true });
    expect(parseWaiter(ev, NOW + WAITER_TTL_S)).toBeNull();
    // (a fresh copy: verifyEvent marks the checked object as verified)
    expect(parseWaiter({ ...JSON.parse(JSON.stringify(ev)), content: ev.content.replace('text', 'voice') }, NOW + 1)).toBeNull();
    expect(parseWaiter(signed(waiterTemplate('voice', true, NOW + 600), sk), NOW)).toBeNull();
    const gone = parseWaiter(signed(waiterTemplate('voice', false, NOW, 'ab'.repeat(16)), sk), NOW + 1);
    expect(gone).toMatchObject({ waiting: false, room: 'ab'.repeat(16) });
  });

  it('carries each of the four kinds; the old v1 presence (host-centred rooms) is ignored', () => {
    const sk = generateSecretKey();
    for (const k of RANDOM_TYPES) expect(parseWaiter(signed(waiterTemplate(k, true, NOW), sk), NOW + 1)?.type).toBe(k);
    const old = signed({ ...waiterTemplate('voice', true, NOW), content: JSON.stringify({ v: 1, status: 'waiting', type: 'voice' }) }, sk);
    expect(parseWaiter(old, NOW + 1)).toBeNull();
  });
});

const waiter = (i: number, type: RandomType, extra: Partial<Waiter> = {}): Waiter => ({
  pubkey: pk(i),
  type,
  waiting: true,
  createdAt: NOW,
  expiresAt: NOW + WAITER_TTL_S,
  id: i.toString(16).padStart(64, '0'),
  ...extra,
});

describe('kinds never mix', () => {
  const all = [waiter(1, 'voice'), waiter(2, 'text'), waiter(3, 'voice1'), waiter(4, 'text1'), waiter(5, 'voice1'), waiter(6, 'voice'), waiter(7, 'voice', { waiting: false })];

  it('a waiter sees only the others of its own kind', () => {
    expect(sameKindWaiters(pk(3), 'voice1', all, NOW)).toEqual([pk(5)]);
    expect(sameKindWaiters(pk(1), 'voice', all, NOW)).toEqual([pk(6)]);
    expect(sameKindWaiters(pk(2), 'text', all, NOW)).toEqual([]);
    expect(sameKindWaiters(pk(4), 'text1', all, NOW)).toEqual([]);
    // Skipped (missed our invite) until it publishes a newer presence.
    expect(sameKindWaiters(pk(1), 'voice', all, NOW, new Map([[pk(6), NOW]]))).toEqual([]);
    expect(sameKindWaiters(pk(1), 'voice', all, NOW, new Map([[pk(6), NOW - 1]]))).toEqual([pk(6)]);
  });

  it('the chooser counts each kind apart', () => {
    expect(waitingCounts(all, NOW)).toEqual({ voice: 2, text: 1, voice1: 2, text1: 1 });
    expect(waitingCounts(all, NOW + WAITER_TTL_S)).toEqual({ voice: 0, text: 0, voice1: 0, text1: 0 });
  });

  it('rooms of another kind are never offered', () => {
    const rooms = [room(1, 'aa', 'text', 2), room(2, 'bb', 'voice', 2)];
    expect(openRoomsFor('voice', rooms, [], null, NOW).map((r) => r.roomTag)).toEqual(['bb'.repeat(16)]);
    expect(openRoomsFor('text', rooms, [], null, NOW).map((r) => r.roomTag)).toEqual(['aa'.repeat(16)]);
  });

  it('an invite for another kind is never accepted', () => {
    const sent: MatchMessage[] = [];
    for (const [mine, theirs] of [['voice', 'voice1'], ['voice1', 'text1'], ['text', 'text1'], ['text1', 'voice']] as const) {
      const core = new MatchCore(pk(2), mine, (_to, m) => sent.push(m));
      core.receive(pk(1), { type: 'invite', nonce: '1'.repeat(16), kind: theirs }, 0);
      expect(core.state).toBe('waiting');
    }
    expect(sent).toEqual([]);
  });
});

function room(i: number, tag: string, type: RandomType, count: number, createdAt = NOW): RandomRoom {
  return { pubkey: pk(i), roomTag: tag.repeat(16), open: true, type, count, cap: ROOM_CAP[type], createdAt, expiresAt: createdAt + 150, id: pk(1000 + i), fragment: '#' + tag, link: null };
}

describe('1on1 never gets a third member', () => {
  it('a 1on1 listing is refused, and no 1on1 room is ever offered', () => {
    const sk = generateSecretKey();
    const link = { v: 2 as const, secret: newRoomSecret(), hostFp: hostFingerprint(getPublicKey(sk)) };
    for (const type of ['voice1', 'text1'] as const) {
      const info = { roomTag: 'cd'.repeat(16), type, count: 1, url: `https://getupchat.app/#${formatRoomFragment(link)}` };
      expect(parseRandomRoom(signed(randomRoomTemplate(info, true, NOW), sk), NOW + 1)).toBeNull();
      // Even a (forged) open listing with one person: nothing to go into.
      expect(openRoomsFor(type, [room(1, 'aa', type, 1)], [], null, NOW)).toEqual([]);
    }
  });

  it('three 1on1 waiters: one pair, the third waits', () => {
    const all = [pk(1), pk(2), pk(3)];
    const plans = all.map((me) => planFor(me, all.filter((p) => p !== me), [], ROOM_CAP.voice1, 5));
    const hosts = plans.filter((p) => p.kind === 'host');
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toMatchObject({ invite: [expect.any(String)] });
    expect(plans.filter((p) => p.kind === 'wait' && !p.host)).toHaveLength(1);
  });

  it('many 1on1 waiters through the real handshake: only pairs', () => {
    const { room: rooms } = simulate(21, ROOM_CAP.voice1, (_me, left) => left, 7, false);
    const sizes = [...new Set(rooms.values())].map((h) => [...rooms.values()].filter((x) => x === h).length);
    expect(Math.max(...sizes)).toBe(2);
    expect(sizes.filter((n) => n === 2)).toHaveLength(10);
  });
});

describe('peer-room coordinator', () => {
  it('is the lowest member pubkey; everyone with the same members agrees', () => {
    expect(peerCoordinator([pk(5), pk(2), pk(9)])).toBe(pk(2));
    expect(peerCoordinator([pk(9), pk(5), pk(2)])).toBe(pk(2));
    expect(peerCoordinator([])).toBeNull();
  });

  it('hands over when the coordinator leaves, and again until the last member', () => {
    const members = new Set([pk(4), pk(1), pk(7)]);
    const seen: (string | null)[] = [];
    for (const leaving of [pk(1), pk(4), pk(7)]) {
      seen.push(peerCoordinator(members));
      members.delete(leaving);
    }
    seen.push(peerCoordinator(members));
    expect(seen).toEqual([pk(1), pk(4), pk(7), null]);
    // A newcomer lower than the coordinator takes over (the old one ends its listing).
    expect(peerCoordinator([pk(4), pk(7), pk(3)])).toBe(pk(3));
  });

  it('waiters count the newest listing of a room, whoever published it (handover keeps the room listed)', () => {
    // The first coordinator's listing, then the next one's after it left (newer, its own address).
    const first = room(1, 'aa', 'voice', 3, NOW - 30);
    const next = { ...room(2, 'aa', 'voice', 2, NOW - 5) };
    expect(openRoomsFor('voice', [first, next], [], null, NOW)).toEqual([{ roomTag: 'aa'.repeat(16), fragment: '#aa', space: 4 }]);
    // The old coordinator's "ended" replacement does not hide the room.
    const ended = { ...first, open: false, createdAt: NOW - 4 };
    expect(openRoomsFor('voice', [ended, next], [], null, NOW)).toHaveLength(1);
    // Waiters who went in after the listing take space; a full room is not offered; the room just left is excluded.
    const went = [waiter(8, 'voice', { waiting: false, room: 'aa'.repeat(16), createdAt: NOW - 2 })];
    expect(openRoomsFor('voice', [next], went, null, NOW)[0].space).toBe(3);
    expect(openRoomsFor('voice', [room(3, 'bb', 'voice', 6)], [], null, NOW)).toEqual([]);
    expect(openRoomsFor('voice', [next], [], 'aa'.repeat(16), NOW)).toEqual([]);
  });
});

describe('peer room listing', () => {
  it('carries the kind and count; any member may list it (the coordinator changes)', () => {
    const sk = generateSecretKey();
    const link = { v: 2 as const, secret: newRoomSecret(), hostFp: hostFingerprint(getPublicKey(sk)) };
    const info = { roomTag: 'cd'.repeat(16), type: 'text' as const, count: 3, url: `https://getupchat.app/#${formatRoomFragment(link)}` };
    const r = parseRandomRoom(signed(randomRoomTemplate(info, true, NOW), sk), NOW + 1);
    expect(r).toMatchObject({ open: true, type: 'text', count: 3, cap: 10, fragment: '#' + formatRoomFragment(link) });
    const other = generateSecretKey();
    expect(parseRandomRoom(signed(randomRoomTemplate(info, true, NOW), other), NOW + 1)).toMatchObject({ open: true, pubkey: getPublicKey(other) });
    expect(parseRandomRoom(signed(randomRoomTemplate(info, false, NOW), sk), NOW + 1)).toMatchObject({ open: false });
    const bad = signed(randomRoomTemplate(info, true, NOW), sk);
    expect(parseRandomRoom({ ...JSON.parse(JSON.stringify(bad)), content: bad.content.replace('"n":3', '"n":1') }, NOW + 1)).toBeNull();
  });

  it('the waiting room asks for waiters, listings and handshakes in one REQ with windows and limits (no live list)', () => {
    const f = matchFilters(pk(1), NOW);
    expect(f.map((x) => x.kinds![0])).toEqual([WAITER_KIND, RANDOM_ROOM_KIND, MATCH_KIND]);
    expect(f[0]).toEqual(waiterFilter(NOW));
    expect(f[0].since).toBe(NOW - 120);
    expect(f[0].limit).toBeGreaterThan(0);
    expect(f[1].limit).toBeGreaterThan(0);
    expect(f[2]['#p']).toEqual([pk(1)]);
    expect(f.some((x) => x.kinds!.includes(LIVE_KIND))).toBe(false);
  });
});

describe('handshake messages', () => {
  it('are sealed to the recipient and checked', () => {
    const a = generateSecretKey();
    const b = generateSecretKey();
    const now = Math.floor(Date.now() / 1000);
    const ev = matchEvent({ type: 'invite', nonce: '0123456789abcdef', kind: 'voice' }, a, getPublicKey(b));
    expect(ev.content).not.toContain('invite');
    expect(openMatchEvent(ev, b, getPublicKey(b), now)).toEqual({ from: getPublicKey(a), msg: { type: 'invite', nonce: '0123456789abcdef', kind: 'voice' } });
    const c = generateSecretKey();
    expect(openMatchEvent(ev, c, getPublicKey(c), now)).toBeNull();
    expect(openMatchEvent(ev, b, getPublicKey(b), now + 120)).toBeNull();
    // A go must name a room hosted by its sender.
    const foreign = { v: 2 as const, secret: newRoomSecret(), hostFp: hostFingerprint(getPublicKey(c)) };
    expect(openMatchEvent(matchEvent({ type: 'go', nonce: '0123456789abcdef', fragment: '#' + formatRoomFragment(foreign) }, a, getPublicKey(b)), b, getPublicKey(b), now)).toBeNull();
  });
});

describe('grouping', () => {
  it('100 waiters make ceil(100 / cap) groups, nobody twice, sizes within one', () => {
    const all = Array.from({ length: 100 }, (_, i) => pk(i + 1));
    for (const cap of [ROOM_CAP.voice, ROOM_CAP.text]) {
      const groups = groupWaiters(rankOrder(all, 7), cap);
      expect(groups).toHaveLength(Math.ceil(100 / cap));
      const flat = groups.flat();
      expect(flat).toHaveLength(100);
      expect(new Set(flat).size).toBe(100);
      const sizes = groups.map((g) => g.length);
      expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(cap);
    }
    expect(groupWaiters(['a', 'b', 'c', 'd', 'e', 'f', 'g'], 6).map((g) => g.length)).toEqual([4, 3]);
  });

  it('the order is shared (any input order) and reshuffled every bucket', () => {
    const all = Array.from({ length: 20 }, (_, i) => pk(i + 1));
    expect(rankOrder([...all].reverse(), 3)).toEqual(rankOrder(all, 3));
    expect(rankOrder(all, 4)).not.toEqual(rankOrder(all, 3));
  });

  it('everyone with the same view agrees: one host per group, invitees expect that host', () => {
    const all = Array.from({ length: 23 }, (_, i) => pk(i + 1));
    const hosts = new Map<string, string[]>();
    const expects = new Map<string, string>();
    for (const me of all) {
      const plan = planFor(me, all.filter((p) => p !== me), [], ROOM_CAP.voice, 9);
      if (plan.kind === 'host') hosts.set(me, plan.invite);
      else if (plan.kind === 'wait' && plan.host) expects.set(me, plan.host);
    }
    expect(hosts.size).toBe(Math.ceil(23 / 6));
    for (const [h, invite] of hosts) for (const p of invite) expect(expects.get(p)).toBe(h);
    expect(new Set([...hosts.values()].flat()).size).toBe(23 - hosts.size);
  });

  it('rooms with space are filled first, by rank; the rest are grouped', () => {
    const all = Array.from({ length: 5 }, (_, i) => pk(i + 1));
    const rooms: OpenRoom[] = [{ roomTag: 'aa'.repeat(16), fragment: '#x', space: 2 }];
    const plans = all.map((me) => planFor(me, all.filter((p) => p !== me), rooms, 6, 1));
    expect(plans.filter((p) => p.kind === 'join')).toHaveLength(2);
    expect(plans.filter((p) => p.kind === 'host')).toHaveLength(1);
    // A third waiter alone and a room with space: it goes in, nobody hosts.
    expect(planFor(pk(9), [], rooms, 6, 1)).toEqual({ kind: 'join', fragment: '#x', roomTag: 'aa'.repeat(16) });
    expect(planFor(pk(9), [], [], 6, 1)).toEqual({ kind: 'wait' });
  });
});

/** Simulated waiters with the real MatchCore and a lossless, instant network. */
function simulate(n: number, cap: number, views: (me: string, all: string[]) => string[], seed = 1, listed = true) {
  const all = Array.from({ length: n }, (_, i) => pk(i + 1 + seed * 1000));
  const inbox: { to: string; from: string; msg: MatchMessage }[] = [];
  const room = new Map<string, string>(); // member → host
  const cores = new Map<string, MatchCore>();
  let nonce = 0;
  for (const me of all) cores.set(me, new MatchCore(me, 'voice', (to, msg) => inbox.push({ to, from: me, msg }), () => (++nonce).toString(16).padStart(16, '0')));
  const nonceOf = new Map<string, string>();
  let t = 0;
  const deliver = () => {
    while (inbox.length) {
      const { to, from, msg } = inbox.shift()!;
      const core = cores.get(to)!;
      const n0 = core.currentNonce;
      const r = core.receive(from, msg, t);
      if (r && 'host' in r) {
        expect(room.has(to)).toBe(false);
        room.set(to, to);
        for (const p of r.host) inbox.push({ to: p, from: to, msg: { type: 'go', nonce: n0, fragment: 'room-of-' + to } });
      } else if (r && 'go' in r) {
        expect(room.has(to)).toBe(false);
        room.set(to, r.go.slice('room-of-'.length));
      }
    }
  };
  for (let round = 0; round < 30 && room.size < n; round++) {
    const left = all.filter((p) => !room.has(p));
    for (const me of left) {
      const core = cores.get(me)!;
      if (core.state !== 'waiting') continue;
      // Rooms made in earlier rounds are listed with their counts (rule 1: fill them first).
      const hosts = [...new Set(room.values())];
      const rooms: OpenRoom[] = listed
        ? hosts.map((h) => ({ roomTag: h, fragment: 'room-of-' + h, space: cap - [...room.values()].filter((x) => x === h).length })).filter((r) => r.space > 0)
        : [];
      const plan = planFor(me, views(me, left).filter((p) => p !== me && !room.has(p)), rooms, cap, round);
      if (plan.kind === 'join') {
        cores.get(me)!.finish();
        room.set(me, plan.roomTag);
        continue;
      }
      if (plan.kind === 'host') {
        core.invite(plan.invite, t);
        nonceOf.set(me, core.currentNonce);
      }
    }
    deliver();
    t += ACCEPT_WINDOW_MS;
    for (const me of all) {
      const core = cores.get(me)!;
      const n0 = core.currentNonce;
      const r = core.tick(t);
      if (r && 'host' in r) {
        room.set(me, me);
        for (const p of r.host) inbox.push({ to: p, from: me, msg: { type: 'go', nonce: n0, fragment: 'room-of-' + me } });
      }
    }
    deliver();
    t += Math.max(INVITE_TIMEOUT_MS, LOCK_TIMEOUT_MS);
    for (const core of cores.values()) core.tick(t);
    deliver();
  }
  return { all, room };
}

describe('MatchCore', () => {
  it('host invites, invitees accept, go to all: one room', () => {
    const { all, room } = simulate(5, 6, (_me, left) => left);
    expect(room.size).toBe(5);
    expect(new Set(room.values()).size).toBe(1);
    expect(all.filter((p) => room.get(p) === p)).toHaveLength(1);
  });

  it('100 waiters with the same view: ceil(100 / cap) rooms, nobody in two', () => {
    for (const cap of [6, 10]) {
      const { room } = simulate(100, cap, (_me, left) => left, cap);
      expect(room.size).toBe(100);
      const hosts = new Set(room.values());
      expect(hosts.size).toBe(Math.ceil(100 / cap));
      for (const h of hosts) expect(room.get(h)).toBe(h);
      const sizes = [...hosts].map((h) => [...room.values()].filter((x) => x === h).length);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(cap);
    }
  });

  it('slightly different views still converge, never two rooms or two hosts for anyone', () => {
    // Each waiter misses a few others (presence not arrived yet), differently.
    let s = 42;
    const rnd = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const { room } = simulate(60, 6, (_me, left) => left.filter(() => rnd() > 0.1), 3);
    expect(room.size).toBe(60);
    for (const [member, h] of room) {
      expect(room.get(h)).toBe(h);
      if (member !== h) expect(room.get(member)).not.toBe(member);
    }
    const sizes = [...new Set(room.values())].map((h) => [...room.values()].filter((x) => x === h).length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(6);
  });

  it('an invitee takes one invite at a time; a late accept is cancelled; a lock times out', () => {
    const sent: [string, MatchMessage][] = [];
    const b = new MatchCore(pk(2), 'voice', (to, m) => sent.push([to, m]));
    b.receive(pk(1), { type: 'invite', nonce: '1'.repeat(16), kind: 'voice' }, 0);
    expect(b.state).toBe('locked');
    b.receive(pk(3), { type: 'invite', nonce: '2'.repeat(16), kind: 'voice' }, 0);
    expect(sent.filter(([, m]) => m.type === 'accept')).toHaveLength(1);
    // A go from someone else does nothing.
    expect(b.receive(pk(3), { type: 'go', nonce: '2'.repeat(16), fragment: '#x' }, 0)).toBeNull();
    b.tick(LOCK_TIMEOUT_MS);
    expect(b.state).toBe('waiting');
    // Another type is never accepted.
    b.receive(pk(4), { type: 'invite', nonce: '3'.repeat(16), kind: 'text' }, 0);
    expect(b.state).toBe('waiting');

    const a = new MatchCore(pk(5), 'voice', (to, m) => sent.push([to, m]));
    a.invite([pk(6)], 0);
    a.tick(INVITE_TIMEOUT_MS);
    expect(a.state).toBe('waiting');
    sent.length = 0;
    a.receive(pk(6), { type: 'accept', nonce: '0'.repeat(16) }, INVITE_TIMEOUT_MS + 1);
    expect(sent).toEqual([[pk(6), { type: 'cancel', nonce: '0'.repeat(16) }]]);
  });

  it('two who both think they host: the lower pubkey keeps hosting', () => {
    const sent: [string, string, MatchMessage][] = [];
    const lo = new MatchCore(pk(1), 'voice', (to, m) => sent.push([pk(1), to, m]));
    const hi = new MatchCore(pk(2), 'voice', (to, m) => sent.push([pk(2), to, m]));
    lo.invite([pk(2)], 0);
    hi.invite([pk(1)], 0);
    const [toHi, toLo] = [sent.find(([f]) => f === pk(1))!, sent.find(([f]) => f === pk(2))!];
    expect(lo.receive(pk(2), toLo[2], 0)).toBeNull();
    expect(lo.state).toBe('inviting');
    hi.receive(pk(1), toHi[2], 0);
    expect(hi.state).toBe('locked');
    const accept = sent.find(([f, , m]) => f === pk(2) && m.type === 'accept')!;
    expect(lo.receive(pk(2), accept[2], 0)).toEqual({ host: [pk(2)] });
  });
});
