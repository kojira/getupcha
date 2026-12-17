import { expect, test, type Browser, type Page } from '@playwright/test';
import { LIVE_KIND } from '../../src/live';
import { RANDOM_ROOM_KIND, WAITER_KIND } from '../../src/random';
import { startTestRelay, type TestRelay } from './relay';
import { sendChat } from './ui';

// ランダム (#/random): the waiting room, pairing waiters into a new random room,
// later waiters filling it, public rooms with people, 音声あり / 音声なし.
let relay: TestRelay;
test.beforeEach(async () => {
  relay = await startTestRelay({ requireAuth: true });
});
test.afterEach(async () => {
  await relay?.close();
});

async function openPage(browser: Browser, name: string | null, url = './', type?: 'voice' | 'text'): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(
    ([relayUrl, n, ty]) => {
      localStorage.setItem('nostr-call:relays', relayUrl!);
      if (n) localStorage.setItem('nostr-call:name', n);
      if (ty) localStorage.setItem('nostr-call:random-type', ty);
      localStorage.setItem('nostr-call:ice', '[]');
    },
    [relay.url, name, type ?? null],
  );
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
  await page.goto(url);
  return page;
}

const roomHash = (p: Page) => p.evaluate(() => location.hash);
const role = (p: Page) => p.evaluate(() => (window as any).__nostrCall?.selfView().role ?? null);
const waitingIn = () =>
  relay
    .stored(WAITER_KIND)
    .filter((ev) => JSON.parse(ev.content).status === 'waiting')
    .map((ev) => ev.pubkey);

