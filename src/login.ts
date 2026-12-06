// Account logins on this device: Nostr (NIP-07 extension or NIP-46 remote
// signer) and Bluesky (atproto OAuth from the browser). Logging in is always
// optional; guests stay the default. What leaves the device is only the
// per-room proof built in `identity.ts`.
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import type { Event, EventTemplate } from 'nostr-tools/core';
import type { BunkerPointer, BunkerSigner as BunkerSignerT } from 'nostr-tools/nip46';
import {
  BINDING_TTL_SEC,
  BLUESKY_BINDING_COLLECTION,
  BSKY_APPVIEW,
  bindingRkey,
  blindedCallKey,
  nostrBindingTemplate,
  nostrProofFromEvent,
  shortNpub,
  type BlueskyIdentityProof,
  type NostrIdentityProof,
} from './identity';

/** localStorage: which account is logged in on this device (and, for NIP-46, the connection to the signer). */
const LOGIN_KEY = 'getupcha:login';
/** localStorage: join as the account ("account") or as a guest (anything else, the default). */
const JOIN_AS_KEY = 'getupcha:join-as';
/** sessionStorage: the room link (#fragment) while we are away at the Bluesky login page. */
const RETURN_KEY = 'getupcha:oauth-return';

export const CLIENT_ID = 'https://getupchat.app/client-metadata.json';
export const APP_URL = 'https://getupchat.app/';
/** Narrowest scope that lets us write our one record: our collection only. */
export const BLUESKY_SCOPE = `atproto repo:${BLUESKY_BINDING_COLLECTION}`;

export type StoredLogin =
  | { method: 'nip07'; pubkey: string }
  | { method: 'nip46'; pubkey: string; clientSk: string; bunker: BunkerPointer }
  | { method: 'bluesky'; did: string; handle: string };

export function loadLogin(): StoredLogin | null {
  try {
    const x = JSON.parse(localStorage.getItem(LOGIN_KEY) ?? 'null');
    if (x?.method === 'nip07' && /^[0-9a-f]{64}$/.test(x.pubkey)) return x;
    if (x?.method === 'nip46' && /^[0-9a-f]{64}$/.test(x.pubkey) && /^[0-9a-f]{64}$/.test(x.clientSk) && x.bunker) return x;
    if (x?.method === 'bluesky' && typeof x.did === 'string' && typeof x.handle === 'string') return x;
  } catch {
    /* none */
  }
  return null;
}

function saveLogin(l: StoredLogin | null) {
  if (l) localStorage.setItem(LOGIN_KEY, JSON.stringify(l));
  else localStorage.removeItem(LOGIN_KEY);
}

export function loginLabel(l: StoredLogin): string {
  return l.method === 'bluesky' ? `@${l.handle}` : shortNpub(l.pubkey);
}

export function joinAsAccount(): boolean {
  return localStorage.getItem(JOIN_AS_KEY) === 'account';
}

export function setJoinAsAccount(on: boolean) {
  localStorage.setItem(JOIN_AS_KEY, on ? 'account' : 'guest');
}

function hexToBytes(hex: string): Uint8Array {
  return new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)));
}
function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

// --- Nostr ---------------------------------------------------------------------

interface Nip07 {
  getPublicKey(): Promise<string>;
  signEvent(t: EventTemplate): Promise<Event>;
}

export function nip07(): Nip07 | null {
  const n = (window as any).nostr;
  return n && typeof n.getPublicKey === 'function' && typeof n.signEvent === 'function' ? n : null;
}

export async function loginNip07(): Promise<StoredLogin> {
  const n = nip07();
  if (!n) throw new Error('no NIP-07 extension');
  const pubkey = await n.getPublicKey();
  if (!/^[0-9a-f]{64}$/.test(pubkey)) throw new Error('bad pubkey from the extension');
  const l: StoredLogin = { method: 'nip07', pubkey };
  saveLogin(l);
  setJoinAsAccount(true);
  return l;
}

let bunker: BunkerSignerT | null = null;

async function nip46() {
  return import('nostr-tools/nip46');
}

