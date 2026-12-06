// Linked identities: a proof that binds a participant's per-call throwaway key
// K to an account (Nostr pubkey or Bluesky DID) for one room, and its
// verification on the receiving side. No servers of our own: Nostr proofs are
// checked offline (signature) plus kind 0 from the room relays; Bluesky proofs
// with public fetches to plc.directory (or the did:web host), the user's PDS
// and the public AppView.
import { verifyEvent } from 'nostr-tools/pure';
import type { Event } from 'nostr-tools/core';
import { npubEncode } from 'nostr-tools/nip19';

export type IdentitySource = 'nostr' | 'bluesky';

/** A proof is valid at most this long after it was made. */
export const BINDING_TTL_SEC = 12 * 60 * 60;
/** Clock slack for created_at / expiresAt checks. */
const CLOCK_SLACK_SEC = 300;

/**
 * Kind of the Nostr binding event. It is signed by the account (NIP-07 or
 * NIP-46) but never published: it only travels inside the encrypted room
 * messages.
 */
export const NOSTR_BINDING_KIND = 27333;
/** Bluesky collection holding the binding record (NSID under the Pages domain). */
export const BLUESKY_BINDING_COLLECTION = 'io.github.kojira.getupcha.binding';

export const PLC_DIRECTORY = 'https://plc.directory';
export const BSKY_APPVIEW = 'https://public.api.bsky.app';

export interface NostrIdentityProof {
  source: 'nostr';
  /** account pubkey, hex */
  subject: string;
  proof: { event: Event };
  roomTagHash: string;
  /** unix seconds */
  expiresAt: number;
}

export interface BlueskyIdentityProof {
  source: 'bluesky';
  /** the DID */
  subject: string;
  proof: { did: string; handle: string; uri: string; cid: string };
  roomTagHash: string;
  /** unix seconds */
  expiresAt: number;
}

/** Sent inside the encrypted messages wherever the profile goes (see `profilePlacement`). */
export type IdentityProof = NostrIdentityProof | BlueskyIdentityProof;

/** What a receiver knows after checking a proof itself. */
export interface VerifiedIdentity {
  source: IdentitySource;
  /** account pubkey (hex) or DID */
  subject: string;
  /** the account, shown only in the name's tooltip: the full npub, or the Bluesky handle */
  handle: string;
  /** display name from the account (kind 0 / Bluesky profile), if any */
  name?: string;
  /** https avatar URL from the account, if any */
  iconUrl?: string;
  expiresAt: number;
}

const HEX64 = /^[0-9a-f]{64}$/;
const DID = /^did:(plc:[a-z2-7]{24}|web:[a-zA-Z0-9.%-]{1,253})$/;
const HANDLE = /^[a-zA-Z0-9.-]{1,253}$/;
const CID = /^[a-zA-Z0-9]{8,128}$/;

function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)));
}

async function sha256Hex(...parts: Uint8Array[]): Promise<string> {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const buf = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    buf.set(p, o);
    o += p.length;
  }
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', buf as BufferSource)));
}

const enc = (s: string) => new TextEncoder().encode(s);

/**
 * Room id used in proofs: a keyed hash of the room key, so it says nothing to
 * anyone without the link and is not the relay tag either.
 */
export function roomTagHash(roomKey: Uint8Array): Promise<string> {
  return sha256Hex(enc('getupcha/bind-room'), roomKey);
}

/**
 * The call key as written in the public Bluesky record: a keyed hash, so the
 * record cannot be linked to the call's relay events without the room link.
 */
export function blindedCallKey(roomKey: Uint8Array, callPubkey: string): Promise<string> {
  return sha256Hex(enc('getupcha/bind-key'), roomKey, hexToBytes(callPubkey));
}

/** Record key of the binding record: repeat logins with the same call key overwrite it. */
export function bindingRkey(blindedKey: string): string {
  return blindedKey.slice(0, 16);
}

export function shortNpub(pubkey: string): string {
  const n = npubEncode(pubkey);
  return `${n.slice(0, 10)}…${n.slice(-4)}`;
}

