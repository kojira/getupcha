// Signalling message format and the rules that do not depend on WebRTC.

/**
 * How a participant presents itself; travels inside the encrypted message.
 * v1 only fills `name`. `iconUrl`/`source` are for linked identities later
 * (Nostr, Bluesky, GitHub, …). `verified` is set by the receiver after it has
 * checked a proof itself — a sender's claim is never trusted.
 */
export interface Profile {
  name: string;
  iconUrl?: string;
  /** where the name/icon came from, e.g. "nostr", "bluesky"; absent = typed in */
  source?: string;
  verified?: boolean;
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
  // `verified` is deliberately dropped: nothing is verified in v1.
  return out;
}

export type SignalType = 'hello' | 'offer' | 'answer' | 'ice' | 'bye';

export interface SignalMessage {
  v: 1;
  type: SignalType;
  /** sender pubkey (hex); must equal the event pubkey */
  from: string;
  /** recipient pubkey; absent for broadcasts (hello, bye) */
  to?: string;
  profile: Profile;
  /** claimed role; only meaningful on hello */
  role?: Role;
  sdp?: string;
  /** trickle ICE, batched to keep the relay event rate low */
  candidates?: RTCIceCandidateInit[];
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

const TYPES: ReadonlySet<string> = new Set(['hello', 'offer', 'answer', 'ice', 'bye']);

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
  const profile = sanitizeProfile(m.profile);
  if (!profile) return null;
  m.profile = profile;
  if (m.to !== undefined && typeof m.to !== 'string') return null;
  if (m.role !== undefined && !isRole(m.role)) return null;
  if (m.type === 'ice' && !(Array.isArray(m.candidates) && m.candidates.length <= 50)) return null;
  if ((m.type === 'offer' || m.type === 'answer') && typeof m.sdp !== 'string') return null;
  return m as SignalMessage;
}

export type Role = 'host' | 'speaker' | 'listener';
const ROLES: ReadonlySet<string> = new Set(['host', 'speaker', 'listener']);

/**
 * The role we accept for a peer. "host" is only believed from the pubkey pinned
 * in the room link; anyone else claiming host is downgraded to listener.
 * (v1 has no approval flow, so joiners self-declare "speaker"; the Next design
 * requires a host-signed approve message for that.)
 */
export function effectiveRole(claimed: unknown, pubkey: string, hostPubkey: string | null): Role {
  if (pubkey === hostPubkey) return 'host';
  if (claimed === 'speaker') return 'speaker';
  return 'listener';
}

export function isRole(x: unknown): x is Role {
  return typeof x === 'string' && ROLES.has(x);
}

/** Whether two participants share a direct two-way voice connection (the speakers' mesh). */
export function joinsVoiceMesh(a: Role, b: Role): boolean {
  return a !== 'listener' && b !== 'listener';
}
