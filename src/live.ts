// Public rooms: the host's opt-in listing on the room relays and the 配信を見る list that reads it.
import { finalizeEvent, verifyEvent } from 'nostr-tools/pure';
import type { Event, EventTemplate } from 'nostr-tools/core';
import type { Filter } from 'nostr-tools/filter';
import { cleanRoomName, deriveRoomKeys, formatRoomFragment, hostFingerprint, isRoomMode, parseRoomFragment, roomFragmentFromText, type RoomLinkV2, type RoomMode } from './room';

/**
 * A getupcha-only parameterized replaceable kind (not NIP-53's 30311, so other
 * apps never show our rooms as broken broadcasts). Not in the registry of kinds.
 */
export const LIVE_KIND = 31333;
/** NIP-40 expiration of a live listing: now + 15 min. */
export const LISTING_TTL_S = 15 * 60;
/** The host refreshes the listing (a new replaceable version) at most this often while live. */
export const LISTING_REFRESH_MS = 10 * 60 * 1000;
/** The "ended" replacement and the NIP-09 deletion expire after this. */
export const ENDED_TTL_S = 2 * 60;
/** The list asks for at most this many listings. */
export const LIVE_LIST_LIMIT = 50;
/** Content larger than this is not a listing of ours. */
const MAX_CONTENT_LENGTH = 1024;
/** Accepted clock skew for created_at / started_at in the future. */
const MAX_SKEW_S = 120;
const ALT = 'GetupCha! public live room listing';

export type ListingStatus = 'live' | 'ended';

/** What the host publishes (content of the listing event, JSON). */
export interface ListingInfo {
  roomTag: string;
  /** '' = no name */
  roomName: string;
  mode: RoomMode;
  /** unix seconds */
  startedAt: number;
  /** the join URL with the secret fragment (public rooms only) */
  url: string;
}

/** Fields every checked listing has: its address (pubkey + d) and version. */
interface ListingBase {
  id: string;
  pubkey: string;
  roomTag: string;
  createdAt: number;
  expiresAt: number;
}

/** An "ended" listing: carries nothing about the room (it may go on as a private room). */
export interface EndedListing extends ListingBase {
  status: 'ended';
}

/** A live listing as the list shows it, after every check. */
export interface LiveRoom extends ListingBase {
  status: 'live';
  roomName: string;
  mode: RoomMode;
  startedAt: number;
  /** `#<secret>.<fp>`: only the fragment of the published URL is ever used */
  fragment: string;
  link: RoomLinkV2;
}

const nowSec = () => Math.floor(Date.now() / 1000);

/** The listing event (unsigned): d = room tag, NIP-40 expiration, content = JSON. */
export function listingTemplate(info: ListingInfo, status: ListingStatus, createdAt = nowSec()): EventTemplate {
  return {
    kind: LIVE_KIND,
    created_at: createdAt,
    tags: [
      ['d', info.roomTag],
      ['expiration', String(createdAt + (status === 'live' ? LISTING_TTL_S : ENDED_TTL_S))],
      ['alt', ALT],
    ],
    // The ended marker carries no room data: a room switched to private goes on without its link in the new version.
    content: JSON.stringify(status === 'live' ? { v: 1, status, name: info.roomName, mode: info.mode, started_at: info.startedAt, url: info.url } : { v: 1, status }),
  };
}

/**
 * NIP-09 deletion of our listing: by address (every version up to now) and by
 * the id of the last live version. It expires once that version would have.
 */
export function deletionTemplate(pubkey: string, roomTag: string, lastLiveId: string, createdAt = nowSec()): EventTemplate {
  return {
    kind: 5,
    created_at: createdAt,
    tags: [
      ['e', lastLiveId],
      ['a', `${LIVE_KIND}:${pubkey}:${roomTag}`],
      ['k', String(LIVE_KIND)],
      ['expiration', String(createdAt + LISTING_TTL_S)],
    ],
    content: '',
  };
}

/** The list's one subscription: listings that could still be unexpired, newest first, capped. */
export function liveFilter(now = nowSec()): Filter {
  return { kinds: [LIVE_KIND], since: now - LISTING_TTL_S, limit: LIVE_LIST_LIMIT };
}

function tagValue(ev: Event, name: string): string | undefined {
  return ev.tags.find((t) => t[0] === name)?.[1];
}

/**
 * Checks a listing event and returns it as a LiveRoom, or null if anything is
 * off: wrong kind, bad signature, no/odd d tag, missing or past expiration,
 * created in the future, malformed content, a link that is not a v2 room link
 * or whose fingerprint does not name the signer (only the host can list its
 * room). Ended listings are returned (status 'ended') so they replace a live one.
 */
