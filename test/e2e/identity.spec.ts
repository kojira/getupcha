import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { npubEncode } from 'nostr-tools/nip19';
import { startTestRelay, type TestRelay } from './relay';

// Logins over a local relay only (it demands NIP-42 AUTH like n.kojira.io). No public relays.
// Nostr: a fake window.nostr (NIP-07) backed by a nostr-tools key.
// Bluesky: a stubbed account (no real PDS in CI) + page.route mocks for plc.directory, the PDS and the AppView.

let relay: TestRelay;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test.beforeAll(async () => {
  relay = await startTestRelay({ requireAuth: true });
});
test.afterAll(async () => {
  await relay?.close();
});

async function newContext(browser: Browser, name: string): Promise<BrowserContext> {
  const ctx = await browser.newContext();
  await ctx.addInitScript(
    ([relayUrl, n]) => {
      localStorage.setItem('nostr-call:relays', relayUrl);
      localStorage.setItem('nostr-call:name', n);
      localStorage.setItem('nostr-call:ice', '[]');
    },
    [relay.url, name],
  );
  // Nothing may reach the public network: fail any request that is not the local app (or a route mocked below).
  await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());
  // Account icons: a tiny local PNG instead of the image host.
  await ctx.route(/^https:\/\/(img|cdn)\.example\//, (r) => r.fulfill({ body: PNG, contentType: 'image/png' }));
  return ctx;
}

async function openPage(ctx: BrowserContext, name: string, url = './'): Promise<Page> {
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
  await page.goto(url);
  return page;
}

const links = (page: Page) =>
  page.evaluate(() => {
    const out: Record<string, string> = {};
    for (const p of (window as any).__nostrCall.peerViews()) if (p.link) out[p.profile.name] = `${p.link}:${p.state}`;
    return out;
  });

/** Installs a NIP-07 `window.nostr` that signs with `skHex` inside the page (emulates an extension). */
async function fakeNip07(ctx: BrowserContext, skHex: string) {
  await ctx.exposeBinding('__nip07sign', async (_src, tmpl: any) => finalizeEvent(tmpl, Uint8Array.from(Buffer.from(skHex, 'hex'))));
  await ctx.addInitScript((pk) => {
    (window as any).nostr = {
      getPublicKey: async () => pk,
      signEvent: (t: any) => (window as any).__nip07sign(t),
    };
  }, getPublicKey(Uint8Array.from(Buffer.from(skHex, 'hex'))));
}

