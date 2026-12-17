// Signalling message format and the rules that do not depend on WebRTC.
import { parseBgAnnounce, type BgAnnounce } from './background';
import { parseIdentityProof, type IdentityProof } from './identity';
import { cleanRoomName, isRoomMode, type RoomMode } from './room';
import { parseTipClaim, parseTipTarget, type TipClaim, type TipTarget } from './tips';
import { isHostVideo, type HostVideo } from './video';

/**
 * How a participant presents itself; travels inside the encrypted message.
 * Senders only fill `name` (typed in). `iconUrl`, `source`, `verified` and
 * `handle` are set by the receiver after it has checked an identity proof
 * itself (see `identity.ts`) — a sender's claim is never trusted.
 */
export interface Profile {
  name: string;
  iconUrl?: string;
  /** where the name/icon came from, e.g. "nostr", "bluesky"; absent = typed in */
  source?: string;
  verified?: boolean;
  /** verified account (npub or Bluesky handle), shown in the name's tooltip */
  handle?: string;
}

export const MAX_NAME_LENGTH = 40;

/** Cleans a received profile; returns null if it has no usable name. */
export function sanitizeProfile(p: unknown): Profile | null {
  if (!p || typeof p !== 'object') return null;
  const { name, iconUrl, source } = p as Record<string, unknown>;
  if (typeof name !== 'string' || !name.trim()) return null;
  const out: Profile = { name: Array.from(name.trim()).slice(0, MAX_NAME_LENGTH).join('') };
  if (typeof iconUrl === 'string' && /^https:\/\/[^\s]{1,500}$/.test(iconUrl)) out.iconUrl = iconUrl;
  if (typeof source === 'string' && /^[a-z0-9-]{1,20}$/.test(source)) out.source = source;
  // `verified` and `handle` are deliberately dropped: only the receiver's own proof check sets them.
  return out;
}

export type SignalType =
  | 'hello'
  | 'offer'
  | 'answer'
  | 'ice'
  | 'bye'
  | 'chat'
  | 'raise'
  | 'lower'
  | 'approve'
  | 'revoke'
  | 'tip';

/**
 * Which WebRTC link a pair uses:
 * - `mesh`: two-way voice (+ optional camera) between host and speakers;
 * - `feed`: host → listener, one send-only mixed audio track (+ a data channel
 *   that tells the listener who is speaking).
 */
export type LinkKind = 'mesh' | 'feed';

export interface SignalMessage {
  v: 1;
  type: SignalType;
  /** sender pubkey (hex); must equal the event pubkey */
  from: string;
  /**
   * recipient pubkey for directed messages; absent for broadcasts (hello, bye,
   * chat). For approve/revoke it names the subject and the message is a
   * broadcast that everyone applies.
   */
  to?: string;
  /**
   * The sender's profile in the room layer (readable by everyone with the
   * link). Absent when the room mode keeps the name from the room: listeners
   * then put it in `sealed` for the host, or (anonymous) send none at all.
   * See `profilePlacement`. Chat always carries it.
   */
  profile?: Profile;
  /**
   * A proof binding our call key to an account for this room. Goes exactly
   * where `profile` goes (clear or sealed) and is only read together with it.
   */
  identity?: IdentityProof;
  /** claimed role; only meaningful on hello */
  role?: Role;
  sdp?: string;
  /** trickle ICE, batched to keep the relay event rate low */
  candidates?: RTCIceCandidateInit[];
  /**
   * offer/answer/ice: `{sdp?, candidates?}` NIP-44-encrypted with the pairwise
   * key of sender and recipient (see room.ts `pairKey`), so only `to` can read
   * the IP addresses inside. Unsealed by the receiver before use. Listener
   * hello/raise/lower (and possibly offer/answer/ice) may carry `{profile}`
   * sealed the same way, so only the host learns the name.
   */
  sealed?: string;
  /** offer/answer/ice: which link it belongs to; absent = mesh (v1) */
  link?: LinkKind;
  /** chat text */
  text?: string;
  /** host hello: the approved speakers (the roster); ignored from anyone else */
  speakers?: string[];
  /** host hello: how many listeners the host currently feeds */
  listeners?: number;
  /** listener hello: whether the hand is raised (repairs a lost raise/lower) */
  hand?: boolean;
  /** peer-room hello: the sender's mic is off */
  muted?: boolean;
  /** hello: please (re)build our link — we pressed Retry or no offer came */
  retry?: boolean;
  /** host hello: the room mode (v1 link: re-asserts the one in the link, the stricter wins; v2 link: authoritative) */
  mode?: RoomMode;
  /** host hello, `named-everyone` only: named listeners as `[id, name]`, id = first 16 hex of the pubkey */
  people?: [string, string][];
  /** host hello: speakers whose mesh link with the host is connected (for everyone's "Connecting…") */
  live?: string[];
  /** host hello: the room name ('' = none); wins over the one in a v1 link, the only source for a v2 link */
  roomName?: string;
  /**
   * host hello: the room background (hash, size, type, dimensions), null =
   * none. Only the pinned host's hello counts (`hostBgAnnounce`); the bytes
   * come over a data channel and must match `hash`.
   */
  bg?: BgAnnounce | null;
  /** host hello: its camera and layout (`off`, a stage `tiles`, or `full` screen); absent = off */
  video?: HostVideo;
  /**
   * host hello: where tips go (a Lightning address, the zap recipient and the
   * LNURL server's zap key), null = the host does not accept tips. Only the
   * pinned host's hello counts.
   */
  tipTo?: TipTarget | null;
  /** tip: what the sender says it paid (a zap names its zap request; the receipt confirms it) */
  tip?: TipClaim;
  /** sender clock, ms */
  ts: number;
}

