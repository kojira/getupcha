import { expect, test, type Browser, type Page } from '@playwright/test';
import { LIVE_KIND } from '../../src/live';
import { RANDOM_ROOM_KIND, WAITER_KIND } from '../../src/random';
import { startTestRelay, type TestRelay } from './relay';
import { sendChat } from './ui';

// ランダム: the top entry, the chooser (#/random), the four waiting rooms
// (#/random/voice|text|voice1|text1), the peer rooms they make (equal members,
// hidden coordinator) and 配信中の部屋にランダムに入る (#/random/live).
let relay: TestRelay;
test.beforeEach(async () => {
  relay = await startTestRelay({ requireAuth: true });
});
test.afterEach(async () => {
  await relay?.close();
});

async function openPage(browser: Browser, name: string | null, url = './'): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(
    ([relayUrl, n]) => {
      localStorage.setItem('nostr-call:relays', relayUrl!);
      if (n) localStorage.setItem('nostr-call:name', n);
      localStorage.setItem('nostr-call:ice', '[]');
    },
    [relay.url, name],
  );
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
  await page.goto(url);
  return page;
}

const roomHash = (p: Page) => p.evaluate(() => location.hash);
const inPeerRoom = (p: Page) => expect(p.locator('#app.peer-room #leave')).toBeVisible({ timeout: 30_000 });
const waitingIn = (type?: string) =>
  relay
    .stored(WAITER_KIND)
    .map((ev) => ({ pubkey: ev.pubkey, c: JSON.parse(ev.content) }))
    .filter(({ c }) => c.status === 'waiting' && (!type || c.type === type))
    .map(({ pubkey }) => pubkey);
const listings = () => relay.stored(RANDOM_ROOM_KIND).map((ev) => ({ pubkey: ev.pubkey, ...JSON.parse(ev.content) }));
const meshLinks = (p: Page) => p.evaluate(() => (window as any).__nostrCall.peerViews().map((v: any) => `${v.link}:${v.state}`).sort());

/** No host, stage, hand, camera, tips or 配信 wording in a peer room. */
async function expectNoHostControls(p: Page) {
  for (const id of ['#tip', '#hand', '#hands-button', '#start-speaking', '#camera', '#listener-count', '#room-live', '#copy', '#mode-button', '#make-private']) {
    await expect(p.locator(id)).toHaveCount(0);
  }
  await expect(p.locator('.tile .remove, [data-icon="bolt"], [data-icon="back_hand"]')).toHaveCount(0);
  await expect(p.locator('#app')).not.toContainText(/配信|Live|Host|ホスト/);
  expect(await p.evaluate(() => (window as any).__nostrCall.selfView().role)).toBe('speaker');
}

test('top: the big ランダム entry opens the chooser with five options and deep links', async ({ browser }) => {
  const a = await openPage(browser, null);
  await expect(a.locator('#random-button')).toBeVisible();
  // Under 「配信をはじめる」, as big as it.
  const [start, random] = [await a.locator('#start-cta').boundingBox(), await a.locator('#random-button').boundingBox()];
  expect(random!.y).toBeGreaterThan(start!.y);
  expect(random!.height).toBe(start!.height);
  await expect(a.locator('#browse-live-button')).toBeVisible();
  await expect(a.locator('#join-link-button')).toBeVisible();
  await a.click('#random-button');
  expect(new URL(a.url()).hash).toBe('#/random');
  await expect(a.locator('#random-options > li')).toHaveCount(5);
  for (const k of ['live', 'voice', 'text', 'voice1', 'text1']) await expect(a.locator(`#random-option-${k}`)).toBeVisible();
  // The chooser only reads: nothing is published.
  await a.waitForTimeout(1_500);
  expect(relay.stored(WAITER_KIND)).toEqual([]);

  // Someone waiting for 1on1 voice shows on that option only.
  const w = await openPage(browser, null, './#/random/voice1');
  await expect.poll(() => waitingIn('voice1').length).toBe(1);
  await expect(a.locator('#random-option-voice1 .random-option-count')).toHaveAttribute('data-count', '1', { timeout: 15_000 });
  await expect(a.locator('#random-option-voice .random-option-count')).toHaveAttribute('data-count', '0');

  // Each option opens its waiting screen (the kind shown, no voice/text toggle); cancel goes back to the chooser.
  await a.click('#random-option-text1');
  expect(new URL(a.url()).hash).toBe('#/random/text1');
  await expect(a.locator('#random-kind')).toHaveAttribute('data-kind', 'text1');
  await expect(a.locator('#random-kind')).toContainText(/Text 1on1|テキスト 1on1/);
  await expect(a.locator('#random-type-voice, #random-type-text, .segment')).toHaveCount(0);
  await expect.poll(() => waitingIn('text1').length).toBe(1);
  await a.click('#random-cancel');
  expect(new URL(a.url()).hash).toBe('#/random');
  await expect(a.locator('#random-options')).toBeVisible();
  await expect.poll(() => waitingIn('text1')).toEqual([]);
  await w.click('#random-cancel');
});

