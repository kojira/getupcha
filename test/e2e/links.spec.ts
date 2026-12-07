import { expect, test, type Browser, type Page } from '@playwright/test';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { SIGNAL_KIND, deriveRoomKeys, encodeSecret, encryptSignal, formatRoomFragment, hostFingerprint, newRoomSecret, type RoomKeys } from '../../src/room';
import { startTestRelay, type TestRelay } from './relay';
import { openAdvanced, toStartStep } from './ui';

// Short (v2) links, the read-only room info before joining, and old (v1) links. Local relay only.
let relay: TestRelay;
test.beforeAll(async () => {
  relay = await startTestRelay({ requireAuth: true });
});
test.afterAll(async () => relay?.close());

async function openPage(browser: Browser, name: string, url = './', opts: { timeouts?: object; hostSession?: [string, string] } = {}): Promise<Page> {
  const ctx = await browser.newContext();
  await ctx.addInitScript(
    ([relayUrl, n, tm, hs]) => {
      localStorage.setItem('nostr-call:relays', relayUrl as string);
      localStorage.setItem('nostr-call:name', n as string);
      localStorage.setItem('nostr-call:ice', '[]');
      if (tm) localStorage.setItem('nostr-call:timeouts', tm as string);
      if (hs) sessionStorage.setItem((hs as string[])[0], (hs as string[])[1]);
    },
    [relay.url, name, opts.timeouts ? JSON.stringify(opts.timeouts) : '', opts.hostSession ?? null] as const,
  );
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
  await page.goto(url);
  if (!new URL(page.url()).hash) await toStartStep(page);
  return page;
}

/** A signed, room-encrypted host hello as the app sends it. */
function hostHello(keys: RoomKeys, sk: Uint8Array, extra: Record<string, unknown>) {
  const m = { v: 1, type: 'hello', from: getPublicKey(sk), role: 'host', speakers: [], listeners: 0, ts: Date.now(), ...extra };
  return finalizeEvent(
    { kind: SIGNAL_KIND, created_at: Math.floor(Date.now() / 1000), tags: [['t', keys.tag]], content: encryptSignal(keys.key, JSON.stringify(m)) },
    sk,
  );
}

/** Injects `make()` every 300 ms (the page may not have subscribed yet) until `done()` holds. */
async function injectUntil(make: () => unknown, done: () => Promise<void>) {
  const timer = setInterval(() => relay.inject(make()), 300);
  try {
    await done();
  } finally {
    clearInterval(timer);
  }
}