/** A pool for the signer relays that answers NIP-42 AUTH with the throwaway client key (n.kojira.io requires AUTH). */
async function signerPool(clientSk: Uint8Array) {
  const { SimplePool } = await import('nostr-tools/pool');
  return new SimplePool({ automaticallyAuth: () => async (t: EventTemplate) => finalizeEvent(t, clientSk) } as any);
}

/** NIP-46 with a pasted `bunker://…` URI; its relays are the ones in the URI. */
export async function loginBunker(uri: string): Promise<StoredLogin> {
  const { parseBunkerInput, BunkerSigner } = await nip46();
  if (!uri.trim().startsWith('bunker://')) throw new Error('not a bunker:// URI');
  const bp = await parseBunkerInput(uri.trim());
  if (!bp) throw new Error('bad bunker URI');
  const clientSk = generateSecretKey();
  const signer = BunkerSigner.fromBunker(clientSk, bp, { pool: await signerPool(clientSk) });
  await signer.connect();
  const pubkey = await signer.getPublicKey();
  await closeBunker();
  bunker = signer;
  // The connection secret stays on this device (localStorage) until Disconnect.
  const l: StoredLogin = { method: 'nip46', pubkey, clientSk: toHex(clientSk), bunker: { ...bp, relays: signer.bp.relays } };
  saveLogin(l);
  setJoinAsAccount(true);
  return l;
}

/**
 * NIP-46 started from our side: a `nostrconnect://` URI (show as QR/link) for
 * a signer app, over the room relays only. `wait` resolves once the signer
 * has connected.
 */
export async function startNostrConnect(relays: string[], signal: AbortSignal): Promise<{ uri: string; wait: Promise<StoredLogin> }> {
  const { createNostrConnectURI, BunkerSigner } = await nip46();
  const clientSk = generateSecretKey();
  const secret = toHex(crypto.getRandomValues(new Uint8Array(8)));
  const uri = createNostrConnectURI({ clientPubkey: getPublicKey(clientSk), relays, secret, name: 'getupcha', perms: ['sign_event:27333', 'sign_event:9734'] });
  const wait = (async () => {
    const signer = await BunkerSigner.fromURI(clientSk, uri, { pool: await signerPool(clientSk), skipSwitchRelays: true }, signal);
    const pubkey = await signer.getPublicKey();
    await closeBunker();
    bunker = signer;
    const l: StoredLogin = { method: 'nip46', pubkey, clientSk: toHex(clientSk), bunker: signer.bp };
    saveLogin(l);
    setJoinAsAccount(true);
    return l;
  })();
  return { uri, wait };
}

async function closeBunker() {
  const b = bunker;
  bunker = null;
  if (b) await b.close().catch(() => {});
}

async function bunkerFor(l: Extract<StoredLogin, { method: 'nip46' }>): Promise<BunkerSignerT> {
  if (bunker) return bunker;
  const { BunkerSigner } = await nip46();
  const sk = hexToBytes(l.clientSk);
  bunker = BunkerSigner.fromBunker(sk, l.bunker, { pool: await signerPool(sk) });
  return bunker;
}

/** Asks the account (extension or remote signer) to sign the binding for this call key and room. */
export async function makeNostrProof(l: Extract<StoredLogin, { method: 'nip07' | 'nip46' }>, callPubkey: string, roomHash: string): Promise<NostrIdentityProof> {
  const tmpl = nostrBindingTemplate(callPubkey, roomHash, Math.floor(Date.now() / 1000));
  let ev: Event;
  if (l.method === 'nip07') {
    const n = nip07();
    if (!n) throw new Error('the Nostr extension is gone');
    ev = await n.signEvent(tmpl);
  } else {
    ev = await (await bunkerFor(l)).signEvent(tmpl);
  }
  if (!verifyEvent(ev) || ev.pubkey !== l.pubkey || ev.kind !== tmpl.kind) throw new Error('the signer returned a bad event');
  return nostrProofFromEvent(ev);
}

/**
 * Asks the Nostr account to sign an event (a zap request). The extension or
 * the remote signer may refuse; the caller then falls back to a throwaway key.
 */
