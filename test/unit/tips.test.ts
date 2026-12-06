import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { Event } from 'nostr-tools/core';
import {
  TipError,
  ZAP_RECEIPT_KIND,
  ZAP_REQUEST_KIND,
  cleanLightningAddress,
  decodeBolt11,
  fetchInvoice,
  fetchPayParams,
  invoiceUrl,
  lnurlPayUrl,
  lnurlToUrl,
  parseTipClaim,
  parseTipTarget,
  prepareTip,
  profileLightning,
  sha256Hex,
  signZapRequest,
  urlToLnurl,
  validateZapReceipt,
  zapRequestTemplate,
} from '../../src/tips';
import { parseSignal, profilePlacement } from '../../src/signal';
import { fakeBolt11 } from '../support/bolt11';

const hex = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
const ADDR = 'tipjar@wallet.example';
const ROOM_RELAYS = ['wss://relay-a.example', 'wss://relay-b.example'];

describe('Lightning addresses and LNURL', () => {
  it('cleans addresses and turns them into the LUD-16 endpoint', () => {
    expect(cleanLightningAddress(' TipJar@Wallet.Example ')).toBe(ADDR);
    expect(cleanLightningAddress('lightning:tipjar@wallet.example')).toBe(ADDR);
    for (const bad of ['', 'tipjar', '@wallet.example', 'a@b', 'a b@wallet.example', 'x@localhost', 42, null]) expect(cleanLightningAddress(bad)).toBeNull();
    expect(lnurlPayUrl(ADDR)).toBe('https://wallet.example/.well-known/lnurlp/tipjar');
  });

  it('round-trips a bech32 LNURL (LUD-06), https only', () => {
    const url = 'https://wallet.example/lnurlp/abc?x=1';
    const l = urlToLnurl(url);
    expect(l.startsWith('lnurl1')).toBe(true);
    expect(lnurlToUrl(l)).toBe(url);
    expect(lnurlPayUrl(l)).toBe(url);
    expect(cleanLightningAddress(l.toUpperCase())).toBe(l);
    expect(lnurlToUrl(urlToLnurl('http://wallet.example/p'))).toBeNull();
  });

  it('reads lud16 (then lud06) only from a signed kind 0 of that pubkey', () => {
    const sk = generateSecretKey();
    const pk = getPublicKey(sk);
    const k0 = (content: object) => finalizeEvent({ kind: 0, created_at: 1, tags: [], content: JSON.stringify(content) }, sk);
    expect(profileLightning(k0({ lud16: ADDR, lud06: urlToLnurl('https://other.example/x') }), pk)).toBe(ADDR);
    expect(profileLightning(k0({ lud06: urlToLnurl('https://other.example/x') }), pk)).toMatch(/^lnurl1/);
    expect(profileLightning(k0({ name: 'no wallet' }), pk)).toBeNull();
    expect(profileLightning(k0({ lud16: ADDR }), hex(1))).toBeNull();
    const forged = { ...k0({ lud16: ADDR }), content: JSON.stringify({ lud16: 'thief@evil.example' }) } as Event;
    expect(profileLightning(forged, pk)).toBeNull();
  });
});

describe('BOLT 11 (amount and description hash)', () => {
  it('decodes the BOLT 11 spec example with a description hash', () => {
    // "Please send $30 for coffee beans to the same peer… using description hash", from the BOLT 11 spec.
    const pr =
      'lnbc20m1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqhp58yjmdan79s6qqdhdzgynm4zwqd5d7xmw5fk98klysy043l2ahrqs9qrsgq7ea976txfraylvgzuxs8kgcw23ezlrszfnh8r6qtfpr6cxga50aj6txm9rxrydzd06dfeawfk6swupvz4erwnyutnjq7x39ymw6j38gp7ynn44';
    const desc =
      'One piece of chocolate cake, one icecream cone, one pickle, one slice of swiss cheese, one slice of salami, one lollypop, one piece of cherry pie, one sausage, one cupcake, and one slice of watermelon';
    expect(decodeBolt11(pr)).toEqual({ msat: 2_000_000_000, descriptionHash: sha256Hex(desc) });
    expect(decodeBolt11(`LIGHTNING:${pr.toUpperCase()}`)?.msat).toBe(2_000_000_000);
  });

  it('decodes amounts in every unit and finds the h tag', () => {
    const h = sha256Hex('desc');
    for (const msat of [1000, 100_000, 1_000_000, 5_000_000, 123_000]) {
      const inv = decodeBolt11(fakeBolt11(msat, h));
      expect(inv).toEqual({ msat, descriptionHash: h });
    }
    expect(decodeBolt11('lntb10n1xyz')).toBeNull();
    expect(decodeBolt11('not an invoice')).toBeNull();
    // Testnet invoices are not accepted.
    const tb = fakeBolt11(1000, h).replace(/^lnbc/, 'lntb');
    expect(decodeBolt11(tb)).toBeNull();
  });
});

