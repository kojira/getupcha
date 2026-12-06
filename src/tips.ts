// Lightning tips: LNURL-pay (LUD-06/16) and NIP-57 zaps, with no servers of
// our own. The host's Lightning address goes out in its signed hello; the
// payer's browser talks to the receiver's wallet provider (the LNURL server)
// directly; zap receipts (kind 9735) are read from the room relays only.
import { bech32 } from '@scure/base';
import { sha256 } from '@noble/hashes/sha2.js';
import { finalizeEvent, generateSecretKey, verifyEvent } from 'nostr-tools/pure';
import type { Event, EventTemplate } from 'nostr-tools/core';

export const ZAP_REQUEST_KIND = 9734;
export const ZAP_RECEIPT_KIND = 9735;
/** Preset amounts in the tip sheet, sats. */
export const TIP_PRESETS = [100, 500, 1000, 5000] as const;
/** Largest tip we offer or accept in a message, sats (0.1 BTC). */
export const MAX_TIP_SATS = 10_000_000;
/** The optional comment, code points. It is public in a zap receipt. */
export const MAX_TIP_COMMENT = 100;

const HEX64 = /^[0-9a-f]{64}$/;
const LN_ADDRESS = /^([a-z0-9._+-]{1,64})@((?:[a-z0-9-]{1,63}\.)+[a-z]{2,63})$/;
const MAX_LNURL_LENGTH = 1000;

/**
 * What the host's signed hello says about receiving tips (null = off):
 * `ln` = a Lightning address (name@domain) or a bech32 `lnurl1…`;
 * `p` = the pubkey zaps are addressed to (the host's Nostr account, or its
 * throwaway call key); `zapper` = the LNURL server's `nostrPubkey` when it
 * supports zaps — only receipts signed by it count.
 */
export interface TipTarget {
  ln: string;
  p: string;
  zapper?: string;
}

/** What a tip message carries (`type: 'tip'`): the amount and, for a zap, the zap request id announced before paying. */
export interface TipClaim {
  sats: number;
  /** id of our zap request (kind 9734): the zap receipt carrying it confirms the tip */
  zap?: string;
  comment?: string;
}

export function cleanLightningAddress(x: unknown): string | null {
  if (typeof x !== 'string') return null;
  const s = x.trim().toLowerCase().replace(/^lightning:/, '');
  if (LN_ADDRESS.test(s)) return s;
  if (s.startsWith('lnurl1') && s.length <= MAX_LNURL_LENGTH && lnurlToUrl(s)) return s;
  return null;
}

/** Validates a received `tipTo`; null if malformed (the field is then dropped). */
export function parseTipTarget(x: unknown): TipTarget | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  const ln = cleanLightningAddress(o.ln);
  if (!ln || typeof o.p !== 'string' || !HEX64.test(o.p)) return null;
  const out: TipTarget = { ln, p: o.p };
  if (o.zapper !== undefined) {
    if (typeof o.zapper !== 'string' || !HEX64.test(o.zapper)) return null;
    out.zapper = o.zapper;
  }
  return out;
}

export function sameTipTarget(a: TipTarget | null, b: TipTarget | null): boolean {
  return (a?.ln ?? '') === (b?.ln ?? '') && (a?.p ?? '') === (b?.p ?? '') && (a?.zapper ?? '') === (b?.zapper ?? '');
}

export function cleanTipComment(x: unknown): string | undefined {
  if (typeof x !== 'string') return undefined;
  const s = x.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return s ? Array.from(s).slice(0, MAX_TIP_COMMENT).join('') : undefined;
}

export function validTipSats(x: unknown): x is number {
  return Number.isInteger(x) && (x as number) >= 1 && (x as number) <= MAX_TIP_SATS;
}

/** Validates a received tip message body; null if malformed. */
export function parseTipClaim(x: unknown): TipClaim | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  if (!validTipSats(o.sats)) return null;
  const out: TipClaim = { sats: o.sats };
  if (o.zap !== undefined) {
    if (typeof o.zap !== 'string' || !HEX64.test(o.zap)) return null;
    out.zap = o.zap;
  }
  const c = cleanTipComment(o.comment);
  if (c) out.comment = c;
  return out;
}

/** A bech32 `lnurl1…` → its https URL; null if it is not one. */
export function lnurlToUrl(lnurl: string): string | null {
  try {
    const { prefix, words } = bech32.decode(lnurl.toLowerCase() as `${string}1${string}`, false);
    if (prefix !== 'lnurl') return null;
    const url = new TextDecoder().decode(bech32.fromWords(words));
    return httpsUrl(url);
  } catch {
    return null;
  }
}