/** Events older (or further in the future) than this are dropped. */
export const REPLAY_WINDOW_SEC = 120;

/** The peer with the lexicographically smaller pubkey makes the first offer. */
export function isOfferer(myPubkey: string, peerPubkey: string): boolean {
  return myPubkey < peerPubkey;
}

/** In Perfect Negotiation the larger pubkey yields on glare. */
export function isPolite(myPubkey: string, peerPubkey: string): boolean {
  return myPubkey > peerPubkey;
}

export function withinReplayWindow(createdAtSec: number, nowMs: number = Date.now()): boolean {
  return Math.abs(nowMs / 1000 - createdAtSec) <= REPLAY_WINDOW_SEC;
}

/** Remembers event ids for the replay window; `seen()` returns true for repeats. */
export class EventDeduper {
  private ids = new Map<string, number>();
  constructor(private ttlMs: number = REPLAY_WINDOW_SEC * 2 * 1000) {}

  seen(id: string, nowMs: number = Date.now()): boolean {
    if (this.ids.has(id)) return true;
    this.ids.set(id, nowMs);
    if (this.ids.size > 512) this.prune(nowMs);
    return false;
  }

  prune(nowMs: number = Date.now()): void {
    for (const [id, t] of this.ids) {
      if (nowMs - t > this.ttlMs) this.ids.delete(id);
    }
  }

  get size(): number {
    return this.ids.size;
  }
}

const TYPES: ReadonlySet<string> = new Set([
  'hello',
  'offer',
  'answer',
  'ice',
  'bye',
  'chat',
  'raise',
  'lower',
  'approve',
  'revoke',
  'tip',
]);
const HEX64 = /^[0-9a-f]{64}$/;
export const MAX_SPEAKERS = 50;
/** At most this many names in the host's `people` list. */
export const MAX_PEOPLE = 100;
const PERSON_ID = /^[0-9a-f]{16}$/;

/** The id of a participant in the host's `people` list. */
export function personId(pubkey: string): string {
  return pubkey.slice(0, 16);
}

/** Local-only label part for a listener whose name we have not been sent, e.g. "a1b2". */
export function anonymousTag(pubkey: string): string {
  return pubkey.slice(0, 4);
}