/** Validates the shape of a received proof; null if malformed. Says nothing about validity. */
export function parseIdentityProof(x: unknown): IdentityProof | null {
  if (!x || typeof x !== 'object') return null;
  const p = x as Record<string, any>;
  if (typeof p.roomTagHash !== 'string' || !HEX64.test(p.roomTagHash)) return null;
  if (!Number.isInteger(p.expiresAt) || p.expiresAt <= 0) return null;
  if (!p.proof || typeof p.proof !== 'object') return null;
  if (p.source === 'nostr') {
    if (typeof p.subject !== 'string' || !HEX64.test(p.subject)) return null;
    const ev = p.proof.event;
    if (!ev || typeof ev !== 'object' || typeof ev.sig !== 'string' || !Array.isArray(ev.tags) || ev.tags.length > 10) return null;
    if (typeof ev.content !== 'string' || ev.content.length > 500) return null;
    return { source: 'nostr', subject: p.subject, proof: { event: freshEvent(ev as Event) }, roomTagHash: p.roomTagHash, expiresAt: p.expiresAt };
  }
  if (p.source === 'bluesky') {
    const { did, handle, uri, cid } = p.proof;
    if (typeof p.subject !== 'string' || !DID.test(p.subject) || did !== p.subject) return null;
    if (typeof handle !== 'string' || !HANDLE.test(handle)) return null;
    if (typeof uri !== 'string' || uri.length > 400 || typeof cid !== 'string' || !CID.test(cid)) return null;
    return { source: 'bluesky', subject: p.subject, proof: { did, handle, uri, cid }, roomTagHash: p.roomTagHash, expiresAt: p.expiresAt };
  }
  return null;
}

function expiryOk(expiresAt: number, nowSec: number): boolean {
  return expiresAt > nowSec && expiresAt <= nowSec + BINDING_TTL_SEC + CLOCK_SLACK_SEC;
}

// --- Nostr -------------------------------------------------------------------

/**
 * A plain copy of the event fields. nostr-tools caches a "verified" mark on
 * event objects; checking a fresh copy means the signature is always checked.
 */
function freshEvent(ev: Event): Event {
  const { id, pubkey, created_at, kind, tags, content, sig } = ev;
  return { id, pubkey, created_at, kind, tags, content, sig };
}

/** The binding event an account signs (NIP-07 `signEvent` or NIP-46): K, room and expiry in tags. */
export function nostrBindingTemplate(callPubkey: string, roomHash: string, nowSec: number) {
  const expiresAt = nowSec + BINDING_TTL_SEC;
  return {
    kind: NOSTR_BINDING_KIND,
    created_at: nowSec,
    tags: [
      ['k', callPubkey],
      ['room', roomHash],
      ['expiration', String(expiresAt)],
    ],
    content: 'getupcha: link my account to this call key for one room (not published, valid 12 h)',
  };
}

/** Builds the proof from a signed binding event. */
export function nostrProofFromEvent(event: Event): NostrIdentityProof {
  const tag = (n: string) => event.tags.find((t) => t[0] === n)?.[1];
  return { source: 'nostr', subject: event.pubkey, proof: { event }, roomTagHash: tag('room') ?? '', expiresAt: Number(tag('expiration')) };
}

/**
 * Checks a Nostr proof: signature, kind, that it is the subject's, that it
 * names the sender's call key `senderPubkey` and our room, and the expiry.
 */
export function checkNostrProof(p: NostrIdentityProof, senderPubkey: string, roomHash: string, nowMs: number = Date.now()): boolean {
  const ev = p.proof.event;
  const nowSec = Math.floor(nowMs / 1000);
  if (ev.kind !== NOSTR_BINDING_KIND || ev.pubkey !== p.subject) return false;
  if (!verifyEvent(freshEvent(ev))) return false;
  const tag = (n: string) => ev.tags.find((t) => t[0] === n)?.[1];
  if (tag('k') !== senderPubkey) return false;
  if (tag('room') !== roomHash || p.roomTagHash !== roomHash) return false;
  if (tag('expiration') !== String(p.expiresAt)) return false;
  if (ev.created_at > nowSec + CLOCK_SLACK_SEC) return false;
  return expiryOk(p.expiresAt, nowSec);
}