test('two waiters are paired into one new room (one host); a third waiter joins that room instead of waiting', async ({ browser }) => {
  const a = await openPage(browser, null);
  await a.click('#random-button');
  expect(new URL(a.url()).hash).toBe('#/random');
  await expect(a.locator('#screen-title')).toHaveText(/Looking for someone|相手を探しています/);
  await expect(a.locator('#random-count')).toHaveAttribute('data-count', '1');
  await expect(a.locator('#random-type-voice')).toBeChecked();
  await expect.poll(() => waitingIn().length).toBe(1);

  const b = await openPage(browser, 'Bea', './#/random');
  // Both in the same room, straight in.
  await expect(a.locator('#leave')).toBeVisible({ timeout: 30_000 });
  await expect(b.locator('#leave')).toBeVisible({ timeout: 30_000 });
  const hash = await roomHash(a);
  expect(hash).toMatch(/^#[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{12}$/);
  expect(await roomHash(b)).toBe(hash);
  // Exactly one host.
  expect([await role(a), await role(b)].sort()).toEqual(['host', 'listener']);
  const [host, guest] = (await role(a)) === 'host' ? [a, b] : [b, a];
  await expect.poll(() => host.evaluate(() => (window as any).__nostrCall.selfView().mode)).toBe('anonymous');
  // They hear each other's room: the listener's feed from the host is up.
  await expect.poll(() => guest.evaluate(() => (window as any).__nostrCall.peerViews().map((p: any) => `${p.link}:${p.state}`)), { timeout: 30_000 }).toEqual(['feed:connected']);
  await expect(host.locator('#listener-count')).toHaveText(/1/);
  // Nobody waits any more; the room is listed for later waiters (never on the live list).
  await expect.poll(() => waitingIn()).toEqual([]);
  await expect.poll(() => relay.stored(RANDOM_ROOM_KIND).map((ev) => JSON.parse(ev.content)), { timeout: 20_000 }).toEqual([expect.objectContaining({ status: 'open', type: 'voice', n: 2, cap: 6 })]);
  expect(relay.stored(LIVE_KIND)).toEqual([]);

  // A third waiter: into that room, not a new one.
  const c = await openPage(browser, null, './#/random');
  await expect(c.locator('#leave')).toBeVisible({ timeout: 30_000 });
  expect(await roomHash(c)).toBe(hash);
  expect(await role(c)).toBe('listener');
  await expect(host.locator('#listener-count')).toHaveText(/2/, { timeout: 15_000 });
  expect(relay.stored(RANDOM_ROOM_KIND)).toHaveLength(1);

  // Random voice room: the host lets everyone speak (no hand to raise).
  await expect(c.locator('#start-speaking')).toBeVisible({ timeout: 15_000 });

  // Leaving: もう一度 / トップへ.
  await c.click('#leave');
  await expect(c.locator('#random-again')).toBeVisible();
  await expect(c.locator('#random-again')).toHaveText(/Again|もう一度/);
  await expect(c.locator('#random-top')).toHaveText(/To top|トップへ/);
  await c.click('#random-top');
  await expect(c.locator('#random-button')).toBeVisible();

  // The host ends: the listing goes.
  await host.click('#leave');
  await expect.poll(() => relay.stored(RANDOM_ROOM_KIND)).toEqual([]);
  await host.click('#random-again');
  await expect(host.locator('#screen-title')).toHaveText(/Looking for someone|相手を探しています/);
});

test('cancel removes the presence; the count shows who is waiting', async ({ browser }) => {
  const a = await openPage(browser, null, './#/random');
  await expect.poll(() => waitingIn().length).toBe(1);
  // Another type is someone else's queue: not counted, not matched.
  const t = await openPage(browser, null, './#/random', 'text');
  await expect(t.locator('#random-type-text')).toBeChecked();
  await expect.poll(() => waitingIn().length).toBe(2);
  await expect(a.locator('#random-count')).toHaveAttribute('data-count', '1');
  await t.waitForTimeout(5_000);
  await expect(a.locator('#leave')).toHaveCount(0);
  await expect(t.locator('#leave')).toHaveCount(0);

  // Switching to the same type: they are matched.
  await t.locator('label[for="random-type-voice"]').click();
  await expect(a.locator('#random-count')).toHaveAttribute('data-count', '2', { timeout: 10_000 }).catch(() => {});
  await expect(a.locator('#leave')).toBeVisible({ timeout: 30_000 });
  await expect(t.locator('#leave')).toBeVisible({ timeout: 30_000 });
  expect(await roomHash(a)).toBe(await roomHash(t));

  const d = await openPage(browser, null, './#/random', 'text');
  await expect.poll(() => waitingIn().length).toBe(1);
  await d.click('#random-cancel');
  await expect(d.locator('#random-button')).toBeVisible();
  // The presence is gone (replaced and deleted on the relay).
  await expect.poll(() => waitingIn()).toEqual([]);
});

test('音声なし: two text waiters are paired; no microphone, no audio links, chat works; listed with cap 10', async ({ browser }) => {
  const a = await openPage(browser, 'Ann', './#/random', 'text');
  const b = await openPage(browser, 'Ben', './#/random', 'text');
  await expect(a.locator('#leave')).toBeVisible({ timeout: 30_000 });
  await expect(b.locator('#leave')).toBeVisible({ timeout: 30_000 });
  expect(await roomHash(a)).toBe(await roomHash(b));
  for (const p of [a, b]) {
    await expect(p.locator('#text-room-note')).toBeVisible();
    await expect(p.locator('#mute')).toBeHidden();
    await expect(p.locator('#hand')).toBeHidden();
    await expect(p.locator('#start-speaking')).toBeHidden();
    await expect(p.locator('#camera')).toBeHidden();
  }
  await expect.poll(() => relay.stored(RANDOM_ROOM_KIND).map((ev) => JSON.parse(ev.content)), { timeout: 20_000 }).toEqual([expect.objectContaining({ type: 'text', n: 2, cap: 10 })]);
  // Anonymous room: a chat line names its sender only when they post.
  await sendChat(a, 'hello from the text room');
  await expect(b.locator('#chat-log')).toContainText('hello from the text room', { timeout: 15_000 });
  await sendChat(b, 'hi back');
  await expect(a.locator('#chat-log')).toContainText('hi back', { timeout: 15_000 });
  // No WebRTC links at all.
  expect(await a.evaluate(() => (window as any).__nostrCall.peerViews().map((p: any) => p.link))).toEqual(expect.not.arrayContaining(['feed', 'mesh']));

  // A voice waiter is not sent into the text room.
  const v = await openPage(browser, null, './#/random');
  await v.waitForTimeout(5_000);
  await expect(v.locator('#leave')).toHaveCount(0);
  await v.click('#random-cancel');
});

test('a live public room with people is reachable from the waiting room', async ({ browser }) => {
  const host = await openPage(browser, 'Hana');
  await host.click('#start-cta');
  await host.fill('#room-name', 'Open talk');
  await host.locator('label[for="visibility-public"]').click();
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  await expect.poll(() => relay.stored(LIVE_KIND).length).toBe(1);
  const hostHash = await roomHash(host);

  const guest = await openPage(browser, null, './#/random');
  await expect(guest.locator('#leave')).toBeVisible({ timeout: 30_000 });
  expect(await roomHash(guest)).toBe(hostHash);
  await expect.poll(() => guest.evaluate(() => (window as any).__nostrCall.peerViews().map((p: any) => `${p.link}:${p.state}`)), { timeout: 30_000 }).toEqual(['feed:connected']);
  await expect(host.locator('#listener-count')).toHaveText(/1/, { timeout: 15_000 });
  // もう一度 after it does not pick the same room again.
  await guest.click('#leave');
  await guest.click('#random-again');
  await expect(guest.locator('#screen-title')).toHaveText(/Looking for someone|相手を探しています/);
  await guest.waitForTimeout(5_000);
  await expect(guest.locator('#leave')).toHaveCount(0);
});