/** Parses and validates decrypted content; returns null for anything malformed. */
export function parseSignal(json: string, eventPubkey: string): SignalMessage | null {
  let m: any;
  try {
    m = JSON.parse(json);
  } catch {
    return null;
  }
  if (!m || m.v !== 1 || !TYPES.has(m.type)) return null;
  if (m.from !== eventPubkey) return null;
  if (typeof m.ts !== 'number') return null;
  if (m.profile !== undefined) {
    const profile = sanitizeProfile(m.profile);
    if (!profile) return null;
    m.profile = profile;
  } else if (m.type === 'chat' || m.type === 'tip') {
    return null; // chat and tips always say who sent them
  }
  if (m.identity !== undefined) {
    // A malformed or profile-less proof is dropped, not the whole message.
    const id = m.profile ? parseIdentityProof(m.identity) : null;
    if (id) m.identity = id;
    else delete m.identity;
  }
  if (m.to !== undefined && typeof m.to !== 'string') return null;
  if (m.role !== undefined && !isRole(m.role)) return null;
  if (m.sealed !== undefined && typeof m.sealed !== 'string') return null;
  if (m.type === 'ice' && m.sealed === undefined && !validCandidates(m.candidates)) return null;
  if ((m.type === 'offer' || m.type === 'answer') && m.sealed === undefined && typeof m.sdp !== 'string') return null;
  if (m.link !== undefined && m.link !== 'mesh' && m.link !== 'feed') return null;
  if ((m.type === 'approve' || m.type === 'revoke') && !(typeof m.to === 'string' && HEX64.test(m.to))) return null;
  if (m.type === 'chat') {
    const text = cleanChatText(m.text);
    if (text === null) return null;
    m.text = text;
  }
  if (m.speakers !== undefined) {
    if (!Array.isArray(m.speakers) || m.speakers.length > MAX_SPEAKERS) return null;
    if (!m.speakers.every((x: unknown) => typeof x === 'string' && HEX64.test(x))) return null;
  }
  if (m.listeners !== undefined && !(Number.isInteger(m.listeners) && m.listeners >= 0)) return null;
  if (m.hand !== undefined && typeof m.hand !== 'boolean') return null;
  if (m.retry !== undefined && typeof m.retry !== 'boolean') return null;
  if (m.muted !== undefined && typeof m.muted !== 'boolean') return null;
  // An unknown mode (a newer client?) is read as the strictest one.
  if (m.mode !== undefined && !isRoomMode(m.mode)) m.mode = 'anonymous';
  if (m.people !== undefined) {
    if (!Array.isArray(m.people) || m.people.length > MAX_PEOPLE) return null;
    const people: [string, string][] = [];
    for (const x of m.people) {
      if (!Array.isArray(x) || typeof x[0] !== 'string' || !PERSON_ID.test(x[0])) return null;
      const p = sanitizeProfile({ name: x[1] });
      if (!p) return null;
      people.push([x[0], p.name]);
    }
    m.people = people;
  }
  if (m.roomName !== undefined) {
    const name = cleanRoomName(m.roomName);
    if (name === null) return null;
    m.roomName = name;
  }
  if (m.live !== undefined) {
    if (!Array.isArray(m.live) || m.live.length > MAX_SPEAKERS) return null;
    if (!m.live.every((x: unknown) => typeof x === 'string' && HEX64.test(x))) return null;
  }
  if (m.bg !== undefined) {
    // A malformed announce is dropped, not the whole hello.
    const bg = m.type === 'hello' ? parseBgAnnounce(m.bg) : undefined;
    if (bg === undefined) delete m.bg;
    else m.bg = bg;
  }
  if (m.type === 'tip') {
    const tip = parseTipClaim(m.tip);
    if (!tip) return null;
    m.tip = tip;
  } else delete m.tip;
  if (m.tipTo !== undefined) {
    // A malformed target is dropped, not the whole hello.
    const tipTo = m.type === 'hello' ? (m.tipTo === null ? null : parseTipTarget(m.tipTo)) : null;
    if (m.type !== 'hello' || (m.tipTo !== null && !tipTo)) delete m.tipTo;
    else m.tipTo = tipTo;
  }
  // An unknown video layout (a newer client?) is dropped, not the whole hello.
  if (m.video !== undefined && !(m.type === 'hello' && isHostVideo(m.video))) delete m.video;
  return m as SignalMessage;
}

