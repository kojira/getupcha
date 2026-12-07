import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import type { Event } from 'nostr-tools/core';
import { startTestRelay, type TestRelay } from './relay';
import { fakeBolt11 } from '../support/bolt11';
import { sha256Hex } from '../../src/tips';
import { openAdvanced, toStartStep } from './ui';

// Lightning tips over a local relay only. The receiver's wallet provider is a
// page.route mock (no real LNURL server), WebLN is a fake `window.webln`, and
// the zap receipt (kind 9735) is signed by a test "zapper" key and injected
// into the local relay. No public relays, no real wallets.

let relay: TestRelay;
test.beforeAll(async () => {
  relay = await startTestRelay({ requireAuth: true });
});
test.afterAll(async () => {
  await relay?.close();
});

const zapperSk = generateSecretKey();
const ZAPPER = getPublicKey(zapperSk);
const METADATA = JSON.stringify([['text/plain', 'tips']]);

interface Wallet {
  /** zap requests (kind 9734) the callback was given, in order */
  zapRequests: Event[];
  /** every callback URL */
  callbacks: URL[];
}

/**
 * The mocked wallet provider at https://wallet.example: `zaps` (allowsNostr +
 * nostrPubkey) for `zappy`, plain LNURL-pay for `plain`, HTTP 500 for `broken`.
 */
async function mockWallet(ctx: BrowserContext, w: Wallet) {
  const cors = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
  await ctx.route('https://wallet.example/**', async (route) => {
    const u = new URL(route.request().url());
    const name = u.pathname.split('/').pop()!;
    if (u.pathname.startsWith('/.well-known/lnurlp/')) {
      if (name === 'broken') return route.fulfill({ status: 500, headers: cors, body: JSON.stringify({ status: 'ERROR', reason: 'wallet offline' }) });
      return route.fulfill({
        headers: cors,
        body: JSON.stringify({
          tag: 'payRequest',
          callback: `https://wallet.example/cb/${name}`,
          minSendable: 1000,
          maxSendable: 100_000_000,
          metadata: METADATA,
          commentAllowed: 100,
          ...(name === 'zappy' ? { allowsNostr: true, nostrPubkey: ZAPPER } : {}),
        }),
      });
    }
    if (u.pathname.startsWith('/cb/')) {
      w.callbacks.push(u);
      const msat = Number(u.searchParams.get('amount'));
      const nostr = u.searchParams.get('nostr');
      if (nostr) w.zapRequests.push(JSON.parse(nostr));
      return route.fulfill({ headers: cors, body: JSON.stringify({ pr: fakeBolt11(msat, sha256Hex(nostr ?? METADATA)), routes: [] }) });
    }
    return route.fulfill({ status: 404, headers: cors, body: '{}' });
  });
}

/** The zapper's receipt for a zap request, as the wallet provider would publish it to the request's relays. */
function receiptFor(req: Event): Event {
  const description = JSON.stringify(req);
  const msat = Number(req.tags.find((t) => t[0] === 'amount')![1]);
  const p = req.tags.find((t) => t[0] === 'p')![1];
  return finalizeEvent(
    {
      kind: 9735,
      created_at: Math.floor(Date.now() / 1000),
      content: '',
      tags: [['p', p], ['bolt11', fakeBolt11(msat, sha256Hex(description))], ['description', description]],
    },
    zapperSk,
  );
}

async function newContext(browser: Browser, name: string, w: Wallet): Promise<BrowserContext> {
  const ctx = await browser.newContext({ locale: 'en-US' });
  await ctx.addInitScript(
    ([relayUrl, n]) => {
      localStorage.setItem('nostr-call:relays', relayUrl);
      localStorage.setItem('nostr-call:name', n);
      localStorage.setItem('nostr-call:ice', '[]');
    },
    [relay.url, name],
  );
  // Nothing may reach the public network; the wallet provider is mocked below (later routes win).
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());
  await mockWallet(ctx, w);
  return ctx;
}

async function openPage(ctx: BrowserContext, name: string, url = './'): Promise<Page> {
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
  await page.goto(url);
  if (!new URL(page.url()).hash) await toStartStep(page);
  return page;
}