test('Nostr (NIP-07): others see ✓, the npub and the kind 0 name/icon from the room relay', async ({ browser }) => {
  const accountSk = generateSecretKey();
  const accountPk = getPublicKey(accountSk);
  // The account's kind 0 lives on the (local) room relay only.
  relay.inject(
    finalizeEvent(
      { kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [], content: JSON.stringify({ name: 'nostr-alice', display_name: 'Alice N', picture: 'https://img.example/alice.png' }) },
      accountSk,
    ),
  );

  const hostCtx = await newContext(browser, 'Host');
  const host = await openPage(hostCtx, 'Host');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const invite = host.url();

  const aliceCtx = await newContext(browser, 'Typed');
  await fakeNip07(aliceCtx, Buffer.from(accountSk).toString('hex'));
  const alice = await openPage(aliceCtx, 'Typed', invite);
  // Guest is the default; logging in is optional.
  await expect(alice.locator('#join-guest')).toBeChecked();
  await alice.locator('#logins summary').click();
  await expect(alice.locator('#login-nostr')).toBeVisible();
  await alice.click('#login-nostr');
  await expect(alice.locator('#join-account')).toBeChecked();
  await expect(alice.locator('#identity')).toContainText(npubEncode(accountPk).slice(0, 10));
  await alice.click('#go');
  await expect(alice.locator('#identity-line')).toHaveAttribute('data-state', 'attached', { timeout: 15_000 });

  const bobCtx = await newContext(browser, 'Bob');
  const bob = await openPage(bobCtx, 'Bob', invite);
  await bob.click('#go');
  await expect.poll(() => links(bob), { timeout: 30_000 }).toEqual({ Host: 'feed:connected' });

  // Alice chats: the host and Bob see ✓ + short npub and the kind 0 display name.
  await expect.poll(() => links(alice), { timeout: 30_000 }).toEqual({ Host: 'feed:connected' });
  await alice.fill('#chat-input', 'hi from alice');
  await alice.click('#chat-send');
  const shortNpub = npubEncode(accountPk).slice(0, 10);
  for (const p of [host, bob]) {
    const line = p.locator('#chat-log li', { hasText: 'hi from alice' });
    await expect(line.locator('.verified')).toContainText('✓', { timeout: 15_000 });
    await expect(line.locator('.verified')).toContainText(shortNpub);
    await expect(line.locator('.chat-name')).toContainText('Alice N');
  }
  // The host's peer list has the verified profile (named-host room: the host only).
  await expect
    .poll(() => host.evaluate((pk) => (window as any).__nostrCall.peerViews().find((p: any) => p.profile.verified)?.profile, accountPk), { timeout: 15_000 })
    .toMatchObject({ name: 'Alice N', verified: true, source: 'nostr', iconUrl: 'https://img.example/alice.png' });

  // Raise hand: the host's hands list shows ✓; after approve, the stage tile shows ✓ and the icon with no-referrer.
  await alice.click('#hand');
  const hand = host.locator('#hands li', { hasText: 'Alice N' });
  await expect(hand.locator('.verified')).toContainText(shortNpub, { timeout: 15_000 });
  await hand.locator('.approve').click();
  await alice.click('#start-speaking');
  const alicePk = await alice.evaluate(() => (window as any).__nostrCall.pubkey);
  const tile = host.locator(`.tile[data-pubkey="${alicePk}"]`);
  await expect(tile.locator('.verified')).toContainText(shortNpub, { timeout: 20_000 });
  const img = tile.locator('img.avatar-img');
  await expect(img).toHaveAttribute('src', 'https://img.example/alice.png');
  await expect(img).toHaveAttribute('referrerpolicy', 'no-referrer');
  // Alice's own tile shows her account icon and ✓ too (her own proof, checked locally).
  const own = alice.locator('#local-tile');
  await expect(own.locator('img.avatar-img')).toHaveAttribute('src', 'https://img.example/alice.png', { timeout: 15_000 });
  await expect(own.locator('.verified')).toContainText(shortNpub);
  // Bob (listener) sees Alice on stage with ✓ too (speakers' hellos are public).
  await expect(bob.locator(`.tile[data-pubkey="${alicePk}"] .verified`)).toContainText(shortNpub, { timeout: 20_000 });

  // A guest has no ✓, and a self-asserted `verified` in a profile is ignored.
  await bob.fill('#chat-input', 'guest here');
  await bob.click('#chat-send');
  await expect(host.locator('#chat-log li', { hasText: 'guest here' })).toBeVisible({ timeout: 15_000 });
  await expect(host.locator('#chat-log li', { hasText: 'guest here' }).locator('.verified')).toHaveCount(0);

  // Log out: the next room is joined as a guest.
  await alice.click('#leave');
  await alice.click('text=/Back to start|最初に戻る/');
  await expect(alice.locator('#join-account')).toBeChecked();
  await alice.click('#logout');
  await expect(alice.locator('#join-account')).toHaveCount(0);
  await expect(alice.locator('#join-guest')).toBeChecked();
});

test('Nostr: no kind 0 on the room relays → ✓ with the short npub and the typed name', async ({ browser }) => {
  const accountSk = generateSecretKey();
  const hostCtx = await newContext(browser, 'Hal');
  const host = await openPage(hostCtx, 'Hal');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const ctx = await newContext(browser, 'Typed Name');
  await fakeNip07(ctx, Buffer.from(accountSk).toString('hex'));
  const p = await openPage(ctx, 'Typed Name', host.url());
  await p.locator('#logins summary').click();
  await p.click('#login-nostr');
  await p.click('#go');
  await expect.poll(() => links(p), { timeout: 30_000 }).toEqual({ Hal: 'feed:connected' });
  await p.fill('#chat-input', 'no profile');
  await p.click('#chat-send');
  const line = host.locator('#chat-log li', { hasText: 'no profile' });
  await expect(line.locator('.verified')).toContainText(npubEncode(getPublicKey(accountSk)).slice(0, 10), { timeout: 15_000 });
  await expect(line.locator('.chat-name')).toContainText('Typed Name');
});

