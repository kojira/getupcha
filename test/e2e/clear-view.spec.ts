import { expect, test, type Browser, type Page } from '@playwright/test';
import { cartoonPng } from './png';
import { startTestRelay, type TestRelay } from './relay';
import { sendChat, openAdvanced, toStartStep } from './ui';

// Clear view (per viewer, local only): the eye button, a short tap on an empty part of the chat, or "h" hides the chat
// section and the scrim; a scroll or a tap on a message does not; chat arriving meanwhile counts on the button.
let relay: TestRelay;
test.beforeAll(async () => {
  relay = await startTestRelay({ requireAuth: true });
});
test.afterAll(async () => {
  await relay?.close();
});

async function openPage(browser: Browser, name: string, url = './', touch = false): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: touch, isMobile: touch });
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

const chatShown = (page: Page) => page.evaluate(() => getComputedStyle(document.getElementById('chat')!).visibility === 'visible');
const scrimOpacity = (page: Page) => page.evaluate(() => Number(getComputedStyle(document.getElementById('room-bg')!, '::after').opacity));

async function expectClearView(page: Page, on: boolean) {
  await expect(page.locator('#clear-view')).toHaveAttribute('aria-pressed', String(on));
  await expect.poll(() => chatShown(page)).toBe(!on);
}

/** A point inside the chat log below its last line (empty space). */
async function emptyChatPoint(page: Page) {
  const box = (await page.locator('#chat-log').boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height - 12 };
}

test('the eye button and "h" hide the chat and the scrim; a tap on empty space brings them back', async ({ browser }) => {
  const host = await openPage(browser, 'Hana');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  await host.click('#bg-button');
  await host.setInputFiles('#bg-file', { name: 'bg.png', mimeType: 'image/png', buffer: cartoonPng(600) });
  await host.click('#crop-apply');
  await host.click('label[for="bg-scrim-strong"]');
  await host.click('#bg-sheet-close');
  await expect(host.locator('#room-bg')).toBeVisible();
  await expect.poll(() => scrimOpacity(host)).toBeGreaterThan(0.7);

  const button = host.locator('#clear-view');
  await expect(button).toHaveAttribute('aria-label', /.+/);
  const label = await button.getAttribute('aria-label');
  await button.click();
  await expectClearView(host, true);
  await expect.poll(() => scrimOpacity(host)).toBe(0);
  await expect(host.locator('#chat-input')).not.toBeVisible();
  await expect(host.locator('#clear-view-hint')).toBeVisible();
  await expect(host.locator('#clear-view-hint')).toBeHidden({ timeout: 4000 });
  await expect(button).not.toHaveAttribute('aria-label', label!);
  // The stage stays.
  await expect(host.locator('#local-tile')).toBeVisible();

  await button.click();
  await expectClearView(host, false);
  await expect.poll(() => scrimOpacity(host)).toBeGreaterThan(0.7);

  // "h" toggles when focus is not in a field; typing "h" in the chat input does not.
  await host.locator('body').press('h');
  await expectClearView(host, true);
  // In clear view a click on the empty middle (where the chat was) brings it back.
  const middle = await emptyChatPoint(host);
  await host.mouse.click(middle.x, middle.y);
  await expectClearView(host, false);
  await host.locator('#chat-input').press('h');
  await expect(host.locator('#chat-input')).toHaveValue('h');
  await expectClearView(host, false);

  // A click on an empty part of the chat toggles; a drag (select / scroll) does not.
  const p = await emptyChatPoint(host);
  await host.mouse.move(p.x, p.y);
  await host.mouse.down();
  await host.mouse.move(p.x, p.y - 40, { steps: 4 });
  await host.mouse.up();
  await expectClearView(host, false);
  await host.mouse.click(p.x, p.y);
  await expectClearView(host, true);
  await host.keyboard.press('h');
  await expectClearView(host, false);
});

test('touch: a tap on empty chat toggles, a scroll or a tap on a message does not; unread chat counts on the button', async ({ browser }) => {
  const host = await openPage(browser, 'Hana');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const lia = await openPage(browser, 'Lia', host.url(), true);
  await lia.click('#go');
  await expect.poll(() => host.evaluate(() => (window as any).__nostrCall.peerViews().filter((p: any) => p.state === 'connected').length), { timeout: 20_000 }).toBe(1);

  // Without a background image the toggle still hides the chat.
  await expect(lia.locator('#room-bg')).toBeHidden();
  // Enough lines that the log scrolls.
  for (let i = 0; i < 12; i++) {
    await sendChat(host, `line ${i} ${'word '.repeat(12)}`);
    await host.waitForTimeout(1050);
  }
  await expect(lia.locator('#chat-log li', { hasText: 'line 11' })).toHaveCount(1, { timeout: 20_000 });
  await expect.poll(() => lia.evaluate(() => { const l = document.getElementById('chat-log')!; return l.scrollHeight > l.clientHeight; })).toBe(true);

  // A tap on a message: nothing.
  await lia.locator('#chat-log li', { hasText: 'line 11' }).tap();
  await lia.waitForTimeout(400);
  await expectClearView(lia, false);

  // A swipe on the log (touch start → 80 px of moves → end, starting on empty space beside the lines): no toggle.
  const box = (await lia.locator('#chat-log').boundingBox())!;
  const cdp = await lia.context().newCDPSession(lia);
  const x = Math.round(box.x + box.width - 8);
  const y0 = Math.round(box.y + box.height / 2 - 40);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
  for (let i = 1; i <= 8; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 + i * 10 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await lia.waitForTimeout(400);
  await expectClearView(lia, false);

  // A short tap on an empty part of the chat (the log wrap, beside the lines): clear view.
  await lia.evaluate(() => {
    const l = document.getElementById('chat-log')!;
    l.scrollTop = l.scrollHeight;
  });
  const wrap = (await lia.locator('#chat-log').boundingBox())!;
  const gap = await lia.evaluate(() => {
    // Space under the last line inside the log, or the gap between two lines.
    const lines = [...document.querySelectorAll('#chat-log li')];
    const a = lines[lines.length - 2].getBoundingClientRect();
    const b = lines[lines.length - 1].getBoundingClientRect();
    return (a.bottom + b.top) / 2;
  });
  await lia.touchscreen.tap(Math.round(wrap.x + wrap.width / 2), Math.round(gap));
  await expectClearView(lia, true);

  // Lines arriving while hidden: a badge on the button, no auto-exit.
  await expect(lia.locator('#clear-view .count-badge')).toBeHidden();
  await sendChat(host, 'while hidden 1');
  await host.waitForTimeout(1050);
  await sendChat(host, 'while hidden 2');
  await expect(lia.locator('#clear-view .count-badge')).toHaveText('2', { timeout: 20_000 });
  await expectClearView(lia, true);

  // A tap in the empty middle shows the chat again; the badge goes away.
  await lia.touchscreen.tap(195, Math.round(wrap.y + wrap.height / 2));
  await expectClearView(lia, false);
  await expect(lia.locator('#clear-view .count-badge')).toBeHidden();
  await expect(lia.locator('#chat-log li', { hasText: 'while hidden 2' })).toBeInViewport();
});
