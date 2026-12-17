// ランダム: the waiting rooms' matching. Waiters announce themselves on the room
// relays (one presence event each, with the kind they chose), see the same
// list, and agree on groups from a shared hash order; the first of each group
// opens a new peer room after a small invite/accept/go handshake. A peer room
// has no host: its hidden coordinator (the lowest call pubkey among the
// members, see `peerCoordinator`) lists it with its member count, so later
// waiters of the same kind fill it first. 1on1 rooms are never listed.
import { finalizeEvent, verifyEvent } from 'nostr-tools/pure';
import type { Event, EventTemplate } from 'nostr-tools/core';
import type { Filter } from 'nostr-tools/filter';
import * as nip44 from 'nostr-tools/nip44';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { formatRoomFragment, hostFingerprint, parseRoomFragment, roomFragmentFromText, type RoomLinkV2 } from './room';

/**
 * Waiter presence: a parameterized replaceable kind (d = WAITER_D), next to the
 * public listing's 31333. Getupcha-only, not in the registry of kinds.
 */
export const WAITER_KIND = 31334;
/** A peer room's listing (by its coordinator; d = room tag). /#/live never reads this kind. */
export const RANDOM_ROOM_KIND = 31335;
/** The match handshake (invite / accept / go / cancel): ephemeral, NIP-44 sealed to the one recipient (`p`). */
export const MATCH_KIND = 21334;

const WAITER_D = 'getupcha-random';
/** A waiter's presence lives this long (NIP-40) ... */
export const WAITER_TTL_S = 110;
/** ... and is refreshed this often while waiting (100 waiters ≈ 2 events/s on the relays). */
export const WAITER_REFRESH_MS = 50_000;
/** A random room's listing lives this long and is refreshed every ROOM_REFRESH_MS (sooner when the count changes, at most every ROOM_MIN_GAP_MS). */
export const ROOM_TTL_S = 150;
export const ROOM_REFRESH_MS = 60_000;
export const ROOM_MIN_GAP_MS = 10_000;
/** The "gone"/"ended" replacements and the NIP-09 deletions expire after this. */
const GONE_TTL_S = 60;
/** Subscription windows and limits (one REQ): only the last couple of minutes. */
const WAITER_WINDOW_S = 120;
const WAITER_LIMIT = 300;
const ROOM_LIMIT = 100;
/** Accepted clock skew for created_at in the future. */
const MAX_SKEW_S = 60;
/** Handshake messages older than this are ignored. */
const MATCH_MAX_AGE_S = 30;
const MAX_CONTENT_LENGTH = 1024;

/** Content version of the waiter presence and the room listing (v1 = the old host-centred random rooms, ignored). */
const V = 2;

/** The waiting rooms: voice or text, a group or 1on1. Waiters match only the same kind. */
export type RandomType = 'voice' | 'text' | 'voice1' | 'text1';
export const RANDOM_TYPES: readonly RandomType[] = ['voice', 'text', 'voice1', 'text1'];
export const isRandomType = (x: unknown): x is RandomType => typeof x === 'string' && (RANDOM_TYPES as readonly string[]).includes(x);
/** People per peer room: a voice room is a full WebRTC mesh; a text room carries no media. */
export const ROOM_CAP: Record<RandomType, number> = { voice: 6, text: 10, voice1: 2, text1: 2 };
/** Voice rooms (mesh audio); the others are chat only. */
export const hasVoice = (type: RandomType) => type === 'voice' || type === 'voice1';
/** 1on1 rooms are full at 2 and never refilled, so they are never listed. */
export const isListedType = (type: RandomType) => ROOM_CAP[type] > 2;

/** Groups are reshuffled every bucket (the same for everyone with a roughly right clock). */
export const BUCKET_S = 30;
/** Host: send `go` once everyone accepted, or this long after the invites if someone did. */
export const ACCEPT_WINDOW_MS = 4_000;
/** Host: nobody accepted by now → back to waiting. */
export const INVITE_TIMEOUT_MS = 8_000;
/** Invitee: no `go` by now → back to waiting. */
export const LOCK_TIMEOUT_MS = 12_000;