test('anonymous room: the account is revealed only with the first chat', async ({ browser }) => {
  const accountSk = generateSecretKey();
  const hostCtx = await newContext(browser, 'Ann');
  const host = await openPage(hostCtx, 'Ann');
  await host.check('#mode-anonymous');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const ctx = await newContext(browser, 'Quiet');
  await fakeNip07(ctx, Buffer.from(accountSk).toString('hex'));
  const p = await openPage(ctx, 'Quiet', host.url());
  await p.locator('#logins summary').click();
  await p.click('#login-nostr');
  await p.click('#go');
  await expect.poll(() => links(p), { timeout: 30_000 }).toEqual({ Ann: 'feed:connected' });
  await expect(host.locator('#audience')).toHaveText(/1 anonymous listener|匿名のリスナー 1 人/, { timeout: 15_000 });
  // Several hellos later the host still knows neither the name nor the account.
  await host.waitForTimeout(11_000);
  const known = () => host.evaluate(() => (window as any).__nostrCall.peerViews().filter((x: any) => x.named || x.profile.verified).length);
  expect(await known()).toBe(0);
  await expect(host.locator('body')).not.toContainText('Quiet');
  await expect(host.locator('.verified')).toHaveCount(0);
  // First chat: name and ✓ arrive together.
  await p.fill('#chat-input', 'now you know me');
  await p.click('#chat-send');
  await expect(host.locator('#chat-log li', { hasText: 'now you know me' }).locator('.verified')).toBeVisible({ timeout: 15_000 });
  await expect.poll(known, { timeout: 15_000 }).toBe(1);
});

