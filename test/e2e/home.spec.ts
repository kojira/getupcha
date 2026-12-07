import { expect, test, type Browser, type Page } from '@playwright/test';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { formatRoomFragment, hostFingerprint, newRoomSecret } from '../../src/room';
import { startTestRelay, type TestRelay } from './relay';
import { openAdvanced, toStartStep } from './ui';

// The app mark (Home) in every top bar, and the "ended or not started yet" state for listeners.
let relay: TestRelay;
test.beforeAll(async () => {
  relay = await startTestRelay({ requireAuth: true });
});
test.afterAll(async () => relay?.close());

async function openPage(browser: Browser, name: string, url = './', timeouts?: object): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(
    ([relayUrl, n, tm]) => {
      localStorage.setItem('nostr-call:relays', relayUrl);
      localStorage.setItem('nostr-call:name', n);
      localStorage.setItem('nostr-call:ice', '[]');
      if (tm) localStorage.setItem('nostr-call:timeouts', tm);
    },
    [relay.url, name, timeouts ? JSON.stringify(timeouts) : ''],
  );
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
  await page.goto(url);
  if (!new URL(page.url()).hash) await toStartStep(page);
  return page;
}

/** The logo (Home) is the first thing in the top bar, at its left edge, before the title; the round mark is 28–34px. */
async function expectLogoTopLeft(page: Page) {
  const logo = page.locator('#home-logo');
  await expect(logo).toBeVisible();
  await expect(logo).toHaveAttribute('aria-label', /^(Home|トップへ)$/);
  const firstInBar = await page.evaluate(() => {
    const bar = document.querySelector('.top-bar, .room-bar')!;
    return bar.querySelector('button')?.id;
  });
  expect(firstInBar).toBe('home-logo');
  const mark = (await logo.locator('.brand-mark').boundingBox())!;
  expect(mark.x).toBeLessThan(24);
  expect(mark.y).toBeLessThan(24);
  expect(mark.width).toBeGreaterThanOrEqual(28);
  expect(mark.width).toBeLessThanOrEqual(36);
  const title = page.locator('#room-title');
  if (await title.isVisible()) {
    const tb = (await title.boundingBox())!;
    if (Math.abs(tb.y - mark.y) < 20) expect(mark.x + mark.width).toBeLessThanOrEqual(tb.x);
  }
}

/** The top screen (the design): the primary 配信をはじめる and リンクで参加, no forms. */
async function expectTop(page: Page) {
  await expect(page.locator('#start-cta')).toBeVisible();
  await expect(page.locator('#join-link-button')).toBeVisible();
  await expect(page.locator('#room-name')).toHaveCount(0);
  await expect(page.locator('#go')).toHaveCount(0);
}

/** A room link whose host never shows up. */
function orphanLink() {
  const hostFp = hostFingerprint(getPublicKey(generateSecretKey()));
  return './#' + formatRoomFragment({ v: 2, secret: newRoomSecret(), hostFp });
}

test('the logo on the start screen with a room link goes to the top (create mode, no hash)', async ({ browser }) => {
  const page = await openPage(browser, 'Ann', orphanLink());
  await expect(page.locator('#go')).toHaveText(/Join|参加/);
  await expectLogoTopLeft(page);
  await page.click('#home-logo');
  await expectTop(page);
  await expectLogoTopLeft(page);
  // 配信をはじめる → the start step: room name and your name; the rest under 詳細設定.
  await page.click('#start-cta');
  await expect(page.locator('#room-name')).toBeVisible();
  await expect(page.locator('#name')).toBeVisible();
  await expect(page.locator('#mode-picker')).toBeHidden();
  await page.click('#advanced > summary');
  await expect(page.locator('#mode-picker')).toBeVisible();
  await expect(page.locator('#join-guest')).toBeChecked();
  await expect(page.locator('#bg-open')).toBeVisible();
  await expect(page.locator('#start-tips')).not.toBeChecked();
  await expectLogoTopLeft(page);
  expect(new URL(page.url()).hash).toBe('');
});

test('in a room the logo asks first: Cancel stays, confirming leaves to the top', async ({ browser }) => {
  const host = await openPage(browser, 'Hal');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const listener = await openPage(browser, 'Lou', host.url());
  await listener.click('#go');
  await expect(listener.locator('#leave')).toBeVisible();
  await expectLogoTopLeft(host);
  await expectLogoTopLeft(listener);

  await listener.click('#home-logo');
  await expect(listener.locator('#confirm-dialog')).toBeVisible();
  await expect(listener.locator('#confirm-title')).toHaveText(/Leave and go to the top page\?|配信から退出してトップに戻りますか？/);
  await listener.click('#confirm-cancel');
  await expect(listener.locator('#confirm-dialog')).toHaveCount(0);
  await expect(listener.locator('#leave')).toBeVisible();
  expect(new URL(listener.url()).hash).not.toBe('');

  await listener.click('#home-logo');
  await listener.click('#confirm-ok');
  await expectTop(listener);
  await expect(listener.locator('#leave')).toHaveCount(0);
  expect(new URL(listener.url()).hash).toBe('');
  // It was the normal leave: the host no longer counts this listener.
  await expect(host.locator('#listener-count')).toHaveText('0', { timeout: 15_000 });
});

test('a listener whose host closes the page sees the ended state; Back to top goes to the start screen without the hash', async ({ browser }) => {
  const host = await openPage(browser, 'Hope');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const listener = await openPage(browser, 'Lin', host.url(), { hostGoneMs: 3000 });
  await listener.click('#go');
  await expect(listener.locator('.tile[data-role="host"]')).toBeVisible({ timeout: 15_000 });
  await expect(listener.locator('#host-ended')).toBeHidden();
  await host.close({ runBeforeUnload: true });
  await expect(listener.locator('#host-ended')).toBeVisible({ timeout: 15_000 });
  await expect(listener.locator('#host-ended-text')).toHaveText(/This broadcast has ended or hasn't started yet|この配信は終了したか、まだ始まっていません/);
  await expect(listener.locator('#keep-waiting')).toBeVisible();
  await listener.click('#back-to-top');
  await expectTop(listener);
  expect(new URL(listener.url()).hash).toBe('');
});

test('a listener on a link whose host never comes sees the ended state; Keep waiting hides it until the timeout again', async ({ browser }) => {
  const listener = await openPage(browser, 'Max', orphanLink(), { hostGoneMs: 2000 });
  await listener.click('#go');
  await expect(listener.locator('#status')).toBeVisible();
  await expect(listener.locator('#host-ended')).toBeVisible({ timeout: 10_000 });
  await expect(listener.locator('#back-to-top')).toBeVisible();
  await listener.click('#keep-waiting');
  await expect(listener.locator('#host-ended')).toBeHidden();
  await expect(listener.locator('#host-ended')).toBeVisible({ timeout: 10_000 });
});

test('the ended state clears when the host shows up after all', async ({ browser }) => {
  // The host's tab reloads (same session key): the listener waits past the timeout, then the host is back.
  const host = await openPage(browser, 'Hugo');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const invite = host.url();
  const listener = await openPage(browser, 'Liv', invite, { hostGoneMs: 2000 });
  await listener.click('#go');
  await expect(listener.locator('.tile[data-role="host"]')).toBeVisible({ timeout: 15_000 });
  await host.reload();
  await expect(listener.locator('#host-ended')).toBeVisible({ timeout: 15_000 });
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  await expect(listener.locator('#host-ended')).toBeHidden({ timeout: 20_000 });
});