test('a v2 link shows the room name, mode and host before joining, and the join screen sends nothing', async ({ browser }) => {
  const host = await openPage(browser, 'Hana');
  await host.fill('#room-name', '金曜夜 <b>talk</b>');
  await openAdvanced(host);
  await host.check('#mode-named-everyone');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const invite = host.url();
  // Short: #<22-char secret>.<12-char fingerprint>, no pubkey, mode or name.
  const hash = new URL(invite).hash;
  expect(hash).toMatch(/^#[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{12}$/);
  expect(hash).toBe('#' + hash.slice(1, 23) + '.' + hostFingerprint(await host.evaluate(() => (window as any).__nostrCall.pubkey)));
  // The name is not in the link: the host keeps it in this tab (a reload stays host with it).
  await expect(host.locator('#room-title')).toHaveText('金曜夜 <b>talk</b>');

  const sue = await openPage(browser, 'Sue', invite);
  await expect(sue.locator('#room-peek-status')).toHaveText(/Connecting…|接続中…/);
  await expect(sue.locator('#room-title')).toHaveText('金曜夜 <b>talk</b>', { timeout: 20_000 });
  expect(await sue.locator('#room-title b').count()).toBe(0);
  await expect(sue.locator('#room-peek-status')).toBeHidden();
  await expect(sue.locator('#mode-info')).toHaveAttribute('data-mode', 'named-everyone');
  await expect(sue.locator('#room-host')).toHaveText(/Host: Hana|ホスト：Hana/);
  // Read-only: the host does not see Sue until she joins.
  await sue.waitForTimeout(1500);
  await expect(host.locator('#listener-count')).toHaveText(/0/);
  await sue.click('#settings-button');
  await expect(sue.locator('#peek-note')).toBeVisible();
  await sue.click('#settings-sheet-close');

  // Joining reuses what the join screen learned; the peek's subscription is closed.
  await sue.click('#go');
  await expect(sue.locator('#room-title')).toHaveText('金曜夜 <b>talk</b>');
  await expect(sue.locator('#mode-info')).toHaveAttribute('data-mode', 'named-everyone');
  expect(await sue.evaluate(() => (window as any).__roomPeek.closed)).toBe(true);
  await expect.poll(() => sue.evaluate(() => (window as any).__nostrCall.peerViews().map((p: any) => p.link + ':' + p.state)), { timeout: 30_000 }).toEqual([
    'feed:connected',
  ]);
  await expect(host.locator('#listener-count')).toHaveText(/1/, { timeout: 15_000 });
  await expect(sue.locator('#audience')).toContainText('Sue', { timeout: 15_000 });
});

test('the join screen publishes nothing; a forged host hello (wrong fingerprint) is ignored', async ({ browser }) => {
  const hostSk = generateSecretKey();
  const secret = newRoomSecret();
  const keys = await deriveRoomKeys(secret);
  const invite = './#' + formatRoomFragment({ v: 2, secret, hostFp: hostFingerprint(getPublicKey(hostSk)) });
  const before = relay.eventCount();
  const tom = await openPage(browser, 'Tom', invite, { timeouts: { hostGoneMs: 60_000 } });
  const mallory = generateSecretKey();
  await injectUntil(
    () => hostHello(keys, mallory, { mode: 'named-everyone', roomName: 'Fake room', profile: { name: 'Mallory' } }),
    async () => {
      await tom.waitForTimeout(2500);
    },
  );
  await expect(tom.locator('#room-title')).toHaveText(/^(GetupCha!|ゲラっちゃ！)$/);
  await expect(tom.locator('#room-peek-status')).toBeVisible();
  await expect(tom.locator('#room-host')).toBeHidden();
  await expect(tom.locator('body')).not.toContainText('Mallory');

  // The real host (its key matches the fingerprint) is shown.
  await injectUntil(
    () => hostHello(keys, hostSk, { mode: 'anonymous', roomName: 'Real room', profile: { name: 'Hana' } }),
    () => expect(tom.locator('#room-title')).toHaveText('Real room', { timeout: 10_000 }),
  );
  await expect(tom.locator('#mode-info')).toHaveAttribute('data-mode', 'anonymous');
  await expect(tom.locator('#room-host')).toHaveText(/Hana/);
  // Pinned: a later forged hello changes nothing.
  relay.inject(hostHello(keys, mallory, { mode: 'named-everyone', roomName: 'Fake again', profile: { name: 'Mallory' } }));
  await tom.waitForTimeout(800);
  await expect(tom.locator('#room-title')).toHaveText('Real room');
  // Nothing was published by the join screen (injected events are not counted).
  expect(relay.eventCount()).toBe(before);
});

test('a link with no host shows the ended state on the join screen; Keep waiting, then Back to top', async ({ browser }) => {
  const invite = './#' + formatRoomFragment({ v: 2, secret: newRoomSecret(), hostFp: hostFingerprint(getPublicKey(generateSecretKey())) });
  const max = await openPage(browser, 'Max', invite, { timeouts: { hostGoneMs: 2000 } });
  await expect(max.locator('#room-peek-status')).toBeVisible();
  await expect(max.locator('#host-ended')).toBeVisible({ timeout: 10_000 });
  await expect(max.locator('#host-ended-text')).toHaveText(/This broadcast has ended or hasn't started yet|この配信は終了したか、まだ始まっていません/);
  await expect(max.locator('#go')).toBeVisible();
  await max.click('#keep-waiting');
  await expect(max.locator('#host-ended')).toBeHidden();
  await expect(max.locator('#room-peek-status')).toBeVisible();
  await expect(max.locator('#host-ended')).toBeVisible({ timeout: 10_000 });
  await max.click('#back-to-top');
  await expect(max.locator('#start-cta')).toBeVisible();
  expect(new URL(max.url()).hash).toBe('');
});

test('an old (v1) link still works: info before joining, then the feed; an edited name loses to the hello', async ({ browser }) => {
  const hostSk = generateSecretKey();
  const hostPk = getPublicKey(hostSk);
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const v1 = formatRoomFragment({ v: 1, secret, hostPubkey: hostPk, mode: 'named-host', name: 'Old room' });
  expect(v1).toMatch(/^[A-Za-z0-9_-]{43}\.[0-9a-f]{64}\.m=n-h\.n=[A-Za-z0-9_-]+$/);
  expect(v1.startsWith(encodeSecret(secret))).toBe(true);
  // The host tab of an old room (its key saved in this session, as v1 did).
  const host = await openPage(browser, 'Olga', './#' + v1, { hostSession: ['nostr-call:host:' + hostPk, Buffer.from(hostSk).toString('hex')] });
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  expect(new URL(host.url()).hash).toBe('#' + v1);
  expect(await host.evaluate(() => (window as any).__nostrCall.pubkey)).toBe(hostPk);

  const forged = v1.replace(/\.n=[A-Za-z0-9_-]+$/, '.n=' + Buffer.from('Fake room').toString('base64url'));
  const pat = await openPage(browser, 'Pat', './#' + forged);
  // The join screen reads the host's hello: the signed name wins over the edited link.
  await expect(pat.locator('#room-title')).toHaveText('Old room', { timeout: 20_000 });
  await expect(pat.locator('#mode-info')).toHaveAttribute('data-mode', 'named-host');
  await pat.click('#go');
  await expect.poll(() => pat.evaluate(() => (window as any).__nostrCall.peerViews().map((p: any) => p.link + ':' + p.state)), { timeout: 30_000 }).toEqual([
    'feed:connected',
  ]);
  await expect(host.locator('#listener-count')).toHaveText(/1/, { timeout: 15_000 });
});