const nowSec = () => Math.floor(Date.now() / 1000);
const HEX64 = /^[0-9a-f]{64}$/;
const NONCE = /^[0-9a-f]{16}$/;

function tagValue(ev: Event, name: string): string | undefined {
  return ev.tags.find((t) => t[0] === name)?.[1];
}

function parseJson(s: string): any {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/** Common checks of our addressable events; returns the expiration or null. */
function checkAddressable(ev: Event, kind: number, ttl: number, now: number): number | null {
  if (!ev || ev.kind !== kind || !Array.isArray(ev.tags) || typeof ev.content !== 'string') return null;
  if (ev.content.length > MAX_CONTENT_LENGTH || !HEX64.test(ev.pubkey)) return null;
  if (!Number.isInteger(ev.created_at) || ev.created_at > now + MAX_SKEW_S) return null;
  const exp = Number(tagValue(ev, 'expiration'));
  if (!Number.isInteger(exp) || exp <= now || exp > ev.created_at + ttl) return null;
  return exp;
}

// --- waiter presence ---------------------------------------------------------

export interface Waiter {
  pubkey: string;
  type: RandomType;
  /** false = left (cancelled or matched) */
  waiting: boolean;
  /** left into this random room (its tag): counts as taking a place there until the room's listing catches up */
  room?: string;
  createdAt: number;
  expiresAt: number;
  id: string;
}

export function waiterTemplate(type: RandomType, waiting: boolean, createdAt = nowSec(), room?: string): EventTemplate {
  return {
    kind: WAITER_KIND,
    created_at: createdAt,
    tags: [
      ['d', WAITER_D],
      ['expiration', String(createdAt + (waiting ? WAITER_TTL_S : GONE_TTL_S))],
      ['alt', 'GetupCha! random match waiting'],
    ],
    content: JSON.stringify(waiting ? { v: V, status: 'waiting', type } : { v: V, status: 'gone', ...(room ? { room } : {}) }),
  };
}

/** A checked presence, or null (bad signature, stale, expired, malformed). */
export function parseWaiter(ev: Event, now = nowSec(), verify: (ev: Event) => boolean = verifyEvent): Waiter | null {
  const exp = checkAddressable(ev, WAITER_KIND, WAITER_TTL_S, now);
  if (exp === null) return null;
  if (tagValue(ev, 'd') !== WAITER_D || ev.created_at < now - WAITER_WINDOW_S) return null;
  const c = parseJson(ev.content);
  if (!c || c.v !== V) return null;
  let type: RandomType = 'voice';
  if (c.status === 'waiting') {
    if (!isRandomType(c.type)) return null;
    type = c.type;
  } else if (c.status !== 'gone') return null;
  const room = c.status === 'gone' && typeof c.room === 'string' && /^[0-9a-f]{32}$/.test(c.room) ? c.room : undefined;
  if (!verify(ev)) return null;
  return { pubkey: ev.pubkey, type, waiting: c.status === 'waiting', createdAt: ev.created_at, expiresAt: exp, id: ev.id, ...(room ? { room } : {}) };
}

// --- peer room listing -------------------------------------------------------

export interface RandomRoomInfo {
  roomTag: string;
  type: RandomType;
  /** people in the room */
  count: number;
  /** the join URL with the secret fragment */
  url: string;
}

export interface RandomRoom {
  pubkey: string;
  roomTag: string;
  open: boolean;
  type: RandomType;
  count: number;
  cap: number;
  createdAt: number;
  expiresAt: number;
  id: string;
  /** `#<secret>.<fp>` (open rooms) */
  fragment: string;
  link: RoomLinkV2 | null;
}

export function randomRoomTemplate(info: RandomRoomInfo, open: boolean, createdAt = nowSec()): EventTemplate {
  return {
    kind: RANDOM_ROOM_KIND,
    created_at: createdAt,
    tags: [
      ['d', info.roomTag],
      ['expiration', String(createdAt + (open ? ROOM_TTL_S : GONE_TTL_S))],
      ['alt', 'GetupCha! random room'],
    ],
    content: JSON.stringify(open ? { v: V, status: 'open', type: info.type, n: info.count, cap: ROOM_CAP[info.type], url: info.url } : { v: V, status: 'ended' }),
  };
}

/**
 * A checked peer-room listing. Any member may list the room (the coordinator
 * changes as people come and go), so the signer is not tied to the link; the
 * caller checks that the d tag is the tag the link's secret derives
 * (`deriveRoomKeys`), i.e. the signer knows the room. 1on1 kinds are refused.
 */
export function parseRandomRoom(ev: Event, now = nowSec(), verify: (ev: Event) => boolean = verifyEvent): RandomRoom | null {
  const exp = checkAddressable(ev, RANDOM_ROOM_KIND, ROOM_TTL_S, now);
  if (exp === null) return null;
  const roomTag = tagValue(ev, 'd');
  if (!roomTag || !/^[0-9a-f]{32}$/.test(roomTag)) return null;
  const c = parseJson(ev.content);
  if (!c || c.v !== V) return null;
  const base = { pubkey: ev.pubkey, roomTag, createdAt: ev.created_at, expiresAt: exp, id: ev.id };
  if (c.status === 'ended') {
    if (!verify(ev)) return null;
    return { ...base, open: false, type: 'voice', count: 0, cap: 0, fragment: '', link: null };
  }
  const type: unknown = c.type;
  if (c.status !== 'open' || !isRandomType(type) || !isListedType(type)) return null;
  if (!Number.isInteger(c.n) || c.n < 0 || c.n > 1000 || typeof c.url !== 'string' || c.url.length > 300) return null;
  const fragment = roomFragmentFromText(c.url);
  const link = fragment ? parseRoomFragment(fragment) : null;
  if (!link || link.v !== 2) return null;
  if (!verify(ev)) return null;
  return { ...base, open: true, type, count: c.n, cap: ROOM_CAP[type], fragment: '#' + formatRoomFragment(link), link };
}

/** NIP-09 deletion of one of our addressable events (by address and by the id of its last version). */
export function deletionTemplate(kind: number, pubkey: string, d: string, lastId: string, ttl: number, createdAt = nowSec()): EventTemplate {
  return {
    kind: 5,
    created_at: createdAt,
    tags: [
      ['e', lastId],
      ['a', `${kind}:${pubkey}:${d}`],
      ['k', String(kind)],
      ['expiration', String(createdAt + ttl)],
    ],
    content: '',
  };
}

/** Recent waiter presences (the chooser counts them, the waiting room matches them). */
export function waiterFilter(now = nowSec()): Filter {
  return { kinds: [WAITER_KIND], '#d': [WAITER_D], since: now - WAITER_WINDOW_S, limit: WAITER_LIMIT };
}

/** The waiting room's one subscription: recent waiters, peer-room listings and handshake messages to us. */
export function matchFilters(me: string, now = nowSec()): Filter[] {
  return [waiterFilter(now), { kinds: [RANDOM_ROOM_KIND], since: now - ROOM_TTL_S, limit: ROOM_LIMIT }, { kinds: [MATCH_KIND], '#p': [me], since: now - 10 }];
}

/** Whether `next` replaces `cur` as the version of one address (newer created_at, then the lower id). */
export function isNewer(cur: { createdAt: number; id: string } | undefined, next: { createdAt: number; id: string }): boolean {
  return !cur || next.createdAt > cur.createdAt || (next.createdAt === cur.createdAt && next.id < cur.id);
}

/** How many wait for each kind now (latest presence per pubkey). */
export function waitingCounts(waiters: Iterable<Waiter>, now = nowSec()): Record<RandomType, number> {
  const out: Record<RandomType, number> = { voice: 0, text: 0, voice1: 0, text1: 0 };
  for (const w of waiters) if (w.waiting && w.expiresAt > now) out[w.type]++;
  return out;
}

/** The others waiting for `type` (never another kind), minus those we skip (`skip`: pubkey → the presence version they had when skipped). */
export function sameKindWaiters(me: string, type: RandomType, waiters: Iterable<Waiter>, now = nowSec(), skip: Map<string, number> = new Map()): string[] {
  const out: string[] = [];
  for (const w of waiters) {
    if (w.pubkey === me || !w.waiting || w.type !== type || w.expiresAt <= now) continue;
    const missedAt = skip.get(w.pubkey);
    if (missedAt !== undefined && w.createdAt <= missedAt) continue;
    out.push(w.pubkey);
  }
  return out;
}

/**
 * Peer rooms of `type` with space (never for 1on1). A room may have listings
 * from several coordinators (handover); the newest open one counts. Space =
 * cap − members − waiters who went into it after that listing.
 */
export function openRoomsFor(type: RandomType, listings: Iterable<RandomRoom>, waiters: Iterable<Waiter>, exclude: string | null, now = nowSec()): OpenRoom[] {
  if (!isListedType(type)) return [];
  const newest = new Map<string, RandomRoom>();
  for (const r of listings) {
    if (!r.open || r.type !== type || r.expiresAt <= now || r.roomTag === exclude) continue;
    if (isNewer(newest.get(r.roomTag), r)) newest.set(r.roomTag, r);
  }
  const gone = [...waiters].filter((w) => !w.waiting && w.room);
  const out: OpenRoom[] = [];
  for (const r of newest.values()) {
    const pending = gone.filter((w) => w.room === r.roomTag && w.createdAt > r.createdAt).length;
    const space = ROOM_CAP[type] - r.count - pending;
    if (space > 0) out.push({ roomTag: r.roomTag, fragment: r.fragment, space });
  }
  return out;
}

/** A peer room's hidden coordinator: the lowest call pubkey among the members (the same for everyone who sees the same members). */
export function peerCoordinator(members: Iterable<string>): string | null {
  let low: string | null = null;
  for (const m of members) if (low === null || m < low) low = m;
  return low;
}

// --- handshake messages --------------------------------------------------------

export type MatchMessage =
  | { type: 'invite'; nonce: string; kind: RandomType }
  | { type: 'accept'; nonce: string }
  | { type: 'go'; nonce: string; fragment: string }
  | { type: 'cancel'; nonce: string };

export function matchEvent(msg: MatchMessage, sk: Uint8Array, to: string, createdAt = nowSec()): Event {
  const key = nip44.getConversationKey(sk, to);
  return finalizeEvent({ kind: MATCH_KIND, created_at: createdAt, tags: [['p', to]], content: nip44.encrypt(JSON.stringify(msg), key) }, sk);
}

/** Opens a handshake message to us; null if it is not one (wrong recipient, old, bad signature, malformed). */
export function openMatchEvent(ev: Event, sk: Uint8Array, me: string, now = nowSec()): { from: string; msg: MatchMessage } | null {
  if (!ev || ev.kind !== MATCH_KIND || !Array.isArray(ev.tags) || typeof ev.content !== 'string' || ev.content.length > 4096) return null;
  if (ev.pubkey === me || !HEX64.test(ev.pubkey) || tagValue(ev, 'p') !== me) return null;
  if (!Number.isInteger(ev.created_at) || ev.created_at > now + MAX_SKEW_S || ev.created_at < now - MATCH_MAX_AGE_S) return null;
  if (!verifyEvent(ev)) return null;
  let m: any;
  try {
    m = JSON.parse(nip44.decrypt(ev.content, nip44.getConversationKey(sk, ev.pubkey)));
  } catch {
    return null;
  }
  if (!m || typeof m.nonce !== 'string' || !NONCE.test(m.nonce)) return null;
  if (m.type === 'invite' && isRandomType(m.kind)) return { from: ev.pubkey, msg: { type: 'invite', nonce: m.nonce, kind: m.kind } };
  if (m.type === 'accept' || m.type === 'cancel') return { from: ev.pubkey, msg: { type: m.type, nonce: m.nonce } };
  if (m.type === 'go' && typeof m.fragment === 'string') {
    const link = parseRoomFragment(m.fragment);
    if (link && link.v === 2 && link.hostFp === hostFingerprint(ev.pubkey)) return { from: ev.pubkey, msg: { type: 'go', nonce: m.nonce, fragment: '#' + formatRoomFragment(link) } };
  }
  return null;
}

// --- grouping (shared, deterministic) --------------------------------------------

export const bucketOf = (nowMs: number) => Math.floor(nowMs / 1000 / BUCKET_S);

/** Everyone's place in this bucket's order: random but the same for everyone. */
export function rankKey(pubkey: string, bucket: number): string {
  return bytesToHex(sha256(utf8ToBytes(`${pubkey}:${bucket}`)));
}

export function rankOrder(pubkeys: Iterable<string>, bucket: number): string[] {
  return [...new Set(pubkeys)].map((p) => [rankKey(p, bucket), p] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map((x) => x[1]);
}

/**
 * Splits waiters (in rank order) into ceil(n / cap) groups of near-equal size
 * (7 with cap 6 → 4 + 3, never 6 + 1). The first of each group hosts.
 */
export function groupWaiters(ordered: string[], cap: number): string[][] {
  const n = ordered.length;
  if (n === 0) return [];
  const groups = Math.ceil(n / cap);
  const out: string[][] = [];
  let i = 0;
  for (let g = 0; g < groups; g++) {
    const size = Math.floor(n / groups) + (g < n % groups ? 1 : 0);
    out.push(ordered.slice(i, i + size));
    i += size;
  }
  return out;
}

/** A peer room with space that a waiter may go to. */
export interface OpenRoom {
  roomTag: string;
  fragment: string;
  space: number;
}

/** `wait.host`: the host of our group (we expect its invite), if we are in a group. */
export type Plan = { kind: 'join'; fragment: string; roomTag: string } | { kind: 'host'; invite: string[] } | { kind: 'wait'; host?: string };

/**
 * What `me` does, from its view of the same-kind waiters and the rooms with
 * space. Rooms with space are filled first, in rank order (so 100 waiters do
 * not all pile into one room): a room's spaces go to the first waiters by
 * rank. Whoever is left is grouped; the first of a group of two or more opens
 * the room ("host" here means only that: the room itself has no host).
 */
export function planFor(me: string, waiters: string[], rooms: OpenRoom[], cap: number, bucket: number): Plan {
  const order = rankOrder([...waiters, me], bucket);
  const capped = rooms.filter((r) => r.space > 0).sort((a, b) => (a.roomTag < b.roomTag ? -1 : 1));
  let slot = 0;
  for (const r of capped) slot += r.space;
  const idx = order.indexOf(me);
  if (idx < slot) {
    let i = idx;
    for (const r of capped) {
      if (i < r.space) return { kind: 'join', fragment: r.fragment, roomTag: r.roomTag };
      i -= r.space;
    }
  }
  const rest = order.slice(slot);
  for (const g of groupWaiters(rest, cap)) {
    if (g.length < 2 || !g.includes(me)) continue;
    return g[0] === me ? { kind: 'host', invite: g.slice(1) } : { kind: 'wait', host: g[0] };
  }
  return { kind: 'wait' };
}

// --- the handshake state machine (pure; the page sends the messages) -------------

type Send = (to: string, msg: MatchMessage) => void;

/**
 * One waiter's handshake. Race-safe by construction:
 * - only a `waiting` waiter plans, accepts an invite or hosts;
 * - an invitee accepts one invite at a time (`locked`) and joins only on the
 *   `go` with that nonce, from that host;
 * - a host sends `go` only from `inviting`, and only to those who accepted
 *   its current nonce; anything late gets `cancel`.
 * So nobody hosts twice, and nobody joins two rooms.
 */
export class MatchCore {
  state: 'waiting' | 'inviting' | 'locked' | 'done' = 'waiting';
  private nonce = '';
  private invited = new Set<string>();
  private accepted = new Set<string>();
  private lockedTo = '';
  private since = 0;
  /** invitees of our last invite that did not accept (the page skips them until their presence is refreshed) */
  missed: string[] = [];

  constructor(
    readonly me: string,
    readonly type: RandomType,
    private send: Send,
    private newNonce: () => string = () => bytesToHex(crypto.getRandomValues(new Uint8Array(8))),
  ) {}

  /** Host: starts inviting (from `planFor`'s host plan). */
  invite(to: string[], now: number) {
    if (this.state !== 'waiting' || !to.length) return;
    this.state = 'inviting';
    this.nonce = this.newNonce();
    this.invited = new Set(to);
    this.accepted = new Set();
    this.since = now;
    for (const p of to) this.send(p, { type: 'invite', nonce: this.nonce, kind: this.type });
  }

  /**
   * A message from `from`. Returns 'go' with the room when we (invitee) may join,
   * or 'host' with the accepted when we (host) should open the room now.
   */
  receive(from: string, msg: MatchMessage, now: number): { go: string } | { host: string[] } | null {
    switch (msg.type) {
      case 'invite':
        // Two who both think they host (views or clocks differ): the lower pubkey hosts, the other gives up its invite and accepts.
        if (this.state === 'inviting' && msg.kind === this.type && from < this.me) this.reset();
        if (this.state === 'waiting' && msg.kind === this.type) {
          this.state = 'locked';
          this.lockedTo = from;
          this.nonce = msg.nonce;
          this.since = now;
          this.send(from, { type: 'accept', nonce: msg.nonce });
        }
        // Busy: say nothing; the host's timeout covers us.
        return null;
      case 'accept':
        if (this.state === 'inviting' && msg.nonce === this.nonce && this.invited.has(from)) {
          this.accepted.add(from);
          if (this.accepted.size === this.invited.size) return this.openRoom();
          return null;
        }
        // A repeat of an accept we took: nothing to do.
        if (msg.nonce === this.nonce && this.accepted.has(from)) return null;
        // An accept we no longer want (timed out, already hosting): free that waiter.
        this.send(from, { type: 'cancel', nonce: msg.nonce });
        return null;
      case 'go':
        if (this.state === 'locked' && from === this.lockedTo && msg.nonce === this.nonce) {
          this.state = 'done';
          return { go: msg.fragment };
        }
        return null;
      case 'cancel':
        if (this.state === 'locked' && from === this.lockedTo && msg.nonce === this.nonce) this.release();
        return null;
    }
  }

  /** Timeouts; returns the accepted list when the host should open the room. */
  tick(now: number): { host: string[] } | null {
    if (this.state === 'inviting') {
      if (this.accepted.size && now - this.since >= ACCEPT_WINDOW_MS) return this.openRoom();
      if (now - this.since >= INVITE_TIMEOUT_MS) {
        this.missed = [...this.invited];
        this.release();
      }
    } else if (this.state === 'locked' && now - this.since >= LOCK_TIMEOUT_MS) this.release();
    return null;
  }

  /** Host: sends `go` (the caller does, with the room fragment) to these and is done. */
  private openRoom(): { host: string[] } {
    this.state = 'done';
    this.missed = [...this.invited].filter((p) => !this.accepted.has(p));
    return { host: [...this.accepted] };
  }

  /** We go into a room on our own (a room with space): no more invites taken. */
  finish() {
    if (this.state === 'inviting') this.reset();
    this.state = 'done';
  }

  /** The nonce of the current invite (the host's `go` carries it). */
  get currentNonce(): string {
    return this.nonce;
  }

  /** Leaves the handshake (cancel): an inviting opener tells its invitees. */
  reset() {
    if (this.state === 'inviting') for (const p of this.invited) this.send(p, { type: 'cancel', nonce: this.nonce });
    this.release();
  }

  private release() {
    this.state = 'waiting';
    this.nonce = '';
    this.lockedTo = '';
    this.invited.clear();
    this.accepted.clear();
  }
}

// --- the coordinator's peer-room listing ------------------------------------------------

/**
 * Publishes a peer room's listing while we coordinate it: at start, every
 * ROOM_REFRESH_MS, and when the count changes (at most every ROOM_MIN_GAP_MS);
 * on end (we left, or someone else coordinates now) an "ended" replacement of
 * our address and a NIP-09 deletion.
 */
export class RandomRoomAnnouncer {
  private timer: ReturnType<typeof setInterval> | null = null;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private current: Event | null = null;
  private lastCreatedAt = 0;
  private lastSentMs = 0;
  private ended = false;

  constructor(
    private info: RandomRoomInfo,
    private sk: Uint8Array,
    private publish: (ev: Event) => void,
  ) {}

  private stamp(): number {
    this.lastCreatedAt = Math.max(nowSec(), this.lastCreatedAt + 1);
    return this.lastCreatedAt;
  }

  get started(): boolean {
    return this.timer !== null;
  }

  start() {
    if (this.timer || this.ended) return;
    this.announce();
    this.timer = setInterval(() => this.announce(), ROOM_REFRESH_MS);
  }

  resend() {
    if (this.current && !this.ended) this.publish(this.current);
  }

  setCount(n: number) {
    if (n === this.info.count || this.ended) return;
    this.info = { ...this.info, count: n };
    if (!this.timer || this.pending) return;
    const wait = Math.max(0, this.lastSentMs + ROOM_MIN_GAP_MS - Date.now());
    this.pending = setTimeout(() => {
      this.pending = null;
      if (!this.ended) this.announce();
    }, wait);
  }

  private announce() {
    this.lastSentMs = Date.now();
    this.current = finalizeEvent(randomRoomTemplate(this.info, true, this.stamp()), this.sk);
    this.publish(this.current);
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    if (this.timer) clearInterval(this.timer);
    if (this.pending) clearTimeout(this.pending);
    this.timer = this.pending = null;
    if (!this.current) return;
    const ended = finalizeEvent(randomRoomTemplate(this.info, false, this.stamp()), this.sk);
    this.publish(ended);
    this.publish(finalizeEvent(deletionTemplate(RANDOM_ROOM_KIND, ended.pubkey, this.info.roomTag, this.current.id, ROOM_TTL_S, this.lastCreatedAt), this.sk));
    this.current = null;
  }
}

/** The waiter's presence while in the waiting room: published, refreshed, and gone + deleted on leave. */
export class WaiterPresence {
  private timer: ReturnType<typeof setInterval> | null = null;
  private current: Event | null = null;
  private lastCreatedAt = 0;
  private ended = false;

  constructor(
    private type: RandomType,
    private sk: Uint8Array,
    private publish: (ev: Event) => void,
  ) {}

  private stamp(): number {
    this.lastCreatedAt = Math.max(nowSec(), this.lastCreatedAt + 1);
    return this.lastCreatedAt;
  }

  get started(): boolean {
    return this.timer !== null;
  }

  start() {
    if (this.timer || this.ended) return;
    this.announce();
    this.timer = setInterval(() => this.announce(), WAITER_REFRESH_MS);
  }

  resend() {
    if (this.current && !this.ended) this.publish(this.current);
  }

  private announce() {
    this.current = finalizeEvent(waiterTemplate(this.type, true, this.stamp()), this.sk);
    this.publish(this.current);
  }

  /** Leaves: `room` = the peer room we went to (others count our place there). */
  end(room?: string) {
    if (this.ended) return;
    this.ended = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (!this.current) return;
    const gone = finalizeEvent(waiterTemplate(this.type, false, this.stamp(), room), this.sk);
    this.publish(gone);
    this.publish(finalizeEvent(deletionTemplate(WAITER_KIND, gone.pubkey, WAITER_D, this.current.id, WAITER_TTL_S, this.lastCreatedAt), this.sk));
    this.current = null;
  }
}
