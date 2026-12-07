// Room secret → room tag + room key, and signalling encryption.
import * as nip44 from 'nostr-tools/nip44';
import { sha256 } from '@noble/hashes/sha2.js';
import { hexToBytes } from '@noble/hashes/utils.js';

export const SIGNAL_KIND = 21333;
// Protocol constant: kept from the project's first name so existing rooms/links keep working.
const HKDF_SALT_V1 = new TextEncoder().encode('nostr-call/v1');
/** Short links (16-byte secret): a different salt, so v1 and v2 rooms never share a tag or key. */
const HKDF_SALT_V2 = new TextEncoder().encode('getupcha/v2');

export interface RoomKeys {
  /** hex, used as the `t` tag on relays */
  tag: string;
  /** 32-byte NIP-44 v2 conversation key */
  key: Uint8Array;
}

/** A new room's secret: 16 random bytes (short link v2). v1 links carry 32 bytes. */
export function newRoomSecret(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(16));
}

export function encodeSecret(secret: Uint8Array): string {
  let s = '';
  for (const b of secret) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** base64url (no padding) → bytes; null unless it decodes to exactly `length` bytes. */
function decodeBase64url(text: string, length: number): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  let bin: string;
  try {
    bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  } catch {
    return null;
  }
  const out = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return out.length === length ? out : null;
}

/** Returns null if the string is not a base64url-encoded 32-byte (v1) or 16-byte (v2) secret. */
export function decodeSecret(text: string): Uint8Array | null {
  if (text.length === 43) return decodeBase64url(text, 32);
  if (text.length === 22) return decodeBase64url(text, 16);
  return null;
}

async function hkdf(secret: Uint8Array, salt: Uint8Array, info: string, length: number): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey('raw', secret as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: new TextEncoder().encode(info) },
    base,
    length * 8,
  );
  return new Uint8Array(bits);
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 32-byte secrets (v1 links) use salt `nostr-call/v1`, 16-byte secrets (v2 short links) `getupcha/v2`. */
export async function deriveRoomKeys(secret: Uint8Array): Promise<RoomKeys> {
  if (secret.length !== 32 && secret.length !== 16) throw new Error('room secret must be 32 (v1) or 16 (v2) bytes');
  const salt = secret.length === 32 ? HKDF_SALT_V1 : HKDF_SALT_V2;
  const [tag, key] = await Promise.all([hkdf(secret, salt, 'tag', 16), hkdf(secret, salt, 'enc', 32)]);
  return { tag: toHex(tag), key };
}

/**
 * The host-key fingerprint in a v2 link: the first 9 bytes (72 bits) of
 * SHA-256 of the 32-byte host pubkey, base64url (12 chars). Impersonating the
 * host needs a key whose fingerprint matches: a 72-bit second preimage.
 */
export function hostFingerprint(pubkeyHex: string): string {
  return encodeSecret(sha256(hexToBytes(pubkeyHex)).slice(0, 9));
}

export function encryptSignal(key: Uint8Array, plaintext: string): string {
  return nip44.encrypt(plaintext, key);
}

/** Throws if the payload was not made with this key. */
export function decryptSignal(key: Uint8Array, payload: string): string {
  return nip44.decrypt(payload, key);
}

/**
 * Who can see participants' names, chosen by the host when it creates the
 * room and fixed for the room's life:
 * - `named-host`: names are sent on join, sealed to the host only;
 * - `named-everyone`: names are sent on join and the host relays the list to all;
 * - `anonymous`: no name on join; a name is first sent with a chat or a raised hand.
 */
export type RoomMode = 'named-host' | 'named-everyone' | 'anonymous';

const MODE_CODES: Record<RoomMode, string> = { 'named-host': 'n-h', 'named-everyone': 'n-e', anonymous: 'a' };

/** How strict a mode is about names; the higher one wins when link and host disagree. */
const MODE_STRICTNESS: Record<RoomMode, number> = { 'named-everyone': 0, 'named-host': 1, anonymous: 2 };

export function isRoomMode(x: unknown): x is RoomMode {
  return typeof x === 'string' && Object.hasOwn(MODE_STRICTNESS, x);
}

/** The stricter of two modes (anonymous > named-host > named-everyone). */
export function stricterMode(a: RoomMode, b: RoomMode): RoomMode {
  return MODE_STRICTNESS[a] >= MODE_STRICTNESS[b] ? a : b;
}

/**
 * What the URL fragment carries.
 * - v1 (old, long): the 32-byte room secret, the host's per-call pubkey, the
 *   room mode and an optional room name. The mode is checked against the
 *   host's hello (the stricter wins); the hello wins on the name.
 * - v2 (short): the 16-byte room secret and the host-key fingerprint. The host
 *   pubkey, mode and room name come from the first signed host hello whose
 *   pubkey matches the fingerprint (it is then pinned).
 */
export type RoomLink = RoomLinkV1 | RoomLinkV2;

export interface RoomLinkV1 {
  v: 1;
  secret: Uint8Array;
  hostPubkey: string;
  mode: RoomMode;
  /** optional, set by the host; not secret, shown as text only. The host's hello wins over the link. */
  name?: string;
}