export function urlToLnurl(url: string): string {
  return bech32.encode('lnurl', bech32.toWords(new TextEncoder().encode(url)), false);
}

function httpsUrl(x: unknown): string | null {
  if (typeof x !== 'string' || x.length > 2000) return null;
  try {
    const u = new URL(x);
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}

/** The LNURL-pay endpoint of a Lightning address (LUD-16) or a bech32 LNURL (LUD-06). */
export function lnurlPayUrl(ln: string): string | null {
  const s = cleanLightningAddress(ln);
  if (!s) return null;
  const m = LN_ADDRESS.exec(s);
  if (m) return `https://${m[2]}/.well-known/lnurlp/${m[1]}`;
  return lnurlToUrl(s);
}

/** lud16 (preferred) or lud06 from a kind 0 event of `pubkey`; null if none or not a valid kind 0. */
export function profileLightning(ev: Event | null, pubkey: string): string | null {
  if (!ev || ev.kind !== 0 || ev.pubkey !== pubkey) return null;
  const { id, created_at, kind, tags, content, sig } = ev;
  if (!verifyEvent({ id, pubkey: ev.pubkey, created_at, kind, tags, content, sig })) return null;
  try {
    const c = JSON.parse(ev.content);
    return cleanLightningAddress(c?.lud16) ?? cleanLightningAddress(c?.lud06);
  } catch {
    return null;
  }
}

/** Why a tip could not be prepared; the UI shows a toast per kind. */
export type TipErrorKind = 'address' | 'network' | 'server' | 'amount' | 'invoice';

export class TipError extends Error {
  constructor(
    readonly kind: TipErrorKind,
    message: string,
  ) {
    super(message);
  }
}

/** The LNURL-pay parameters we use (LUD-06, LUD-12 comments, NIP-57 zaps). */
export interface PayParams {
  callback: string;
  minMsat: number;
  maxMsat: number;
  /** the raw metadata string; a plain invoice's description hash is its SHA-256 */
  metadata: string;
  commentAllowed: number;
  /** the server signs zap receipts with this key (allowsNostr); null = no zaps */
  nostrPubkey: string | null;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

async function getJson(fetchFn: FetchLike, url: string): Promise<any> {
  let res: Response;
  try {
    res = await fetchFn(url, { credentials: 'omit', referrerPolicy: 'no-referrer', headers: { accept: 'application/json' } });
  } catch (e) {
    // CORS refusals and offline both end up here.
    throw new TipError('network', String(e));
  }
  let body: any;
  try {
    body = await res.json();
  } catch {
    throw new TipError('server', `bad JSON (${res.status})`);
  }
  if (body?.status === 'ERROR') throw new TipError('server', typeof body.reason === 'string' ? body.reason.slice(0, 200) : 'error');
  if (!res.ok) throw new TipError('server', `HTTP ${res.status}`);
  return body;
}

export function parsePayParams(body: any): PayParams | null {
  if (!body || body.tag !== 'payRequest') return null;
  const callback = httpsUrl(body.callback);
  const minMsat = body.minSendable;
  const maxMsat = body.maxSendable;
  if (!callback || !Number.isSafeInteger(minMsat) || !Number.isSafeInteger(maxMsat) || minMsat < 1 || maxMsat < minMsat) return null;
  if (typeof body.metadata !== 'string') return null;
  const commentAllowed = Number.isSafeInteger(body.commentAllowed) && body.commentAllowed > 0 ? body.commentAllowed : 0;
  const nostrPubkey = body.allowsNostr === true && typeof body.nostrPubkey === 'string' && HEX64.test(body.nostrPubkey) ? body.nostrPubkey : null;
  return { callback, minMsat, maxMsat, metadata: body.metadata, commentAllowed, nostrPubkey };
}

/** Step 1: the receiver's LNURL-pay parameters from its wallet provider. */
export async function fetchPayParams(ln: string, fetchFn: FetchLike): Promise<PayParams> {
  const url = lnurlPayUrl(ln);
  if (!url) throw new TipError('address', 'not a Lightning address');
  const p = parsePayParams(await getJson(fetchFn, url));
  if (!p) throw new TipError('server', 'not an LNURL-pay endpoint');
  return p;
}

/**
 * The zap request (kind 9734) as NIP-57 asks for it and nothing more:
 * `relays` (the room relays, where the receipt should go), `amount`,
 * `lnurl` and `p`. No room link, tag or secret; the content is the payer's
 * optional comment (public in the receipt).
 */
export function zapRequestTemplate(o: { p: string; msat: number; relays: string[]; ln: string; comment?: string; nowSec?: number }): EventTemplate {
  const url = lnurlPayUrl(o.ln);
  if (!url) throw new TipError('address', 'not a Lightning address');
  return {
    kind: ZAP_REQUEST_KIND,
    created_at: o.nowSec ?? Math.floor(Date.now() / 1000),
    content: o.comment ?? '',
    tags: [['relays', ...o.relays], ['amount', String(o.msat)], ['lnurl', urlToLnurl(url)], ['p', o.p]],
  };
}

/** The callback URL that returns the invoice: amount, and the zap request (zaps) or the comment (plain LNURL-pay). */
export function invoiceUrl(params: PayParams, msat: number, o: { zapRequest?: Event; ln?: string; comment?: string } = {}): string {
  const u = new URL(params.callback);
  u.searchParams.set('amount', String(msat));
  if (o.zapRequest) {
    u.searchParams.set('nostr', JSON.stringify(o.zapRequest));
    const url = o.ln ? lnurlPayUrl(o.ln) : null;
    if (url) u.searchParams.set('lnurl', urlToLnurl(url));
  } else if (o.comment && params.commentAllowed > 0) {
    u.searchParams.set('comment', Array.from(o.comment).slice(0, params.commentAllowed).join(''));
  }
  return u.href;
}

/** Step 2: the invoice. Its amount and description hash are checked before anyone pays it (LUD-06, NIP-57). */
export async function fetchInvoice(
  params: PayParams,
  msat: number,
  fetchFn: FetchLike,
  o: { zapRequest?: Event; ln?: string; comment?: string } = {},
): Promise<string> {
  if (!Number.isSafeInteger(msat) || msat < params.minMsat || msat > params.maxMsat) throw new TipError('amount', 'amount out of range');
  const body = await getJson(fetchFn, invoiceUrl(params, msat, o));
  const pr = typeof body?.pr === 'string' ? body.pr.trim().toLowerCase() : '';
  const inv = decodeBolt11(pr);
  if (!inv) throw new TipError('invoice', 'no invoice');
  if (inv.msat !== msat) throw new TipError('invoice', 'invoice amount differs');
  const described = o.zapRequest ? JSON.stringify(o.zapRequest) : params.metadata;
  if (inv.descriptionHash !== sha256Hex(described)) throw new TipError('invoice', 'invoice description hash differs');
  return pr;
}

export function sha256Hex(s: string): string {
  return Array.from(sha256(new TextEncoder().encode(s)), (b) => b.toString(16).padStart(2, '0')).join('');
}

const MSAT_PER_BTC = 100_000_000_000n;
/** Signature (65 bytes) at the end of the data part, in 5-bit words. */
const SIG_WORDS = 104;
const TAG_DESCRIPTION_HASH = 23; // 'h'

/**
 * The amount and description hash of a mainnet BOLT 11 invoice (`lnbc…`);
 * null if it does not decode. The node signature is not checked (NIP-57
 * trusts the zapper's signed receipt, LUD-06 the payer's wallet).
 */
export function decodeBolt11(pr: string): { msat: number | null; descriptionHash: string | null } | null {
  const s = pr.trim().toLowerCase().replace(/^lightning:/, '');
  if (s.length > 4000) return null;
  let prefix: string;
  let words: number[];
  try {
    ({ prefix, words } = bech32.decode(s as `${string}1${string}`, false));
  } catch {
    return null;
  }
  const m = /^lnbc(?:(\d+)([munp]?))?$/.exec(prefix);
  if (!m) return null;
  let msat: number | null = null;
  if (m[1] !== undefined) {
    const n = BigInt(m[1]);
    const unit = m[2];
    let v: bigint;
    if (unit === '') v = n * MSAT_PER_BTC;
    else if (unit === 'm') v = n * (MSAT_PER_BTC / 1000n);
    else if (unit === 'u') v = n * (MSAT_PER_BTC / 1_000_000n);
    else if (unit === 'n') v = n * (MSAT_PER_BTC / 1_000_000_000n);
    else {
      // pico-BTC: a tenth of a msat; must be a whole msat.
      if (n % 10n !== 0n) return null;
      v = n / 10n;
    }
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    msat = Number(v);
  }
  if (words.length < 7 + SIG_WORDS) return null;
  const end = words.length - SIG_WORDS;
  let descriptionHash: string | null = null;
  for (let i = 7; i + 3 <= end; ) {
    const type = words[i];
    const len = words[i + 1] * 32 + words[i + 2];
    i += 3;
    if (i + len > end) return null;
    if (type === TAG_DESCRIPTION_HASH && len === 52) {
      const bytes = bech32.fromWordsUnsafe(words.slice(i, i + len));
      if (bytes && bytes.length === 32) descriptionHash = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    i += len;
  }
  return { msat, descriptionHash };
}

/** What a valid zap receipt tells us. */
export interface ZapReceipt {
  /** the id of the zap request it pays for */
  requestId: string;
  msat: number;
  /** who signed the zap request (the payer's account, or a throwaway key) */
  sender: string;
}

/**
 * Checks a zap receipt (kind 9735) per NIP-57 appendix F: signed by the
 * receiver's LNURL server (`zapper`), its bolt11 amount equals the zap
 * request's `amount`, SHA-256 of its `description` (the zap request) is the
 * invoice's description hash, and the zap request is a valid kind 9734 to `p`.
 */
export function validateZapReceipt(ev: Event, target: { zapper: string; p: string }): ZapReceipt | null {
  if (!ev || ev.kind !== ZAP_RECEIPT_KIND || ev.pubkey !== target.zapper || !Array.isArray(ev.tags)) return null;
  const { id, pubkey, created_at, kind, tags, content, sig } = ev;
  if (!verifyEvent({ id, pubkey, created_at, kind, tags, content, sig })) return null;
  const tag = (e: { tags: string[][] }, n: string) => e.tags.find((t) => t[0] === n)?.[1];
  if (tag(ev, 'p') !== target.p) return null;
  const bolt11 = tag(ev, 'bolt11');
  const description = tag(ev, 'description');
  if (typeof bolt11 !== 'string' || typeof description !== 'string' || description.length > 10_000) return null;
  const inv = decodeBolt11(bolt11);
  if (!inv || inv.msat === null || inv.descriptionHash !== sha256Hex(description)) return null;
  let req: Event;
  try {
    req = JSON.parse(description);
  } catch {
    return null;
  }
  if (!req || req.kind !== ZAP_REQUEST_KIND || !Array.isArray(req.tags) || typeof req.pubkey !== 'string') return null;
  const fresh = { id: req.id, pubkey: req.pubkey, created_at: req.created_at, kind: req.kind, tags: req.tags, content: req.content, sig: req.sig };
  if (!verifyEvent(fresh)) return null;
  if (tag(req, 'p') !== target.p) return null;
  const amount = tag(req, 'amount');
  if (amount !== undefined && amount !== String(inv.msat)) return null;
  return { requestId: req.id, msat: inv.msat, sender: req.pubkey };
}

/** A ready-to-pay tip: the invoice and, for a zap, the signed zap request (its id goes in our tip message). */
export interface PreparedTip {
  pr: string;
  msat: number;
  zapRequest: Event | null;
}

/**
 * Gets an invoice for `sats` to the host's `target`. A zap when the
 * receiver's LNURL server supports nostr and is the zapper the host
 * announced; the zap request is signed by `signAccount` (the tipper's Nostr
 * login) or, without one or if it refuses, by a throwaway key (anonymous
 * zap). Otherwise plain LNURL-pay with the comment (LUD-12).
 */
export async function prepareTip(o: {
  target: TipTarget;
  sats: number;
  comment?: string;
  relays: string[];
  fetch: FetchLike;
  signAccount?: ((t: EventTemplate) => Promise<Event>) | null;
}): Promise<PreparedTip> {
  if (!validTipSats(o.sats)) throw new TipError('amount', 'bad amount');
  const msat = o.sats * 1000;
  const params = await fetchPayParams(o.target.ln, o.fetch);
  if (msat < params.minMsat || msat > params.maxMsat) throw new TipError('amount', 'amount out of range');
  const comment = cleanTipComment(o.comment);
  if (params.nostrPubkey && params.nostrPubkey === o.target.zapper) {
    const tmpl = zapRequestTemplate({ p: o.target.p, msat, relays: o.relays, ln: o.target.ln, comment });
    const zapRequest = await signZapRequest(tmpl, o.signAccount ?? null);
    const pr = await fetchInvoice(params, msat, o.fetch, { zapRequest, ln: o.target.ln });
    return { pr, msat, zapRequest };
  }
  const pr = await fetchInvoice(params, msat, o.fetch, { comment });
  return { pr, msat, zapRequest: null };
}

/** Signs a zap request with the account if it can, else with a fresh throwaway key (never the call key). */
export async function signZapRequest(tmpl: EventTemplate, signAccount: ((t: EventTemplate) => Promise<Event>) | null): Promise<Event> {
  if (signAccount) {
    try {
      const ev = await signAccount({ ...tmpl, tags: tmpl.tags.map((t) => [...t]) });
      if (ev.kind === ZAP_REQUEST_KIND && verifyEvent({ ...ev }) && ev.content === tmpl.content) return ev;
    } catch {
      /* refused or not allowed: an anonymous zap instead */
    }
  }
  return finalizeEvent({ ...tmpl, tags: tmpl.tags.map((t) => [...t]) }, generateSecretKey());
}