/** NIP-07 `window.nostr` signing with `sk` (emulates an extension). */
async function fakeNip07(ctx: BrowserContext, sk: Uint8Array) {
  await ctx.exposeBinding('__nip07sign', async (_src, tmpl: any) => finalizeEvent(tmpl, sk));
  await ctx.addInitScript((pk) => {
    (window as any).nostr = { getPublicKey: async () => pk, signEvent: (t: any) => (window as any).__nip07sign(t) };
  }, getPublicKey(sk));
}

/** A WebLN provider that "pays" by calling `onPay` in the test (here: the wallet provider publishes the receipt). */
async function fakeWebln(ctx: BrowserContext, onPay: (pr: string) => Promise<void>) {
  await ctx.exposeBinding('__weblnPay', async (_src, pr: string) => {
    await onPay(pr);
    return { preimage: '00'.repeat(32) };
  });
  await ctx.addInitScript(() => {
    (window as any).webln = { enable: async () => {}, sendPayment: (pr: string) => (window as any).__weblnPay(pr) };
  });
}

const tipLines = (page: Page) => page.locator('#chat-log li.tip');

test('zap: a Nostr host takes tips at its kind 0 lud16; a listener zaps with WebLN; the receipt on the room relay confirms it for everyone', async ({ browser }) => {
  const w: Wallet = { zapRequests: [], callbacks: [] };
  const hostAccount = generateSecretKey();
  const hostPk = getPublicKey(hostAccount);
  relay.inject(
    finalizeEvent({ kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [], content: JSON.stringify({ name: 'Hosty', lud16: 'zappy@wallet.example' }) }, hostAccount),
  );

  const hostCtx = await newContext(browser, 'Host', w);
  await fakeNip07(hostCtx, hostAccount);
  const host = await openPage(hostCtx, 'Host');
  await openAdvanced(host);
  await host.locator('#logins summary').click();
  await host.click('#login-nostr');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const invite = host.url();
  const secret = new URL(invite).hash.slice(1).split('.')[0];

  // Listeners first: no ⚡ while the host does not take tips (off by default).
  const aliceCtx = await newContext(browser, 'Alice', w);
  const aliceAccount = generateSecretKey();
  await fakeNip07(aliceCtx, aliceAccount);
  await fakeWebln(aliceCtx, async () => {
    // The wallet provider sees the payment and publishes the receipt to the relays named in the zap request.
    relay.inject(receiptFor(w.zapRequests.at(-1)!));
  });
  const alice = await openPage(aliceCtx, 'Alice', invite);
  await openAdvanced(alice);
  await alice.locator('#logins summary').click();
  await alice.click('#login-nostr');
  await alice.click('#go');
  const bobCtx = await newContext(browser, 'Bob', w);
  const bob = await openPage(bobCtx, 'Bob', invite);
  await bob.click('#go');
  await expect(bob.locator('#status')).toBeHidden({ timeout: 30_000 });
  await expect(alice.locator('#tip')).toBeHidden();
  await expect(host.locator('#tip')).toHaveAttribute('aria-label', 'Tips (Lightning)');

  // Host: turn tips on; the Nostr profile's lud16 is offered (from the room relay).
  await host.click('#tip');
  await expect(host.locator('#tip-source-profile')).toBeChecked({ timeout: 10_000 });
  await expect(host.locator('#tip-sheet')).toContainText('zappy@wallet.example');
  await host.check('#tip-accept');
  await expect(host.locator('#tip-mode')).toHaveAttribute('data-mode', 'zap');
  await host.click('#tip-sheet-close');

  // Alice sees ⚡ (from the host's signed hello), opens the sheet, taps 1000: WebLN pays at once.
  await expect(alice.locator('#tip')).toBeVisible({ timeout: 20_000 });
  await expect(alice.locator('#tip')).toHaveAttribute('aria-label', 'Send a tip (Lightning)');
  await alice.click('#tip');
  await expect(alice.locator('.tip-preset')).toHaveCount(4);
  await alice.fill('#tip-comment', 'great show');
  await alice.click('.tip-preset[data-sats="1000"]');

  // Everyone sees the confirmed, factual line; the host's total counts it.
  for (const p of [host, alice, bob]) {
    const line = tipLines(p).first();
    await expect(line).toBeVisible({ timeout: 20_000 });
    await expect(line).toHaveAttribute('data-status', 'confirmed');
    await expect(line).toContainText('sent 1,000 sats');
    await expect(line).toContainText('great show');
    await expect(line.locator('.tip-unconfirmed')).toHaveCount(0);
  }
  await expect(tipLines(host).first()).toContainText('⚡ Alice sent 1,000 sats');
  await expect(alice.locator('#tip-sheet')).toBeHidden();
  await host.click('#tip');
  await expect(host.locator('#tip-total')).toHaveAttribute('data-confirmed', '1000');
  await expect(host.locator('#tip-total')).toHaveAttribute('data-claimed', '0');

  // The zap request: signed by Alice's account, to the host's account, only the NIP-57 tags, no room data.
  const req = w.zapRequests[0];
  expect(req.kind).toBe(9734);
  expect(req.pubkey).toBe(getPublicKey(aliceAccount));
  expect(req.tags.map((t) => t[0])).toEqual(['relays', 'amount', 'lnurl', 'p']);
  expect(req.tags[0]).toEqual(['relays', relay.url]);
  expect(req.tags[3]).toEqual(['p', hostPk]);
  expect(req.content).toBe('great show');
  const sent = w.callbacks.map((u) => u.href).join('\n') + JSON.stringify(w.zapRequests);
  expect(sent).not.toContain(secret);
  expect(sent).not.toContain(invite);

  // A receipt repeated by another relay (same event) or a forged one (other key) adds nothing.
  relay.inject(receiptFor(req));
  const forged = finalizeEvent({ ...receiptFor(req), created_at: Math.floor(Date.now() / 1000) + 1 }, generateSecretKey());
  relay.inject(forged);
  await host.waitForTimeout(1000);
  await expect(tipLines(host)).toHaveCount(1);
  await expect(tipLines(bob)).toHaveCount(1);

  // Turning tips off hides ⚡ for listeners.
  await host.uncheck('#tip-accept');
  await expect(alice.locator('#tip')).toBeHidden({ timeout: 20_000 });
  for (const c of [hostCtx, aliceCtx, bobCtx]) await c.close();
});