function validCandidates(c: unknown): c is RTCIceCandidateInit[] {
  return Array.isArray(c) && c.length <= 50;
}

export interface SealedContent {
  sdp?: string;
  candidates?: RTCIceCandidateInit[];
  profile?: Profile;
  identity?: IdentityProof;
}

/** Validates the content of a `sealed` payload; null if malformed for the message type. */
export function parseSealed(json: string, type: SignalType): SealedContent | null {
  let x: any;
  try {
    x = JSON.parse(json);
  } catch {
    return null;
  }
  if (!x || typeof x !== 'object') return null;
  const out: SealedContent = {};
  if (x.profile !== undefined) {
    const p = sanitizeProfile(x.profile);
    if (!p) return null;
    out.profile = p;
    if (x.identity !== undefined) {
      const id = parseIdentityProof(x.identity);
      if (id) out.identity = id;
    }
  }
  if (type === 'ice') return validCandidates(x.candidates) ? { ...out, candidates: x.candidates } : null;
  if (type === 'offer' || type === 'answer') return typeof x.sdp === 'string' ? { ...out, sdp: x.sdp } : null;
  if (type === 'hello' || type === 'raise' || type === 'lower') return out.profile ? out : null;
  return null;
}

/**
 * Where our profile goes in a message we send:
 * - `clear`: in the room layer, readable by everyone with the link;
 * - `sealed`: inside `sealed`, readable by the recipient (the host) only;
 * - `none`: not sent.
 * Chat and tips always name their author. The host and speakers are on stage, so their
 * names are public. A listener's hello/lower go to the host sealed, except in
 * an anonymous room before the listener has chatted or raised a hand
 * (`revealed`); a raised hand always tells the host who it is. Listener
 * offer/answer/ice and bye carry no name (the host has it from the hello).
 */
export type ProfilePlacement = 'clear' | 'sealed' | 'none';

export function profilePlacement(mode: RoomMode, role: Role, type: SignalType, revealed: boolean): ProfilePlacement {
  if (type === 'chat' || type === 'tip') return 'clear';
  if (role !== 'listener') return 'clear';
  if (type === 'raise') return 'sealed';
  if (type === 'hello' || type === 'lower') return mode === 'anonymous' && !revealed ? 'none' : 'sealed';
  return 'none';
}

/**
 * What a listener who pressed "Start speaking" sees:
 * `idle` (not speaking), `connecting` (mic on, mesh link to the host not up
 * yet), `live` (the host link is connected: our audio reaches the host and
 * its mix), `trouble` (still not connected after STAGE_TROUBLE_MS).
 */
export type StageState = 'idle' | 'connecting' | 'live' | 'trouble';
export const STAGE_TROUBLE_MS = 20_000;

export function stageState(speaking: boolean, hostConnected: boolean, connectingSince: number, now: number): StageState {
  if (!speaking) return 'idle';
  if (hostConnected) return 'live';
  return now - connectingSince >= STAGE_TROUBLE_MS ? 'trouble' : 'connecting';
}

/**
 * Where someone the host approved is, as everyone else sees it:
 * `invited` (in the roster, not claiming speaker yet: they have not tapped
 * Start speaking), `connecting` (claims speaker, audio not through yet),
 * `live` (connected). null = not on stage (not approved).
 * `connected` is our own mesh link state, or the host's `live` list when we
 * have no link to them (listeners).
 */
export type StageMemberState = 'invited' | 'connecting' | 'live';

export function stageMemberState(approved: boolean, claimsSpeaker: boolean, connected: boolean): StageMemberState | null {
  if (!approved) return null;
  if (!claimsSpeaker) return 'invited';
  return connected ? 'live' : 'connecting';
}

/** The host's tile for an invited person says "Not started yet" after this long. Nothing automatic happens. */
export const INVITE_STALE_MS = 60_000;

export function inviteStale(invitedAt: number, now: number): boolean {
  return now - invitedAt >= INVITE_STALE_MS;
}

export type Role = 'host' | 'speaker' | 'listener';
const ROLES: ReadonlySet<string> = new Set(['host', 'speaker', 'listener']);