describe('zap requests (NIP-57)', () => {
  it('has only the tags NIP-57 needs and no room data', () => {
    const tmpl = zapRequestTemplate({ p: hex(2), msat: 21_000, relays: ROOM_RELAYS, ln: ADDR, comment: 'nice', nowSec: 1000 });
    expect(tmpl.kind).toBe(ZAP_REQUEST_KIND);
    expect(tmpl.content).toBe('nice');
    expect(tmpl.tags.map((t) => t[0])).toEqual(['relays', 'amount', 'lnurl', 'p']);
    expect(tmpl.tags[0]).toEqual(['relays', ...ROOM_RELAYS]);
    expect(tmpl.tags[1]).toEqual(['amount', '21000']);
    expect(lnurlToUrl(tmpl.tags[2][1])).toBe('https://wallet.example/.well-known/lnurlp/tipjar');
    expect(tmpl.tags[3]).toEqual(['p', hex(2)]);
    expect(JSON.stringify(tmpl)).not.toMatch(/#|getupcha|room|secret/i);
  });

  it('signs with the account, or a throwaway key when there is none or it refuses', async () => {
    const tmpl = zapRequestTemplate({ p: hex(2), msat: 1000, relays: ROOM_RELAYS, ln: ADDR });
    const account = generateSecretKey();
    const byAccount = await signZapRequest(tmpl, async (t) => finalizeEvent(t, account));
    expect(byAccount.pubkey).toBe(getPublicKey(account));
    const anon1 = await signZapRequest(tmpl, null);
    const anon2 = await signZapRequest(tmpl, async () => {
      throw new Error('user refused');
    });
    expect(anon1.pubkey).not.toBe(getPublicKey(account));
    expect(anon2.pubkey).not.toBe(anon1.pubkey);
  });
});

/** A mocked wallet provider: LNURL-pay endpoint + callback; zaps when `zapper` is set. */
function wallet(o: { zapper?: string; min?: number; max?: number; lie?: 'amount' | 'hash'; status?: number } = {}) {
  const metadata = JSON.stringify([['text/plain', 'tips']]);
  const calls: string[] = [];
  const fetchFn = vi.fn(async (url: string) => {
    calls.push(url);
    const u = new URL(url);
    if (u.pathname === '/.well-known/lnurlp/tipjar') {
      if (o.status) return new Response('nope', { status: o.status });
      return Response.json({
        tag: 'payRequest',
        callback: 'https://wallet.example/cb',
        minSendable: o.min ?? 1000,
        maxSendable: o.max ?? 100_000_000,
        metadata,
        commentAllowed: 50,
        ...(o.zapper ? { allowsNostr: true, nostrPubkey: o.zapper } : {}),
      });
    }
    if (u.pathname === '/cb') {
      const msat = Number(u.searchParams.get('amount'));
      const nostr = u.searchParams.get('nostr');
      const desc = nostr ?? metadata;
      const pr = fakeBolt11(o.lie === 'amount' ? msat + 1000 : msat, sha256Hex(o.lie === 'hash' ? 'other' : desc));
      return Response.json({ pr, routes: [] });
    }
    return new Response('not found', { status: 404 });
  });
  return { fetchFn, calls, metadata };
}

describe('LNURL-pay invoices', () => {
  it('plain LNURL-pay: the comment goes in the callback, the invoice hash is the metadata hash', async () => {
    const w = wallet();
    const tip = await prepareTip({ target: { ln: ADDR, p: hex(3) }, sats: 500, comment: 'hello', relays: ROOM_RELAYS, fetch: w.fetchFn });
    expect(tip.zapRequest).toBeNull();
    expect(tip.msat).toBe(500_000);
    expect(decodeBolt11(tip.pr)).toEqual({ msat: 500_000, descriptionHash: sha256Hex(w.metadata) });
    const cb = new URL(w.calls[1]);
    expect(cb.searchParams.get('amount')).toBe('500000');
    expect(cb.searchParams.get('comment')).toBe('hello');
    expect(cb.searchParams.get('nostr')).toBeNull();
  });

  it('zap: only when the server does nostr with the zapper the host announced; the invoice hash is the zap request hash', async () => {
    const zapperSk = generateSecretKey();
    const zapper = getPublicKey(zapperSk);
    const w = wallet({ zapper });
    const tip = await prepareTip({ target: { ln: ADDR, p: hex(3), zapper }, sats: 1000, comment: 'gg', relays: ROOM_RELAYS, fetch: w.fetchFn });
    expect(tip.zapRequest).not.toBeNull();
    const cb = new URL(w.calls[1]);
    expect(JSON.parse(cb.searchParams.get('nostr')!).id).toBe(tip.zapRequest!.id);
    expect(cb.searchParams.get('comment')).toBeNull();
    expect(cb.searchParams.get('lnurl')).toMatch(/^lnurl1/);
    expect(decodeBolt11(tip.pr)!.descriptionHash).toBe(sha256Hex(JSON.stringify(tip.zapRequest)));
    // A server whose key is not the announced zapper: plain LNURL-pay (no receipt would be believed anyway).
    const plain = await prepareTip({ target: { ln: ADDR, p: hex(3), zapper: hex(9) }, sats: 1000, relays: ROOM_RELAYS, fetch: wallet({ zapper }).fetchFn });
    expect(plain.zapRequest).toBeNull();
  });

  it('refuses invoices that do not match, amounts out of range, and reports network/server errors', async () => {
    const target = { ln: ADDR, p: hex(3) };
    const kind = async (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof TipError ? e.kind : 'other'));
    expect(await kind(prepareTip({ target, sats: 100, relays: [], fetch: wallet({ lie: 'amount' }).fetchFn }))).toBe('invoice');
    expect(await kind(prepareTip({ target, sats: 100, relays: [], fetch: wallet({ lie: 'hash' }).fetchFn }))).toBe('invoice');
    expect(await kind(prepareTip({ target, sats: 100, relays: [], fetch: wallet({ min: 200_000 }).fetchFn }))).toBe('amount');
    expect(await kind(prepareTip({ target, sats: 0, relays: [], fetch: wallet().fetchFn }))).toBe('amount');
    expect(await kind(prepareTip({ target, sats: 100, relays: [], fetch: wallet({ status: 500 }).fetchFn }))).toBe('server');
    const offline = async () => {
      throw new TypeError('Failed to fetch');
    };
    expect(await kind(fetchPayParams(ADDR, offline))).toBe('network');
    expect(await kind(fetchPayParams('nonsense', offline))).toBe('address');
    const refused = async () => Response.json({ status: 'ERROR', reason: 'user not found' }, { status: 404 });
    await expect(fetchPayParams(ADDR, refused)).rejects.toThrow('user not found');
  });

  it('builds the callback URL without dropping its own query', () => {
    const params = { callback: 'https://wallet.example/cb?id=7', minMsat: 1, maxMsat: 1e9, metadata: '[]', commentAllowed: 3, nostrPubkey: null };
    const u = new URL(invoiceUrl(params, 2000, { comment: 'abcdef' }));
    expect(u.searchParams.get('id')).toBe('7');
    expect(u.searchParams.get('comment')).toBe('abc');
    void fetchInvoice;
  });
});