export interface RoomLinkV2 {
  v: 2;
  secret: Uint8Array;
  /** `hostFingerprint(host pubkey)` */
  hostFp: string;
}

/** Whether `pubkey` is the host this link names (v1: equal; v2: fingerprint match). */
export function linkNamesHost(link: RoomLink, pubkey: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(pubkey)) return false;
  return link.v === 1 ? link.hostPubkey === pubkey : hostFingerprint(pubkey) === link.hostFp;
}

export const MAX_ROOM_NAME_LENGTH = 60;

/**
 * Trims a room name, drops control characters (newlines too: it is a one-line
 * title) and cuts it to MAX_ROOM_NAME_LENGTH code points. '' = no name;
 * null if it is not a string.
 */
export function cleanRoomName(x: unknown): string | null {
  if (typeof x !== 'string') return null;
  const s = x.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, MAX_ROOM_NAME_LENGTH).join('');
}

function utf8ToBase64url(text: string): string {
  let s = '';
  for (const b of new TextEncoder().encode(text)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64urlToUtf8(text: string): string | null {
  try {
    const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

export function formatRoomFragment(link: RoomLink): string {
  if (link.v === 2) return `${encodeSecret(link.secret)}.${link.hostFp}`;
  const base = `${encodeSecret(link.secret)}.${link.hostPubkey}.m=${MODE_CODES[link.mode]}`;
  const name = cleanRoomName(link.name ?? '');
  return name ? `${base}.n=${utf8ToBase64url(name)}` : base;
}

/**
 * Parses a v2 short link `#<base64url 16-byte secret>.<base64url 9-byte fingerprint>`,
 * or a v1 link `#<base64url secret>.<host pubkey hex>[.m=<a|n-h|n-e>][.n=<base64url UTF-8 room name>]`;
 * returns null if malformed. Old links without a mode are `named-host` (v2
 * behaviour); an unknown mode code is read as the strictest mode, `anonymous`.
 * A room name that does not decode is ignored (the link still works).
 */
export function parseRoomFragment(hash: string): RoomLink | null {
  const short = /^#?([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{12})$/.exec(hash);
  if (short) {
    const secret = decodeBase64url(short[1], 16);
    const fp = decodeBase64url(short[2], 9);
    if (!secret || !fp) return null;
    return { v: 2, secret, hostFp: encodeSecret(fp) };
  }
  const m = /^#?([A-Za-z0-9_-]{43})\.([0-9a-f]{64})(?:\.m=([a-z-]{1,8}))?(?:\.n=([A-Za-z0-9_-]{1,400}))?$/.exec(hash);
  if (!m) return null;
  const secret = decodeBase64url(m[1], 32);
  if (!secret) return null;
  let mode: RoomMode = 'named-host';
  if (m[3] !== undefined) {
    const known = (Object.keys(MODE_CODES) as RoomMode[]).find((k) => MODE_CODES[k] === m[3]);
    mode = known ?? 'anonymous';
  }
  const link: RoomLinkV1 = { v: 1, secret, hostPubkey: m[2], mode };
  if (m[4] !== undefined) {
    const name = cleanRoomName(base64urlToUtf8(m[4]));
    if (name) link.name = name;
  }
  return link;
}

/**
 * The room fragment in pasted or launched text: a room URL (any origin, with
 * or without the scheme; only the fragment matters), `#<fragment>` or the bare fragment, with
 * surrounding whitespace allowed. Returns `#<fragment>` if it parses as a v1 or
 * v2 link, else null. The secret stays in the fragment: a query is ignored.
 */
export function roomFragmentFromText(text: string): string | null {
  const s = text.trim();
  if (!s) return null;
  // A URL's fragment is everything after the first '#' (scheme optional).
  const at = s.indexOf('#');
  const hash = at >= 0 ? s.slice(at) : '#' + s;
  return parseRoomFragment(hash) ? hash : null;
}

/**
 * Pairwise NIP-44 key between two participants. SDP and ICE candidates (which
 * carry IP addresses) are sealed with it inside the room-key layer, so only
 * the intended peer can read them — not everyone who has the link.
 */
export function pairKey(mySecretKey: Uint8Array, peerPubkey: string): Uint8Array {
  return nip44.getConversationKey(mySecretKey, peerPubkey);
}

/**
 * Who the host is, as far as this link lets us know. A v1 link pins the host
 * pubkey at once. A v2 link pins the first signed host hello whose pubkey
 * matches the link's fingerprint; hellos claiming the host role from any other
 * key are ignored, and nothing changes once pinned. (The caller has checked
 * the event signature and that `from` is the event pubkey.)
 */
export class HostPin {
  pubkey: string | null;

  /** `known`: the host pubkey already established (we are the host, or the join screen pinned it). */
  constructor(private link: RoomLink, known?: string) {
    this.pubkey = link.v === 1 ? link.hostPubkey : known && linkNamesHost(link, known) ? known : null;
  }

  /** Offers a message; returns true if it pinned the host just now. */
  offer(m: { type: string; role?: string; from: string }): boolean {
    if (this.pubkey !== null || m.type !== 'hello' || m.role !== 'host') return false;
    if (!linkNamesHost(this.link, m.from)) return false;
    this.pubkey = m.from;
    return true;
  }
}
