import { expect, test, type Browser, type Page } from '@playwright/test';
import { startTestRelay, type TestRelay } from './relay';
import { approveHand, sendChat } from './ui';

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

test('phone: the join screen fits one screen with the main choices', async ({ browser }) => {
  const host = await openPhone(browser, 'Pia');
  for (const id of ['#name', '#join-guest', '#mode-picker', '#go']) await expect(host.locator(id)).toBeInViewport({ ratio: 1 });
  expect(await noVerticalScroll(host)).toBe(true);
  await expectIconButtonsLabelled(host);
});

test('phone: host alone is centred and muted; with a speaker and chat collapsed there is still no scroll', async ({ browser }) => {
  const host = await openPhone(browser, 'Pia');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  await host.waitForTimeout(500);

  // One screen, no vertical scroll.
  expect(await noVerticalScroll(host)).toBe(true);
  // The solo host tile is horizontally centred, in the middle part of the screen.
  const box = (await host.locator('#local-tile').boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - PHONE.width / 2)).toBeLessThanOrEqual(4);
  const midY = box.y + box.height / 2;
  expect(midY).toBeGreaterThan(PHONE.height * 0.3);
  expect(midY).toBeLessThan(PHONE.height * 0.7);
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
  await expect(host.locator('#chat-button .count-badge')).toHaveText('1', { timeout: 15_000 });
  await expect(host.locator('#chat-overlay')).toContainText('hello from the stage');
  await expect(host.locator('#chat-sheet')).toBeHidden();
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