test('Bluesky (stubbed OAuth, mocked plc/PDS/AppView): others see ✓ + handle, the record is blinded and deleted on leave', async ({ browser }) => {
  const did = 'did:plc:abcdefghijklmnopqrstuvwx';
  const pds = 'https://pds.example';
  /** The fake repo: what the stubbed account writes and the mocked PDS serves. */
  const records = new Map<string, any>();
  const hostCtx = await newContext(browser, 'Host');
  const host = await openPage(hostCtx, 'Host');
  await host.check('#mode-anonymous');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const invite = host.url();

  const fetchLog: string[] = [];
  const mockBluesky = async (ctx: BrowserContext) => {
    await ctx.route('https://plc.directory/**', (r) => {
      fetchLog.push(r.request().url());
      return r.fulfill({
        json: { id: did, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: pds }] },
        headers: { 'access-control-allow-origin': '*' },
      });
    });
    await ctx.route(`${pds}/xrpc/com.atproto.repo.getRecord?**`, (r) => {
      fetchLog.push(r.request().url());
      const q = new URL(r.request().url()).searchParams;
      const rec = records.get(q.get('rkey')!);
      if (!rec) return r.fulfill({ status: 400, json: { error: 'RecordNotFound' }, headers: { 'access-control-allow-origin': '*' } });
      return r.fulfill({ json: rec, headers: { 'access-control-allow-origin': '*' } });
    });
    await ctx.route('https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?**', (r) => {
      fetchLog.push(r.request().url());
      return r.fulfill({ json: { did, handle: 'alice.test', displayName: 'Alice Sky', avatar: 'https://cdn.example/a.jpg' }, headers: { 'access-control-allow-origin': '*' } });
    });
  };
  await mockBluesky(hostCtx);

  const aliceCtx = await newContext(browser, 'Typed');
  await mockBluesky(aliceCtx);
  // Stub the OAuth account: writes go to the fake repo through exposed bindings.
  await aliceCtx.exposeBinding('__bskyPut', (_s, collection: string, rkey: string, record: any) => {
    const uri = `at://${did}/${collection}/${rkey}`;
    records.set(rkey, { uri, cid: 'bafyreistub1', value: record });
    return { uri, cid: 'bafyreistub1' };
  });
  await aliceCtx.exposeBinding('__bskyDelete', (_s, _c: string, rkey: string) => {
    records.delete(rkey);
  });
  await aliceCtx.addInitScript((d) => {
    (window as any).__getupchaBlueskyStub = {
      did: d,
      putRecord: (c: string, k: string, r: any) => (window as any).__bskyPut(c, k, r),
      deleteRecord: (c: string, k: string) => (window as any).__bskyDelete(c, k),
      listRecords: async () => [],
      signOut: async () => {},
    };
  }, did);
  const alice = await openPage(aliceCtx, 'Typed', invite);
  await alice.locator('#logins summary').click();
  await alice.fill('#bsky-handle', 'alice.test');
  await alice.click('#login-bluesky');
  await expect(alice.locator('#join-account')).toBeChecked();
  await expect(alice.locator('#identity')).toContainText('@alice.test');
  await expect(alice.locator('#identity')).toContainText(/non-identifying record|個人を特定しない/);
  await alice.click('#go');
  await expect.poll(() => links(alice), { timeout: 30_000 }).toEqual({ Host: 'feed:connected' });
  // Anonymous room: nothing written before the first chat/raise.
  await alice.waitForTimeout(1500);
  expect(records.size).toBe(0);

  await alice.fill('#chat-input', 'sky hello');
  await alice.click('#chat-send');
  await expect.poll(() => records.size, { timeout: 10_000 }).toBe(1);
  const [rkey, rec] = [...records.entries()][0];
  // The public record is blinded: no call key, no relay tag in it.
  const alicePk = await alice.evaluate(() => (window as any).__nostrCall.pubkey);
  expect(JSON.stringify(rec)).not.toContain(alicePk);
  expect(rec.value).toMatchObject({ $type: 'io.github.kojira.getupcha.binding', key: expect.stringMatching(/^[0-9a-f]{64}$/), room: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(rkey).toBe(rec.value.key.slice(0, 16));

  // The chat line came before the record existed; a later message (hello) carries the proof. Chat again to see ✓ on a line.
  await expect(alice.locator('#identity-line')).toHaveAttribute('data-state', 'attached', { timeout: 10_000 });
  await alice.fill('#chat-input', 'sky again');
  await alice.click('#chat-send');
  const line = host.locator('#chat-log li', { hasText: 'sky again' });
  await expect(line.locator('.verified')).toContainText('alice.test', { timeout: 15_000 });
  await expect(line.locator('.chat-name')).toContainText('Alice Sky');
  // The earlier line got ✓ as well once the proof was checked.
  await expect(host.locator('#chat-log li', { hasText: 'sky hello' }).locator('.verified')).toContainText('alice.test');
  expect(fetchLog.some((u) => u.startsWith('https://plc.directory/'))).toBe(true);
  expect(fetchLog.some((u) => u.startsWith(pds))).toBe(true);
  expect(fetchLog.some((u) => u.startsWith('https://public.api.bsky.app/'))).toBe(true);
  // The room secret never goes to those hosts.
  const secret = new URL(invite).hash.slice(1).split('.')[0];
  for (const u of fetchLog) expect(u).not.toContain(secret);

  // Leave: the record is deleted (best effort).
  await alice.click('#leave');
  await expect.poll(() => records.size, { timeout: 10_000 }).toBe(0);
});

test('Bluesky OAuth return: the room link survives the redirect and is not sent to the provider', async ({ browser }) => {
  const ctx = await newContext(browser, 'Ret');
  const page = await openPage(ctx, 'Ret');
  await page.click('#go');
  await expect(page.locator('#leave')).toBeVisible();
  const invite = page.url();
  const hash = new URL(invite).hash;
  // Simulate the state just before signIn() leaves the page, then the provider's redirect back.
  const p2 = await ctx.newPage();
  await p2.goto('./');
  await p2.evaluate((h) => sessionStorage.setItem('getupcha:oauth-return', h), hash);
  const requests: string[] = [];
  p2.on('request', (r) => requests.push(r.url()));
  // The provider redirects back with a full page load (leave the page first so this is not a same-document hash change).
  await p2.goto('about:blank');
  await p2.goto(new URL('./#state=abc&iss=https%3A%2F%2Fbsky.social&code=xyz', invite).href);
  // The login cannot complete here (no real provider), but the room link must come back.
  await expect.poll(() => p2.evaluate(() => location.hash), { timeout: 15_000 }).toBe(hash);
  await expect(p2.locator('#go')).toHaveText(/Join and listen|参加して聴く/);
  for (const u of requests) expect(u).not.toContain(hash.slice(1, 20));
});