test('LNURL-pay without nostr: a guest host types an address; a guest pays from the QR and the line is the payer\'s claim; errors show a toast', async ({ browser }) => {
  const w: Wallet = { zapRequests: [], callbacks: [] };
  const hostCtx = await newContext(browser, 'Host', w);
  const host = await openPage(hostCtx, 'Host');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const invite = host.url();

  // A broken wallet provider: clear error, tips stay off.
  await host.click('#tip');
  await expect(host.locator('#tip-source-profile')).toHaveCount(0);
  await host.fill('#tip-address', 'broken@wallet.example');
  await host.click('#tip-accept');
  await expect(host.locator('#toast')).toContainText('wallet offline');
  await expect(host.locator('#tip-mode')).toHaveAttribute('data-mode', 'off');
  // Not an address at all.
  await host.fill('#tip-address', 'not an address');
  await host.click('#tip-accept');
  await expect(host.locator('#toast')).toContainText('does not look right');
  await expect(host.locator('#tip-accept')).not.toBeChecked();
  // A plain LNURL-pay wallet.
  await host.fill('#tip-address', 'plain@wallet.example');
  await host.check('#tip-accept');
  await expect(host.locator('#tip-mode')).toHaveAttribute('data-mode', 'plain');
  await host.click('#tip-sheet-close');

  const guestCtx = await newContext(browser, 'Guest', w);
  await guestCtx.grantPermissions(['clipboard-read', 'clipboard-write']);
  const guest = await openPage(guestCtx, 'Guest', invite);
  await guest.click('#go');
  await expect(guest.locator('#tip')).toBeVisible({ timeout: 30_000 });
  await guest.click('#tip');
  await guest.fill('#tip-custom', '2100');
  await guest.fill('#tip-comment', 'hi');
  await guest.click('#tip-custom-send');

  // No WebLN: the invoice as a QR with copy and open-in-wallet.
  await expect(guest.locator('#tip-qr')).toBeVisible({ timeout: 10_000 });
  const pr = (await guest.locator('#tip-invoice').textContent())!;
  expect(pr).toMatch(/^lnbc21000n1/);
  await expect(guest.locator('#tip-open')).toHaveAttribute('href', `lightning:${pr}`);
  await guest.click('#tip-copy');
  await expect.poll(() => guest.evaluate(() => navigator.clipboard.readText())).toBe(pr);
  const cb = w.callbacks.at(-1)!;
  expect(cb.searchParams.get('comment')).toBe('hi');
  expect(cb.searchParams.get('nostr')).toBeNull();

  // "I paid": the line goes out as the payer's own claim (unconfirmed), and counts apart in the host's total.
  await guest.click('#tip-paid');
  for (const p of [host, guest]) {
    const line = tipLines(p).first();
    await expect(line).toBeVisible({ timeout: 20_000 });
    await expect(line).toHaveAttribute('data-status', 'claimed');
    await expect(line).toContainText('sent 2,100 sats');
    await expect(line.locator('.tip-unconfirmed')).toHaveText('unconfirmed');
  }
  await host.click('#tip');
  await expect(host.locator('#tip-total')).toHaveAttribute('data-claimed', '2100');
  await expect(host.locator('#tip-total')).toHaveAttribute('data-confirmed', '0');

  // A failing callback shows a toast on the payer's side and nothing in the chat.
  await guest.route('https://wallet.example/cb/**', (r) => r.abort());
  await guest.click('#tip');
  await guest.click('.tip-preset[data-sats="100"]');
  await expect(guest.locator('#toast')).toContainText('Could not reach the wallet provider');
  await expect(tipLines(guest)).toHaveCount(1);
  for (const c of [hostCtx, guestCtx]) await c.close();
});

