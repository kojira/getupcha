import { expect, test, type Browser, type Page } from '@playwright/test';
import { startTestRelay, type TestRelay } from './relay';
import { approveHand, sendChat, openAdvanced, toStartStep } from './ui';

// Phone layout (390×844): one screen without scrolling, the solo host centred, mic off at start, labelled icon buttons.
let relay: TestRelay;
test.beforeAll(async () => {
  relay = await startTestRelay({ requireAuth: true });
});
test.afterAll(async () => {
  await relay?.close();
});

const PHONE = { width: 390, height: 844 };

async function openPhone(browser: Browser, name: string, url = './'): Promise<Page> {
  const ctx = await browser.newContext({ viewport: PHONE });
  await ctx.addInitScript(
    ([relayUrl, n]) => {
      localStorage.setItem('nostr-call:relays', relayUrl);
      localStorage.setItem('nostr-call:name', n);
      localStorage.setItem('nostr-call:ice', '[]');
    },
    [relay.url, name],
  );
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
  await page.goto(url);
  if (!new URL(page.url()).hash) await toStartStep(page);
  return page;
}

const noVerticalScroll = (page: Page) =>
  page.evaluate(() => document.scrollingElement!.scrollHeight <= innerHeight + 1);

async function expectIconButtonsLabelled(page: Page) {
  const unlabelled = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLButtonElement>('button.icon-btn')]
      .filter((b) => !b.getAttribute('aria-label')?.trim() || !b.title.trim())
      .map((b) => b.id || b.outerHTML.slice(0, 60)),
  );
  expect(unlabelled).toEqual([]);
}

test('phone: the top, the start step and the join screen each fit one screen with the main action', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: PHONE });
  const top = await ctx.newPage();
  await top.goto('./');
  for (const id of ['#start-cta', '#join-link-button', '#settings-button']) await expect(top.locator(id)).toBeInViewport({ ratio: 1 });
  expect(await noVerticalScroll(top)).toBe(true);
  await expectIconButtonsLabelled(top);
  await ctx.close();

  const host = await openPhone(browser, 'Pia');
  for (const id of ['#room-name', '#name', '#go', '#advanced > summary']) await expect(host.locator(id)).toBeInViewport({ ratio: 1 });
  expect(await noVerticalScroll(host)).toBe(true);
  await expectIconButtonsLabelled(host);
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const sam = await openPhone(browser, 'Sam', host.url());
  for (const id of ['#room-title', '#name', '#go']) await expect(sam.locator(id)).toBeInViewport({ ratio: 1 });
  await expect(sam.locator('#room-host')).toBeVisible({ timeout: 20_000 });
  expect(await noVerticalScroll(sam)).toBe(true);
  await expectIconButtonsLabelled(sam);
});

test('phone: host alone is at the top, centred and muted; with a speaker and chat inline there is still no scroll', async ({ browser }) => {
  const host = await openPhone(browser, 'Pia');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  await host.waitForTimeout(500);

  // One screen, no vertical scroll.
  expect(await noVerticalScroll(host)).toBe(true);
  // The solo host tile is horizontally centred, at the top under the top bar; the chat is below it.
  const box = (await host.locator('#local-tile').boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - PHONE.width / 2)).toBeLessThanOrEqual(4);
  const topBar = (await host.locator('.room-bar').boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(topBar.y + topBar.height);
  expect(box.y).toBeLessThan(PHONE.height * 0.25);
  await expect(host.locator('#chat-log')).toBeVisible();
  await expect(host.locator('#chat-input')).toBeInViewport({ ratio: 1 });
  // The long texts are not in the first view; they are in the Info sheet.
  await expect(host.locator('#ip-note')).toBeHidden();
  await expect(host.locator('#identity-line')).toBeHidden();
  await host.click('#info-button');
  await expect(host.locator('#ip-note')).toBeVisible();
  await expect(host.locator('#chat-note')).toBeVisible();
  await host.click('#info-sheet-close');

  // The mic starts off: the button says so, and nothing audible goes out (the track is disabled).
  await expect(host.locator('#mute')).toHaveAttribute('data-muted', 'true');
  await expect(host.locator('#mute')).toHaveAttribute('aria-label', /Turn microphone on|マイクをオンにする/);
  expect(await host.evaluate(() => (window as any).__nostrCall.micEnabled())).toBe(false);
  await expectIconButtonsLabelled(host);

  // A listener joins, raises a hand, is approved and goes on stage: still muted until the mic is tapped.
  const sam = await openPhone(browser, 'Sam', host.url());
  await sam.click('#go');
  await expect.poll(() => sam.evaluate(() => (window as any).__nostrCall.selfView().role)).toBe('listener');
  expect(await noVerticalScroll(sam)).toBe(true);
  await expectIconButtonsLabelled(sam);
  await sam.click('#hand');
  await approveHand(host, 'Sam');
  await sam.click('#start-speaking');
  await expect.poll(() => sam.evaluate(() => (window as any).__nostrCall.selfView().stage), { timeout: 30_000 }).toBe('live');
  await expect(sam.locator('#mute')).toHaveAttribute('data-muted', 'true');
  expect(await sam.evaluate(() => (window as any).__nostrCall.micEnabled())).toBe(false);
  await sendChat(sam, 'hello from the stage');
  // The chat is inline: visible without any tap.
  await expect(host.locator('#chat-log li', { hasText: 'hello from the stage' })).toBeVisible({ timeout: 15_000 });
  await expect(host.locator('#tiles .tile')).toHaveCount(2);
  expect(await noVerticalScroll(host)).toBe(true);
  expect(await noVerticalScroll(sam)).toBe(true);

  // Unmuting asks for the mic at that tap: then the track is live and enabled.
  await host.click('#mute');
  await expect(host.locator('#mute')).toHaveAttribute('data-muted', 'false');
  expect(await host.evaluate(() => (window as any).__nostrCall.micEnabled())).toBe(true);
  await sam.click('#mute');
  await expect(sam.locator('#mute')).toHaveAttribute('data-muted', 'false');
  expect(await sam.evaluate(() => (window as any).__nostrCall.micEnabled())).toBe(true);
});