describe('zap receipts (NIP-57 appendix F)', () => {
  const zapperSk = generateSecretKey();
  const zapper = getPublicKey(zapperSk);
  const p = hex(4);
  const request = (msat: number, to = p) => finalizeEvent(zapRequestTemplate({ p: to, msat, relays: ROOM_RELAYS, ln: ADDR }), generateSecretKey());
  const receipt = (req: Event, o: { msat?: number; sk?: Uint8Array; desc?: string; p?: string } = {}) => {
    const description = o.desc ?? JSON.stringify(req);
    return finalizeEvent(
      {
        kind: ZAP_RECEIPT_KIND,
        created_at: 1000,
        content: '',
        tags: [['p', o.p ?? p], ['bolt11', fakeBolt11(o.msat ?? Number(req.tags.find((t) => t[0] === 'amount')![1]), sha256Hex(description))], ['description', description]],
      },
      o.sk ?? zapperSk,
    );
  };

  it('accepts a receipt signed by the zapper whose invoice matches the request', () => {
    const req = request(21_000);
    expect(validateZapReceipt(receipt(req), { zapper, p })).toEqual({ requestId: req.id, msat: 21_000, sender: req.pubkey });
  });

  it('rejects a wrong signer, amount, description hash, recipient or a tampered request', () => {
    const req = request(21_000);
    expect(validateZapReceipt(receipt(req, { sk: generateSecretKey() }), { zapper, p })).toBeNull();
    expect(validateZapReceipt(receipt(req, { msat: 22_000 }), { zapper, p })).toBeNull();
    expect(validateZapReceipt(receipt(req, { p: hex(5) }), { zapper, p })).toBeNull();
    expect(validateZapReceipt(receipt(request(21_000, hex(5))), { zapper, p })).toBeNull();
    const tampered = JSON.stringify({ ...req, content: 'changed' });
    expect(validateZapReceipt(receipt(req, { desc: tampered }), { zapper, p })).toBeNull();
    // The bolt11's description hash must be of the description tag itself.
    const good = receipt(req);
    const swapped = finalizeEvent({ ...good, tags: good.tags.map((t) => (t[0] === 'description' ? ['description', JSON.stringify(request(21_000))] : t)) }, zapperSk);
    expect(validateZapReceipt(swapped, { zapper, p })).toBeNull();
    expect(validateZapReceipt({ ...good, kind: 1 } as Event, { zapper, p })).toBeNull();
  });
});