/**
 * The role we accept for a peer. "host" is only believed from the pinned host
 * pubkey (in a v1 link, or matched to a v2 link's fingerprint; see `HostPin`). "speaker" needs both the peer's own claim (it has turned
 * its mic on) and the host's signed approval (it is in the roster). Everyone
 * else is a listener.
 */
export function effectiveRole(claimed: unknown, pubkey: string, hostPubkey: string | null, roster: Roster | null): Role {
  if (pubkey === hostPubkey) return 'host';
  if (claimed === 'speaker' && roster?.has(pubkey)) return 'speaker';
  return 'listener';
}

export function isRole(x: unknown): x is Role {
  return typeof x === 'string' && ROLES.has(x);
}

/** Whether two participants share a direct two-way voice connection (the speakers' mesh). */
export function joinsVoiceMesh(a: Role, b: Role): boolean {
  return a !== 'listener' && b !== 'listener';
}

/** The link a pair uses, or null when they are not connected at all (listener↔listener, listener↔speaker). */
export function linkKind(a: Role, b: Role): LinkKind | null {
  if (joinsVoiceMesh(a, b)) return 'mesh';
  if ((a === 'host' && b === 'listener') || (a === 'listener' && b === 'host')) return 'feed';
  return null;
}

/** Who sends the first offer: mesh → the smaller pubkey; feed → always the host. */
export function offersFirst(link: LinkKind, myRole: Role, myPubkey: string, peerPubkey: string): boolean {
  return link === 'feed' ? myRole === 'host' : isOfferer(myPubkey, peerPubkey);
}

/**
 * The approved speakers, as decided by the host. Only messages signed by the
 * pinned host key change it (the caller has already checked that the event
 * signature matches `m.from`). Newer host messages win, so a delayed hello
 * cannot undo a later approve.
 */
export class Roster {
  private speakers = new Set<string>();
  private version = 0;

  /** null until a v2 link's host is pinned (see `HostPin`); then nothing applies before that. */
  constructor(public hostPubkey: string | null) {}

  has(pubkey: string): boolean {
    return this.speakers.has(pubkey);
  }

  list(): string[] {
    return [...this.speakers];
  }

  /** Returns true if the roster changed. Messages from anyone but the host are ignored. */
  apply(m: SignalMessage): boolean {
    if (m.from !== this.hostPubkey) return false;
    if (m.type !== 'approve' && m.type !== 'revoke' && !(m.type === 'hello' && m.speakers)) return false;
    if (m.ts < this.version) return false;
    this.version = m.ts;
    const before = this.key();
    if (m.type === 'approve') this.speakers.add(m.to!);
    else if (m.type === 'revoke') this.speakers.delete(m.to!);
    else this.speakers = new Set(m.speakers!.filter((p) => p !== this.hostPubkey));
    return this.key() !== before;
  }

  /** The host's own edits (it is the authority, no message needed). */
  set(pubkey: string, approved: boolean): boolean {
    const had = this.speakers.has(pubkey);
    if (approved) this.speakers.add(pubkey);
    else this.speakers.delete(pubkey);
    this.version = Date.now();
    return had !== approved;
  }

  private key(): string {
    return [...this.speakers].sort().join(',');
  }
}

export const MAX_CHAT_LENGTH = 500;

/**
 * Trims chat text and drops control characters (newlines and tabs are kept);
 * null if empty or longer than MAX_CHAT_LENGTH code points. The UI renders it
 * with textContent only, never as HTML.
 */
export function cleanChatText(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const cleaned = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  if (!cleaned) return null;
  if (Array.from(cleaned).length > MAX_CHAT_LENGTH) return null;
  return cleaned;
}

/** Token bucket: `burst` messages at once, then one every `intervalMs`. */
export class RateLimiter {
  private tokens: number;
  private last: number;

  constructor(private burst = 3, private intervalMs = 1000, now: number = Date.now()) {
    this.tokens = burst;
    this.last = now;
  }

  take(now: number = Date.now()): boolean {
    this.tokens = Math.min(this.burst, this.tokens + (now - this.last) / this.intervalMs);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