test('1on1 voice: two are matched into a peer room while a third waits; no zap, no host controls', async ({ browser }) => {
  const a = await openPage(browser, 'Aki', './#/random/voice1');
  const b = await openPage(browser, 'Ben', './#/random/voice1');
  const c = await openPage(browser, 'Cid', './#/random/voice1');
  // Exactly one pair; the third keeps waiting.
  const pages = [a, b, c];
  await expect.poll(async () => (await Promise.all(pages.map((p) => p.locator('#app.peer-room').count()))).reduce((x, y) => x + y), { timeout: 40_000 }).toBe(2);
  const states = await Promise.all(pages.map((p) => p.locator('#app.peer-room').count()));
  const [p1, p2] = pages.filter((_, i) => states[i] === 1);
  const third = pages[states.indexOf(0)];
  expect(await roomHash(p1)).toBe(await roomHash(p2));
  await expect(third.locator('#random-kind')).toHaveAttribute('data-kind', 'voice1');
  // A full mesh (one link each), everyone a speaker; the room shows the two big.
  await expect.poll(() => meshLinks(p1), { timeout: 30_000 }).toEqual(['mesh:connected']);
  await expect.poll(() => meshLinks(p2), { timeout: 30_000 }).toEqual(['mesh:connected']);
  await expect(p1.locator('#peer-members')).toHaveAttribute('data-one', 'true');
  await expect(p1.locator('#peer-members .peer-tile')).toHaveCount(2);
  await expectNoHostControls(p1);
  await expectNoHostControls(p2);
  // Mic toggle: the other side sees our mic state; audio arrives once on.
  await expect(p2.locator('#peer-members .peer-tile:not(#local-tile)')).toHaveAttribute('data-muted', 'true');
  await p1.click('#mute');
  await expect(p1.locator('#mute')).toHaveAttribute('data-muted', 'false');
  await expect(p2.locator('#peer-members .peer-tile:not(#local-tile)')).toHaveAttribute('data-muted', 'false', { timeout: 15_000 });
  await expect.poll(async () => Object.values(await p2.evaluate(() => (window as any).__nostrCall.inboundAudioBytes())).some((n: any) => n > 0), { timeout: 15_000 }).toBe(true);
  // Never listed (never refilled): the third still waits.
  await p1.waitForTimeout(6_000);
  expect(listings()).toEqual([]);
  await expect(third.locator('#app.peer-room')).toHaveCount(0);
  expect(waitingIn('voice1')).toHaveLength(1);

  // 次の人へ: back to the same waiting room, where the third one is.
  await p1.click('#peer-next');
  expect(new URL(p1.url()).hash).toBe('#/random/voice1');
  await inPeerRoom(p1);
  await inPeerRoom(third);
  expect(await roomHash(p1)).toBe(await roomHash(third));
  // The one left alone is told so.
  await expect(p2.locator('#peer-alone')).toBeVisible({ timeout: 40_000 });
});