export async function signWithNostrAccount(l: Extract<StoredLogin, { method: 'nip07' | 'nip46' }>, tmpl: EventTemplate): Promise<Event> {
  let ev: Event;
  if (l.method === 'nip07') {
    const n = nip07();
    if (!n) throw new Error('the Nostr extension is gone');
    ev = await n.signEvent(tmpl);
  } else {
    ev = await (await bunkerFor(l)).signEvent(tmpl);
  }
  if (!verifyEvent(ev) || ev.pubkey !== l.pubkey || ev.kind !== tmpl.kind) throw new Error('the signer returned a bad event');
  return ev;
}

// --- Bluesky -------------------------------------------------------------------

/** Minimal surface of a logged-in Bluesky account; the E2E test swaps in a stub (`window.__getupchaBlueskyStub`). */
export interface BlueskyAccount {
  did: string;
  putRecord(collection: string, rkey: string, record: Record<string, unknown>): Promise<{ uri: string; cid: string }>;
  deleteRecord(collection: string, rkey: string): Promise<void>;
  listRecords(collection: string): Promise<{ uri: string; value: any }[]>;
  signOut(): Promise<void>;
}

type OAuthClient = import('@atproto/oauth-client-browser').BrowserOAuthClient;
let oauthClient: Promise<OAuthClient> | null = null;

function isLoopback(): boolean {
  return ['127.0.0.1', '[::1]', 'localhost'].includes(location.hostname);
}

function getOAuthClient(): Promise<OAuthClient> {
  oauthClient ??= (async () => {
    const { BrowserOAuthClient, atprotoLoopbackClientMetadata } = await import('@atproto/oauth-client-browser');
    const redirect = `${location.origin.replace('localhost', '127.0.0.1')}${location.pathname}`;
    return new BrowserOAuthClient({
      // Handle → DID through the public AppView (it sees the handle and your IP; documented).
      handleResolver: BSKY_APPVIEW,
      responseMode: 'fragment',
      clientMetadata: isLoopback()
        ? // Local development only: atproto's loopback client (no metadata fetch).
          atprotoLoopbackClientMetadata(`http://localhost?redirect_uri=${encodeURIComponent(redirect)}&scope=${encodeURIComponent(BLUESKY_SCOPE)}`)
        : {
            client_id: CLIENT_ID,
            client_name: 'getupcha',
            client_uri: APP_URL,
            redirect_uris: [APP_URL],
            scope: BLUESKY_SCOPE,
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
            application_type: 'web',
            dpop_bound_access_tokens: true,
          },
    });
  })();
  return oauthClient;
}

function stub(): BlueskyAccount | null {
  return ((window as any).__getupchaBlueskyStub as BlueskyAccount | undefined) ?? null;
}

/** Whether this page load is the return from the Bluesky login page (OAuth params in the fragment). */
export function isOAuthCallback(): boolean {
  const p = new URLSearchParams(location.hash.slice(1));
  return p.has('state') && (p.has('code') || p.has('error')) && p.has('iss');
}

/**
 * Goes to the Bluesky login page. The room link is kept in sessionStorage
 * (this tab only) and taken off the address bar first: the room secret is
 * never in the OAuth state nor in any URL the provider sees.
 */
export async function startBlueskyLogin(handle: string): Promise<void> {
  const s = stub();
  if (s) {
    const prof = await fetchBlueskyProfile(s.did);
    saveLogin({ method: 'bluesky', did: s.did, handle: prof?.handle ?? handle });
    setJoinAsAccount(true);
    return;
  }
  sessionStorage.setItem(RETURN_KEY, location.hash);
  history.replaceState(null, '', location.pathname + location.search);
  const client = await getOAuthClient();
  try {
    await client.signIn(handle.trim().replace(/^@/, ''), { state: 'login' });
  } catch (e) {
    // Back from the login page without finishing: put the room link back.
    restoreReturnHash();
    throw e;
  }
}

/** After the OAuth redirect: finish the login, then restore the room link. Returns true if a login completed. */
export async function finishBlueskyLogin(): Promise<boolean> {
  try {
    const client = await getOAuthClient();
    const r = await client.init();
    if (r && 'state' in r && r.session) {
      const prof = await fetchBlueskyProfile(r.session.did);
      saveLogin({ method: 'bluesky', did: r.session.did, handle: prof?.handle ?? r.session.did });
      setJoinAsAccount(true);
      return true;
    }
    return false;
  } finally {
    restoreReturnHash();
  }
}