test('anonymous zap: a guest host types a zap-capable address; a guest zaps from the QR with a throwaway key; the receipt confirms it', async ({ browser }) => {
  const w: Wallet = { zapRequests: [], callbacks: [] };
  const hostCtx = await newContext(browser, 'Host', w);
  const host = await openPage(hostCtx, 'Host');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const invite = host.url();
  const hostCallKey = await host.evaluate(() => (window as any).__nostrCall.pubkey);
  await host.click('#tip');
  await host.fill('#tip-address', 'zappy@wallet.example');
  await host.click('#tip-accept');
  await expect(host.locator('#tip-mode')).toHaveAttribute('data-mode', 'zap');
  await host.click('#tip-sheet-close');

  const guestCtx = await newContext(browser, 'Guest', w);
  const guest = await openPage(guestCtx, 'Guest', invite);
  await guest.click('#go');
  await expect(guest.locator('#tip')).toBeVisible({ timeout: 30_000 });
  const guestCallKey = await guest.evaluate(() => (window as any).__nostrCall.pubkey);
  await guest.click('#tip');
  await guest.click('.tip-preset[data-sats="500"]');
  await expect(guest.locator('#tip-qr')).toBeVisible({ timeout: 10_000 });
  // Waiting for the receipt: no "I paid" claim for zaps, and nothing in the chat yet.
  await expect(guest.locator('#tip-paid')).toHaveCount(0);
  await expect(tipLines(host)).toHaveCount(0);

  const req = w.zapRequests[0];
  // Signed by a throwaway key: neither an account nor the call key. Addressed to the host's call key (no account).
  expect(req.pubkey).not.toBe(guestCallKey);
  expect(req.tags.find((t) => t[0] === 'p')![1]).toBe(hostCallKey);
  expect(req.content).toBe('');
  // Some wallet pays the QR; the wallet provider publishes the receipt.
  relay.inject(receiptFor(req));
  for (const p of [host, guest]) {
    const line = tipLines(p).first();
    await expect(line).toHaveAttribute('data-status', 'confirmed', { timeout: 20_000 });
    await expect(line).toContainText('sent 500 sats');
  }
  await expect(guest.locator('#tip-sheet')).toBeHidden();
  for (const c of [hostCtx, guestCtx]) await c.close();
});