test('text group room: a third joiner fills it; the coordinator leaves, the room continues and stays listed', async ({ browser }) => {
  const a = await openPage(browser, 'Ann', './#/random/text');
  const b = await openPage(browser, 'Ben', './#/random/text');
  await inPeerRoom(a);
  await inPeerRoom(b);
  const hash = await roomHash(a);
  expect(await roomHash(b)).toBe(hash);
  // Chat-first with a member strip; no mic, no WebRTC.
  for (const p of [a, b]) {
    await expect(p.locator('#peer-members.peer-strip')).toBeVisible();
    await expect(p.locator('#mute')).toBeHidden();
    await expectNoHostControls(p);
  }
  await expect.poll(() => a.evaluate(() => (window as any).__nostrCall.peerViews().map((p: any) => p.link)), { timeout: 15_000 }).toEqual([null]);
  // Listed once, by the coordinator (the lowest call pubkey).
  await expect.poll(() => listings().filter((l) => l.status === 'open'), { timeout: 20_000 }).toEqual([expect.objectContaining({ type: 'text', n: 2, cap: 10 })]);
  expect(relay.stored(LIVE_KIND)).toEqual([]);
  const coordinatorOf = async () => {
    for (const p of [a, b]) if ((await p.locator('#app').getAttribute('data-coordinator')) === 'true') return p;
    return null;
  };
  const coord = (await coordinatorOf())!;
  const other = coord === a ? b : a;
  expect(listings()[0].pubkey).toBe(await coord.evaluate(() => (window as any).__nostrCall.pubkey));

  // A third waiter goes into that room, not a new one.
  const c = await openPage(browser, 'Cat', './#/random/text');
  await inPeerRoom(c);
  expect(await roomHash(c)).toBe(hash);
  await expect(a.locator('#peer-count')).toHaveAttribute('data-count', '3', { timeout: 15_000 });
  await expect.poll(() => listings().filter((l) => l.status === 'open').map((l) => l.n), { timeout: 20_000 }).toEqual([3]);
  await sendChat(c, 'hello from the third');
  await expect(a.locator('#chat-log')).toContainText('hello from the third', { timeout: 15_000 });
  await expect(b.locator('#chat-log')).toContainText('hello from the third', { timeout: 15_000 });

  // The coordinator leaves: the room goes on and someone else lists it.
  const coordPk = await coord.evaluate(() => (window as any).__nostrCall.pubkey);
  await coord.click('#leave');
  await expect(coord.locator('#random-again')).toHaveText(/Next|次の人へ/);
  const rest = [other, c].filter((p) => p !== coord);
  for (const p of rest) await expect(p.locator('#peer-count')).toHaveAttribute('data-count', '2', { timeout: 40_000 });
  await expect
    .poll(() => listings().filter((l) => l.status === 'open').map((l) => ({ n: l.n, same: l.pubkey === coordPk })), { timeout: 30_000 })
    .toEqual([{ n: 2, same: false }]);
  await sendChat(rest[0], 'still here');
  await expect(rest[1].locator('#chat-log')).toContainText('still here', { timeout: 15_000 });
  // A new waiter still finds it.
  const d = await openPage(browser, null, './#/random/text');
  await inPeerRoom(d);
  expect(await roomHash(d)).toBe(hash);

  // Only when everyone has left does the listing go.
  for (const p of [...rest, d]) await p.click('#leave');
  await expect.poll(() => listings().filter((l) => l.status === 'open'), { timeout: 20_000 }).toEqual([]);
});

test('kinds never mix: a voice waiter is not matched with a text waiter', async ({ browser }) => {
  const v = await openPage(browser, null, './#/random/voice');
  const t = await openPage(browser, null, './#/random/text');
  await expect.poll(() => waitingIn().length).toBe(2);
  await expect(v.locator('#random-count')).toHaveAttribute('data-count', '1');
  await v.waitForTimeout(6_000);
  await expect(v.locator('#leave')).toHaveCount(0);
  await expect(t.locator('#leave')).toHaveCount(0);
  await v.click('#random-cancel');
  await t.click('#random-cancel');
  await expect.poll(() => waitingIn()).toEqual([]);
});

test('配信中の部屋にランダムに入る: none live → says so and waits on the same REQ; a room starts → straight in (with zap)', async ({ browser }) => {
  const guest = await openPage(browser, null, './#/random');
  await guest.click('#random-option-live');
  expect(new URL(guest.url()).hash).toBe('#/random/live');
  await expect(guest.locator('#screen-title')).toHaveText(/No room is live|今は配信中の部屋がありません/, { timeout: 15_000 });
  // Nothing published while waiting.
  expect(relay.stored(WAITER_KIND)).toEqual([]);

  const host = await openPage(browser, 'Hana');
  await host.click('#start-cta');
  await host.fill('#room-name', 'Open talk');
  await host.locator('label[for="visibility-public"]').click();
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const hostHash = await roomHash(host);

  // The normal broadcast room (stage, listener feed, zap button) — not a peer room.
  await expect(guest.locator('#app.room-view:not(.peer-room) #leave')).toBeVisible({ timeout: 30_000 });
  expect(await roomHash(guest)).toBe(hostHash);
  await expect.poll(() => guest.evaluate(() => (window as any).__nostrCall.peerViews().map((p: any) => `${p.link}:${p.state}`)), { timeout: 30_000 }).toEqual(['feed:connected']);
  await expect(guest.locator('#tip')).toHaveCount(1);
  // もう一度 does not pick the same room again; cancel goes back to the chooser.
  await guest.click('#leave');
  await guest.click('#random-again');
  await expect(guest.locator('#screen-title')).toHaveText(/No room is live|今は配信中の部屋がありません/, { timeout: 15_000 });
  await guest.click('#random-cancel');
  expect(new URL(guest.url()).hash).toBe('#/random');
});