/** Sends a chat line; over the client's send limit the text stays in the input, so send it again a moment later. */
async function sendPaced(page: Page, text: string) {
  await sendChat(page, text);
  while (await page.inputValue('#chat-input')) {
    await page.waitForTimeout(500);
    await page.click('#chat-send');
  }
}

const boxesIntersect = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

test('phone: stage on top, chat inline below — avatars never overlap the chat; only the log scrolls; auto-scroll and the new-messages pill', async ({ browser }) => {
  const host = await openPhone(browser, 'Pia');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const sam = await openPhone(browser, 'Sam', host.url());
  await sam.click('#go');
  await sam.click('#hand');
  await approveHand(host, 'Sam');
  await sam.click('#start-speaking');
  await expect.poll(() => sam.evaluate(() => (window as any).__nostrCall.selfView().stage), { timeout: 30_000 }).toBe('live');
  for (const text of ['first line', 'a much longer second line that wraps over more than one row on a phone screen, to be sure', 'third']) await sendChat(sam, text);
  await expect(host.locator('#chat-log li')).toHaveCount(3, { timeout: 15_000 });

  // Visible without any tap; the avatars sit above the chat, never under it.
  await expect(host.locator('#chat-log')).toBeVisible();
  const chat = (await host.locator('#chat').boundingBox())!;
  const avatars = host.locator('#tiles .tile:not([hidden]) .avatar-wrap');
  await expect(avatars).toHaveCount(2);
  for (const a of await avatars.all()) {
    const b = (await a.boundingBox())!;
    expect(boxesIntersect(b, chat)).toBe(false);
    expect(b.y + b.height).toBeLessThanOrEqual(chat.y);
    expect(b.y).toBeGreaterThanOrEqual(0);
  }
  expect(await noVerticalScroll(host)).toBe(true);

  // 20 incoming messages at the bottom: the last one stays in view and only the log scrolls.
  // (paced under the client's send limit: 1 message/s after a burst of 3)
  for (let i = 1; i <= 20; i++) await sendPaced(sam, `burst ${i}`);
  await expect(host.locator('#chat-log li')).toHaveCount(23, { timeout: 15_000 });
  const last = host.locator('#chat-log li', { hasText: 'burst 20' });
  await expect(last).toBeVisible({ timeout: 15_000 });
  await expect(last).toBeInViewport({ ratio: 1 });
  const log = host.locator('#chat-log');
  expect(await log.evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(true);
  expect(await noVerticalScroll(host)).toBe(true);
  await expect(host.locator('#new-messages')).toBeHidden();

  // Scrolled up: a new message keeps the position and shows the pill.
  await log.evaluate((e) => (e.scrollTop = 0));
  await host.waitForTimeout(200);
  await sendPaced(sam, 'while you were reading');
  await expect(host.locator('#new-messages')).toBeVisible({ timeout: 15_000 });
  await expect(host.locator('#new-messages')).toHaveText(/New messages|新しいメッセージ/);
  expect(await log.evaluate((e) => e.scrollTop)).toBe(0);
  await expect(host.locator('#chat-log li', { hasText: 'while you were reading' })).not.toBeInViewport();
  // Tapping the pill scrolls down, and auto-scroll resumes.
  await host.click('#new-messages');
  await expect(host.locator('#chat-log li', { hasText: 'while you were reading' })).toBeInViewport({ ratio: 1 });
  await expect(host.locator('#new-messages')).toBeHidden();
  await sendPaced(sam, 'and one more');
  await expect(host.locator('#chat-log li', { hasText: 'and one more' })).toBeInViewport({ ratio: 1, timeout: 15_000 });
  // Our own message always scrolls to it, even when scrolled up.
  await log.evaluate((e) => (e.scrollTop = 0));
  await host.waitForTimeout(200);
  await sendChat(host, 'host says hi');
  await expect(host.locator('#chat-log li.mine', { hasText: 'host says hi' })).toBeInViewport({ ratio: 1 });

  // The phone keyboard shrinks the visible area: the input stays in view, the page does not scroll.
  await host.setViewportSize({ width: PHONE.width, height: 500 });
  await host.waitForTimeout(300);
  await expect(host.locator('#chat-input')).toBeInViewport({ ratio: 1 });
  expect(await noVerticalScroll(host)).toBe(true);
  for (const a of await avatars.all()) expect((await a.boundingBox())!.y).toBeGreaterThanOrEqual(0);
});