export function parseListing(ev: Event, now = nowSec(), verify: (ev: Event) => boolean = verifyEvent): LiveRoom | EndedListing | null {
  if (!ev || ev.kind !== LIVE_KIND || !Array.isArray(ev.tags) || typeof ev.content !== 'string') return null;
  if (ev.content.length > MAX_CONTENT_LENGTH) return null;
  if (!Number.isInteger(ev.created_at) || ev.created_at > now + MAX_SKEW_S) return null;
  const roomTag = tagValue(ev, 'd');
  if (!roomTag || !/^[0-9a-f]{32}$/.test(roomTag)) return null;
  const exp = Number(tagValue(ev, 'expiration'));
  if (!Number.isInteger(exp) || exp <= now || exp > ev.created_at + LISTING_TTL_S) return null;
  let c: any;
  try {
    c = JSON.parse(ev.content);
  } catch {
    return null;
  }
  if (!c || typeof c !== 'object' || c.v !== 1) return null;
  if (c.status === 'ended') {
    if (!verify(ev)) return null;
    return { id: ev.id, pubkey: ev.pubkey, roomTag, createdAt: ev.created_at, expiresAt: exp, status: 'ended' };
  }
  if (c.status !== 'live') return null;
  const roomName = cleanRoomName(c.name);
  if (roomName === null || !isRoomMode(c.mode)) return null;
  const startedAt = c.started_at;
  if (!Number.isInteger(startedAt) || startedAt > ev.created_at + MAX_SKEW_S || startedAt < ev.created_at - 7 * 24 * 3600) return null;
  if (typeof c.url !== 'string' || c.url.length > 300) return null;
  const fragment = roomFragmentFromText(c.url);
  const link = fragment ? parseRoomFragment(fragment) : null;
  if (!link || link.v !== 2) return null;
  if (!verify(ev) || link.hostFp !== hostFingerprint(ev.pubkey)) return null;
  return {
    id: ev.id,
    pubkey: ev.pubkey,
    roomTag,
    createdAt: ev.created_at,
    expiresAt: exp,
    status: 'live',
    roomName,
    mode: c.mode,
    startedAt,
    fragment: '#' + formatRoomFragment(link),
    link,
  };
}

/** The d tag must be the tag the link's secret derives (a listing cannot point at another room). */
export async function listingMatchesRoom(room: LiveRoom): Promise<boolean> {
  return (await deriveRoomKeys(room.link.secret)).tag === room.roomTag;
}

/** The latest listing per address (pubkey + room tag); `rooms` = live and unexpired, newest first. */
export class LiveList {
  private latest = new Map<string, LiveRoom | EndedListing>();

  /** Keeps `room` if it is newer than what we have for its address; true if it changed. */
  apply(room: LiveRoom | EndedListing): boolean {
    const key = `${room.pubkey}:${room.roomTag}`;
    const cur = this.latest.get(key);
    if (cur && (cur.createdAt > room.createdAt || (cur.createdAt === room.createdAt && cur.id <= room.id))) return false;
    this.latest.set(key, room);
    return true;
  }

  rooms(now = nowSec()): LiveRoom[] {
    return [...this.latest.values()].filter((r): r is LiveRoom => r.status === 'live' && r.expiresAt > now).sort((a, b) => b.startedAt - a.startedAt || b.createdAt - a.createdAt);
  }
}

/**
 * The host's listing while a public room is live: publishes at start, then a
 * fresh version every LISTING_REFRESH_MS (each lives LISTING_TTL_S), and on
 * end an "ended" replacement plus a NIP-09 deletion. A tab closed without
 * ending stops refreshing, so the listing simply expires.
 */
export class LiveAnnouncer {
  private timer: ReturnType<typeof setInterval> | null = null;
  private current: Event | null = null;
  private lastCreatedAt = 0;
  private ended = false;

  constructor(
    private info: ListingInfo,
    private sk: Uint8Array,
    private publish: (ev: Event) => void,
  ) {}

  private sign(t: EventTemplate): Event {
    return finalizeEvent(t, this.sk);
  }

  /** created_at strictly increasing, so every version replaces the last. */
  private stamp(): number {
    this.lastCreatedAt = Math.max(nowSec(), this.lastCreatedAt + 1);
    return this.lastCreatedAt;
  }

  start() {
    if (this.timer || this.ended) return;
    this.announce();
    this.timer = setInterval(() => this.announce(), LISTING_REFRESH_MS);
  }

  private announce() {
    this.current = this.sign(listingTemplate(this.info, 'live', this.stamp()));
    this.publish(this.current);
  }

  /** Sends the same signed listing again (a relay just opened); relays dedupe it by id. */
  resend() {
    if (this.current && !this.ended) this.publish(this.current);
  }

  get live(): boolean {
    return this.timer !== null && !this.ended;
  }

  /** Ends the listing: the ended replacement, then the deletion. */
  end() {
    if (this.ended) return;
    this.ended = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (!this.current) return;
    const ended = this.sign(listingTemplate(this.info, 'ended', this.stamp()));
    this.publish(ended);
    this.publish(this.sign(deletionTemplate(ended.pubkey, this.info.roomTag, this.current.id, this.lastCreatedAt)));
    this.current = null;
  }
}
