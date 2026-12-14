import { expect, test, type Browser, type Page } from '@playwright/test';
import { LIVE_KIND } from '../../src/live';
import { startTestRelay, type TestRelay } from './relay';
import { openAdvanced } from './ui';

// Public rooms: the start step's 公開 / 非公開, the live list (配信を見る, #/live), joining from it as a guest.
let relay: TestRelay;
test.beforeAll(async () => {
  relay = await startTestRelay({ requireAuth: true });
});
test.afterAll(async () => {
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

async function startRoom(host: Page, roomName: string, publicRoom: boolean, mode?: 'anonymous' | 'named-host' | 'named-everyone') {
  await host.click('#start-cta');
  await expect(host.locator('#visibility-private')).toBeChecked();
  await expect(host.locator('#visibility-note')).toHaveText(/link|リンク/);
  await host.fill('#room-name', roomName);
  if (publicRoom) {
    await host.locator('label[for="visibility-public"]').click();
    await expect(host.locator('#visibility-note')).toHaveText(/Anyone can find|誰でも一覧から/);
  }
  if (mode) {
    await openAdvanced(host);
    // Public or not, every mode stays selectable.
    await expect(host.locator('#mode-picker')).toBeEnabled();
    await host.check(`#mode-${mode}`);
  }
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
}

const inbound = (page: Page) =>
  page.evaluate(async () => Object.values((await (window as any).__nostrCall.inboundAudioBytes()) as Record<string, number>).reduce((a, b) => a + b, 0));

test('public anonymous room: listed, joined anonymously from the list without a login prompt, gone when the host ends', async ({ browser }) => {
  const host = await openPage(browser, 'Hana');
  await startRoom(host, 'Night <b>talk</b>', true, 'anonymous');
  await expect.poll(() => host.evaluate(() => (window as any).__nostrCall.selfView().mode)).toBe('anonymous');
  await expect.poll(() => relay.stored(LIVE_KIND).length).toBe(1);

  // A visitor who never typed a name: the top → 配信を見る.
  const guest = await openPage(browser, null);
  await guest.click('#browse-live-button');
  expect(new URL(guest.url()).hash).toBe('#/live');
  const item = guest.locator('#live-list li', { hasText: 'Night <b>talk</b>' });
  await expect(item).toHaveCount(1, { timeout: 15_000 });
  // The name is text, not markup.
  await expect(guest.locator('#live-list b')).toHaveCount(0);
  await expect(item.locator('.live-elapsed')).toHaveText(/Just started|はじまったばかり|min|分/);
  await expect(item.locator('button')).toHaveAttribute('aria-label', /Night <b>talk<\/b>/);
  await expect(item.locator('.live-mode')).toHaveAttribute('data-mode', 'anonymous');
  await expect(item.locator('.live-mode')).toHaveText(/Anonymous|匿名/);

  await item.locator('button').click();
  // Straight into the room: no join screen, no login.
  await expect(guest.locator('#leave')).toBeVisible();
  await expect(guest.locator('#identity')).toHaveCount(0);
  expect(await guest.evaluate(() => (window as any).__nostrCall.selfView().role)).toBe('listener');
  await expect.poll(() => guest.evaluate(() => (window as any).__nostrCall.selfView().mode)).toBe('anonymous');
  await expect.poll(() => guest.evaluate(() => (window as any).__nostrCall.peerViews().map((p: any) => `${p.link}:${p.state}`)), { timeout: 30_000 }).toEqual(['feed:connected']);
  await expect.poll(() => inbound(guest), { timeout: 15_000 }).toBeGreaterThan(1000);
  await expect(host.locator('#listener-count')).toHaveText(/1/);

  // Another visitor keeps the list open; the host ends; the room disappears.
  const watcher = await openPage(browser, 'Wes', './#/live');
  await expect(watcher.locator('#live-list li', { hasText: 'Night' })).toHaveCount(1, { timeout: 15_000 });
  await host.click('#leave');
  await expect(watcher.locator('#live-list li')).toHaveCount(0, { timeout: 15_000 });
  await expect(watcher.locator('#live-status')).toBeVisible();
  // The relay dropped it (NIP-09 deletion); a fresh list shows nothing.
  expect(relay.stored(LIVE_KIND)).toEqual([]);
  const late = await openPage(browser, 'Lu', './#/live');
  await expect(late.locator('#live-status')).toHaveText(/No public rooms|公開中の配信はありません/, { timeout: 10_000 });
  await expect(late.locator('#live-list li')).toHaveCount(0);
});

test('private rooms never appear; a public room switched to private leaves the list', async ({ browser }) => {
  const watcher = await openPage(browser, 'Wes', './#/live');
  const priv = await openPage(browser, 'Pia');
  await startRoom(priv, 'Secret room', false);
  const pub = await openPage(browser, 'Pat');
  await startRoom(pub, 'Open room', true);
  await expect(watcher.locator('#live-list li', { hasText: 'Open room' })).toHaveCount(1, { timeout: 15_000 });
  await expect(watcher.locator('#live-list li', { hasText: 'Secret room' })).toHaveCount(0);
  // Nothing of the private room reached the relay as a listing.
  expect(relay.stored(LIVE_KIND).map((ev) => ev.content).join()).not.toContain('Secret');

  // Moderation minimum: the host makes the public room private while live.
  await pub.click('#info-button');
  await expect(pub.locator('#room-visibility')).toHaveAttribute('data-visibility', 'public');
  await pub.click('#make-private');
  await pub.click('#confirm-ok');
  await expect(pub.locator('#room-visibility')).toHaveAttribute('data-visibility', 'private');
  await expect(pub.locator('#make-private')).toBeHidden();
  await expect(watcher.locator('#live-list li')).toHaveCount(0, { timeout: 15_000 });
  // The room itself goes on.
  await expect(pub.locator('#leave')).toBeVisible();
});

test('public named room: keeps its mode, listed with its badge; the list leads to the join screen where a guest types a name and joins without login', async ({ browser }) => {
  const host = await openPage(browser, 'Hana');
  await startRoom(host, 'Talk with names', true, 'named-everyone');
  // Not forced to anonymous.
  await expect.poll(() => host.evaluate(() => (window as any).__nostrCall.selfView().mode)).toBe('named-everyone');
  await expect.poll(() => relay.stored(LIVE_KIND).map((ev) => JSON.parse(ev.content).mode)).toEqual(['named-everyone']);

  const guest = await openPage(browser, null, './#/live');
  const item = guest.locator('#live-list li', { hasText: 'Talk with names' });
  await expect(item).toHaveCount(1, { timeout: 15_000 });
  await expect(item.locator('.live-mode')).toHaveAttribute('data-mode', 'named-everyone');
  await expect(item.locator('.live-mode')).toHaveText(/Names: everyone|名前：全員/);

  await item.locator('button').click();
  // The normal join screen (as for a link): a name field, login only under 詳細設定 and optional.
  await expect(guest.locator('#go')).toBeVisible();
  await expect(guest.locator('#leave')).toHaveCount(0);
  await expect(guest.locator('#mode-info')).toHaveAttribute('data-mode', 'named-everyone', { timeout: 15_000 });
  await expect(guest.locator('#login-nostr, #login-bunker, #login-bluesky').first()).toBeHidden();
  await guest.fill('#name', 'Gina');
  await guest.click('#go');
  await expect(guest.locator('#leave')).toBeVisible();
  expect(await guest.evaluate(() => (window as any).__nostrCall.selfView().role)).toBe('listener');
  await expect.poll(() => guest.evaluate(() => (window as any).__nostrCall.peerViews().map((p: any) => `${p.link}:${p.state}`)), { timeout: 30_000 }).toEqual(['feed:connected']);
  await expect(host.locator('#audience')).toContainText('Gina', { timeout: 15_000 });

  // A guest who types nothing joins with one tap as ななしさん / Anonymous.
  const quiet = await openPage(browser, null, './#/live');
  await quiet.locator('#live-list li', { hasText: 'Talk with names' }).locator('button').click();
  await expect(quiet.locator('#name')).toHaveValue('');
  await expect(quiet.locator('#name')).toHaveAttribute('placeholder', /^(Anonymous|ななしさん)$/);
  await quiet.click('#go');
  await expect(quiet.locator('#leave')).toBeVisible();
  await expect(host.locator('#audience')).toContainText(/Anonymous|ななしさん/, { timeout: 15_000 });
  await host.click('#leave');
});