describe('tip messages', () => {
  it('validates the host target and the tip claim', () => {
    expect(parseTipTarget({ ln: ADDR, p: hex(1), zapper: hex(2) })).toEqual({ ln: ADDR, p: hex(1), zapper: hex(2) });
    expect(parseTipTarget({ ln: ADDR, p: hex(1) })).toEqual({ ln: ADDR, p: hex(1) });
    expect(parseTipTarget({ ln: 'nope', p: hex(1) })).toBeNull();
    expect(parseTipTarget({ ln: ADDR, p: 'x' })).toBeNull();
    expect(parseTipTarget({ ln: ADDR, p: hex(1), zapper: 'x' })).toBeNull();
    expect(parseTipClaim({ sats: 1000, zap: hex(3), comment: ' hi\n ' })).toEqual({ sats: 1000, zap: hex(3), comment: 'hi' });
    for (const bad of [{ sats: 0 }, { sats: 1.5 }, { sats: 1e12 }, { sats: 10, zap: 'x' }, null]) expect(parseTipClaim(bad)).toBeNull();
  });

  it('a tip message must name its sender; tipTo is only read from a hello', () => {
    const from = hex(6);
    const base = { v: 1, from, ts: 1 };
    expect(parseSignal(JSON.stringify({ ...base, type: 'tip', tip: { sats: 100 } }), from)).toBeNull();
    expect(parseSignal(JSON.stringify({ ...base, type: 'tip', profile: { name: 'A' }, tip: { sats: 100 } }), from)?.tip).toEqual({ sats: 100 });
    expect(parseSignal(JSON.stringify({ ...base, type: 'tip', profile: { name: 'A' }, tip: { sats: -1 } }), from)).toBeNull();
    const hello = parseSignal(JSON.stringify({ ...base, type: 'hello', role: 'host', tipTo: { ln: ADDR, p: hex(1) } }), from);
    expect(hello?.tipTo).toEqual({ ln: ADDR, p: hex(1) });
    expect(parseSignal(JSON.stringify({ ...base, type: 'hello', role: 'host', tipTo: null }), from)?.tipTo).toBeNull();
    expect(parseSignal(JSON.stringify({ ...base, type: 'hello', role: 'host', tipTo: { ln: 'bad' } }), from)?.tipTo).toBeUndefined();
    expect(parseSignal(JSON.stringify({ ...base, type: 'chat', text: 'x', profile: { name: 'A' }, tipTo: { ln: ADDR, p: hex(1) } }), from)?.tipTo).toBeUndefined();
    expect(profilePlacement('anonymous', 'listener', 'tip', false)).toBe('clear');
  });
});