/** name and https picture from a kind 0 event of `pubkey`; null if it is not one. */
export function parseNostrMetadata(ev: Event | null, pubkey: string): { name?: string; iconUrl?: string } | null {
  if (!ev || ev.kind !== 0 || ev.pubkey !== pubkey || !verifyEvent(freshEvent(ev))) return null;
  try {
    const c = JSON.parse(ev.content);
    const out: { name?: string; iconUrl?: string } = {};
    const name = cleanName(c?.display_name) || cleanName(c?.name);
    if (name) out.name = name;
    const pic = safeImageUrl(c?.picture);
    if (pic) out.iconUrl = pic;
    return out;
  } catch {
    return null;
  }
}

export interface NostrVerifyDeps {
  /** kind 0 of `pubkey` from the room relays only (REQ kinds [0] authors [pubkey] limit 1, short timeout) */
  queryMetadata(pubkey: string): Promise<Event | null>;
}

export async function verifyNostrIdentity(
  p: NostrIdentityProof,
  senderPubkey: string,
  roomHash: string,
  deps: NostrVerifyDeps,
  nowMs: number = Date.now(),
): Promise<VerifiedIdentity | null> {
  if (!checkNostrProof(p, senderPubkey, roomHash, nowMs)) return null;
  let meta: { name?: string; iconUrl?: string } | null = null;
  try {
    meta = parseNostrMetadata(await deps.queryMetadata(p.subject), p.subject);
  } catch {
    meta = null;
  }
  // No kind 0 on the room relays: still verified, shown with the name the user typed.
  return { source: 'nostr', subject: p.subject, handle: npubEncode(p.subject), expiresAt: p.expiresAt, ...(meta ?? {}) };
}

