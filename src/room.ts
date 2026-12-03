// Room secret → room tag + room key, and signalling encryption.
import * as nip44 from 'nostr-tools/nip44';

export const SIGNAL_KIND = 21333;
// Protocol constant: kept from the project's first name so existing rooms/links keep working.
const HKDF_SALT = new TextEncoder().encode('nostr-call/v1');

export interface RoomKeys {
  /** hex, used as the `t` tag on relays */
  tag: string;
  /** 32-byte NIP-44 v2 conversation key */
  key: Uint8Array;
}

export function newRoomSecret(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

export function encodeSecret(secret: Uint8Array): string {
  let s = '';
  for (const b of secret) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Returns null if the string is not a base64url-encoded 32-byte secret. */
export function decodeSecret(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(text)) return null;
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '=');
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.length === 32 ? out : null;
}

async function hkdf(secret: Uint8Array, info: string, length: number): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey('raw', secret as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: new TextEncoder().encode(info) },
    base,
    length * 8,
  );
  return new Uint8Array(bits);
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function deriveRoomKeys(secret: Uint8Array): Promise<RoomKeys> {
  if (secret.length !== 32) throw new Error('room secret must be 32 bytes');
  const [tag, key] = await Promise.all([hkdf(secret, 'tag', 16), hkdf(secret, 'enc', 32)]);
  return { tag: toHex(tag), key };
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

/** What the URL fragment carries: the room secret, the host's per-call pubkey, the room mode and an optional room name. */
export interface RoomLink {
  secret: Uint8Array;
  hostPubkey: string;
  mode: RoomMode;
  /** optional, set by the host; not secret, shown as text only. The host's hello wins over the link. */
  name?: string;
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
  const base = `${encodeSecret(link.secret)}.${link.hostPubkey}.m=${MODE_CODES[link.mode]}`;
  const name = cleanRoomName(link.name ?? '');
  return name ? `${base}.n=${utf8ToBase64url(name)}` : base;
}

/**
 * Parses `#<base64url secret>.<host pubkey hex>[.m=<a|n-h|n-e>][.n=<base64url UTF-8 room name>]`;
 * returns null if malformed. Old links without a mode are `named-host` (v2
 * behaviour); an unknown mode code is read as the strictest mode, `anonymous`.
 * A room name that does not decode is ignored (the link still works).
 */
export function parseRoomFragment(hash: string): RoomLink | null {
  const m = /^#?([A-Za-z0-9_-]{43})\.([0-9a-f]{64})(?:\.m=([a-z-]{1,8}))?(?:\.n=([A-Za-z0-9_-]{1,400}))?$/.exec(hash);
  if (!m) return null;
  const secret = decodeSecret(m[1]);
  if (!secret) return null;
  let mode: RoomMode = 'named-host';
  if (m[3] !== undefined) {
    const known = (Object.keys(MODE_CODES) as RoomMode[]).find((k) => MODE_CODES[k] === m[3]);
    mode = known ?? 'anonymous';
  }
  const link: RoomLink = { secret, hostPubkey: m[2], mode };
  if (m[4] !== undefined) {
    const name = cleanRoomName(base64urlToUtf8(m[4]));
    if (name) link.name = name;
  }
  return link;
}

/**
 * Pairwise NIP-44 key between two participants. SDP and ICE candidates (which
 * carry IP addresses) are sealed with it inside the room-key layer, so only
 * the intended peer can read them — not everyone who has the link.
 */
export function pairKey(mySecretKey: Uint8Array, peerPubkey: string): Uint8Array {
  return nip44.getConversationKey(mySecretKey, peerPubkey);
}