function restoreReturnHash() {
  const back = sessionStorage.getItem(RETURN_KEY);
  sessionStorage.removeItem(RETURN_KEY);
  if (back && back !== '#') history.replaceState(null, '', location.pathname + location.search + back);
}

async function fetchBlueskyProfile(did: string): Promise<{ handle: string; displayName?: string } | null> {
  try {
    const res = await fetch(`${BSKY_APPVIEW}/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (!res.ok) return null;
    const j = await res.json();
    return typeof j?.handle === 'string' ? { handle: j.handle, displayName: j.displayName } : null;
  } catch {
    return null;
  }
}

export async function blueskyAccount(l: Extract<StoredLogin, { method: 'bluesky' }>): Promise<BlueskyAccount> {
  const s = stub();
  if (s) return s;
  const client = await getOAuthClient();
  const session = await client.restore(l.did);
  const call = async (path: string, init: RequestInit) => {
    const res = await session.fetchHandler(path, init);
    if (!res.ok) throw new Error(`${path}: ${res.status}`);
    return res;
  };
  const post = (nsid: string, body: unknown) =>
    call(`/xrpc/${nsid}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return {
    did: l.did,
    putRecord: async (collection, rkey, record) => {
      const j = await (await post('com.atproto.repo.putRecord', { repo: l.did, collection, rkey, record, validate: false })).json();
      return { uri: j.uri, cid: j.cid };
    },
    deleteRecord: async (collection, rkey) => {
      await post('com.atproto.repo.deleteRecord', { repo: l.did, collection, rkey });
    },
    listRecords: async (collection) => {
      const q = new URLSearchParams({ repo: l.did, collection, limit: '50' });
      const j = await (await call(`/xrpc/com.atproto.repo.listRecords?${q}`, { method: 'GET' })).json();
      return Array.isArray(j?.records) ? j.records : [];
    },
    signOut: () => session.signOut(),
  };
}

/**
 * Writes the one binding record for this call key and room (blinded with the
 * room key, see identity.ts) and returns the proof to send. rkey comes from
 * the blinded key, so a repeat for the same key overwrites.
 */
export async function makeBlueskyProof(
  acct: BlueskyAccount,
  handle: string,
  roomKey: Uint8Array,
  callPubkey: string,
  roomHash: string,
): Promise<{ proof: BlueskyIdentityProof; rkey: string }> {
  const key = await blindedCallKey(roomKey, callPubkey);
  const rkey = bindingRkey(key);
  const expiresAt = Math.floor(Date.now() / 1000) + BINDING_TTL_SEC;
  const { uri, cid } = await acct.putRecord(BLUESKY_BINDING_COLLECTION, rkey, {
    $type: BLUESKY_BINDING_COLLECTION,
    key,
    room: roomHash,
    expiresAt: new Date(expiresAt * 1000).toISOString(),
  });
  return { proof: { source: 'bluesky', subject: acct.did, proof: { did: acct.did, handle, uri, cid }, roomTagHash: roomHash, expiresAt }, rkey };
}

/** Best effort: delete binding records whose expiry has passed (left over from rooms we did not leave cleanly). */
export async function cleanupExpiredBindings(acct: BlueskyAccount): Promise<void> {
  try {
    const now = Date.now();
    for (const r of await acct.listRecords(BLUESKY_BINDING_COLLECTION)) {
      const exp = Date.parse(r?.value?.expiresAt);
      const rkey = typeof r?.uri === 'string' ? r.uri.split('/').pop() : null;
      if (rkey && (!Number.isFinite(exp) || exp < now)) await acct.deleteRecord(BLUESKY_BINDING_COLLECTION, rkey).catch(() => {});
    }
  } catch {
    /* best effort */
  }
}

/** Log out / Disconnect: forget the account on this device (and revoke the Bluesky session). */
export async function logout(): Promise<void> {
  const l = loadLogin();
  saveLogin(null);
  setJoinAsAccount(false);
  if (l?.method === 'nip46') await closeBunker();
  if (l?.method === 'bluesky') {
    try {
      const s = stub();
      if (s) await s.signOut();
      else await (await (await getOAuthClient()).restore(l.did)).signOut();
    } catch {
      /* already gone */
    }
  }
}