// --- Bluesky -------------------------------------------------------------------

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Where the DID's PDS is: plc.directory for did:plc, `/.well-known/did.json` for did:web. https only. */
export async function resolvePds(did: string, fetchFn: FetchLike): Promise<string | null> {
  let url: string;
  if (did.startsWith('did:plc:')) url = `${PLC_DIRECTORY}/${did}`;
  else if (did.startsWith('did:web:')) {
    const host = decodeURIComponent(did.slice('did:web:'.length));
    if (!/^[a-zA-Z0-9.-]+(:[0-9]+)?$/.test(host)) return null;
    url = `https://${host}/.well-known/did.json`;
  } else return null;
  const res = await fetchFn(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!res.ok) return null;
  const doc = await res.json();
  if (doc?.id !== did || !Array.isArray(doc.service)) return null;
  const svc = doc.service.find((s: any) => (s?.id === '#atproto_pds' || s?.id === `${did}#atproto_pds`) && s?.type === 'AtprotoPersonalDataServer');
  const ep = svc?.serviceEndpoint;
  if (typeof ep !== 'string') return null;
  try {
    const u = new URL(ep);
    return u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

export interface BlueskyVerifyDeps {
  fetch: FetchLike;
}

/**
 * Checks a Bluesky proof with public, CORS-enabled reads only:
 * DID doc → PDS → the binding record (blinded key, room, expiry) → profile
 * from the public AppView. The PDS is trusted for the content of the repo.
 */
export async function verifyBlueskyIdentity(
  p: BlueskyIdentityProof,
  senderPubkey: string,
  roomKey: Uint8Array,
  roomHash: string,
  deps: BlueskyVerifyDeps,
  nowMs: number = Date.now(),
): Promise<VerifiedIdentity | null> {
  const nowSec = Math.floor(nowMs / 1000);
  if (p.roomTagHash !== roomHash || !expiryOk(p.expiresAt, nowSec)) return null;
  const blinded = await blindedCallKey(roomKey, senderPubkey);
  const rkey = bindingRkey(blinded);
  if (p.proof.uri !== `at://${p.subject}/${BLUESKY_BINDING_COLLECTION}/${rkey}`) return null;
  const pds = await resolvePds(p.subject, deps.fetch);
  if (!pds) return null;
  const q = new URLSearchParams({ repo: p.subject, collection: BLUESKY_BINDING_COLLECTION, rkey, cid: p.proof.cid });
  const rec = await deps.fetch(`${pds}/xrpc/com.atproto.repo.getRecord?${q}`, { credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!rec.ok) return null;
  const body = await rec.json();
  const v = body?.value;
  if (!v || body.uri !== p.proof.uri) return null;
  if (v.key !== blinded || v.room !== roomHash) return null;
  const recExpiry = Math.floor(Date.parse(v.expiresAt) / 1000);
  if (!Number.isFinite(recExpiry) || recExpiry !== p.expiresAt || !expiryOk(recExpiry, nowSec)) return null;
  const out: VerifiedIdentity = { source: 'bluesky', subject: p.subject, handle: p.proof.handle, expiresAt: p.expiresAt };
  try {
    const prof = await deps.fetch(`${BSKY_APPVIEW}/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(p.subject)}`, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (prof.ok) {
      const pj = await prof.json();
      if (pj?.did === p.subject) {
        // The AppView checks handle ↔ DID both ways; "handle.invalid" means it does not.
        out.handle = typeof pj.handle === 'string' && HANDLE.test(pj.handle) && pj.handle !== 'handle.invalid' ? pj.handle : p.subject;
        const name = cleanName(pj.displayName);
        if (name) out.name = name;
        const avatar = safeImageUrl(pj.avatar);
        if (avatar) out.iconUrl = avatar;
      }
    } else out.handle = p.subject;
  } catch {
    // Without the profile we still know the DID owns this call key; we just cannot vouch for the handle.
    out.handle = p.subject;
  }
  return out;
}

// --- shared --------------------------------------------------------------------

export function cleanName(x: unknown): string | undefined {
  if (typeof x !== 'string') return undefined;
  const s = x.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return s ? Array.from(s).slice(0, 40).join('') : undefined;
}

/** Only plain https URLs of reasonable length; anything else is not loaded. */
export function safeImageUrl(x: unknown): string | undefined {
  if (typeof x !== 'string' || x.length > 500) return undefined;
  try {
    const u = new URL(x);
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : undefined;
  } catch {
    return undefined;
  }
}

export interface IdentityVerifierDeps extends NostrVerifyDeps, BlueskyVerifyDeps {
  roomKey: Uint8Array;
}

/** How long a failed check (network error or invalid) waits before a new proof from the same key is checked again. */
const RETRY_AFTER_MS = 30_000;

/**
 * Verifies proofs and caches the result per (call key, source, subject), so a
 * proof repeated in every hello is checked once. A self-asserted `verified`
 * never gets here: only proofs are checked.
 */
export class IdentityVerifier {
  private cache = new Map<string, { at: number; result: Promise<VerifiedIdentity | null> }>();
  private roomHash: Promise<string>;

  constructor(private deps: IdentityVerifierDeps) {
    this.roomHash = roomTagHash(deps.roomKey);
  }

  /** Resolves to the verified identity, or null if the proof does not hold (or cannot be checked now). */
  verify(p: IdentityProof, senderPubkey: string, nowMs: number = Date.now()): Promise<VerifiedIdentity | null> {
    const key = `${senderPubkey}:${p.source}:${p.subject}`;
    const hit = this.cache.get(key);
    if (hit) {
      return hit.result.then((r) => {
        if (r && r.expiresAt * 1000 > nowMs) return r;
        if (!r && nowMs - hit.at < RETRY_AFTER_MS) return null;
        this.cache.delete(key);
        return this.verify(p, senderPubkey, nowMs);
      });
    }
    const result = this.check(p, senderPubkey, nowMs).catch(() => null);
    this.cache.set(key, { at: nowMs, result });
    return result;
  }

  private async check(p: IdentityProof, senderPubkey: string, nowMs: number): Promise<VerifiedIdentity | null> {
    const roomHash = await this.roomHash;
    if (p.source === 'nostr') return verifyNostrIdentity(p, senderPubkey, roomHash, this.deps, nowMs);
    return verifyBlueskyIdentity(p, senderPubkey, this.deps.roomKey, roomHash, this.deps, nowMs);
  }
}
