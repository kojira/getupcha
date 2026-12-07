import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { formatRoomFragment, hostFingerprint, newRoomSecret } from '../../src/room';
import { startTestRelay, type TestRelay } from './relay';

// Installable app (#14), against the production build (playwright.pwa.config.ts):
// the service worker, offline top screen, paste-a-link join, the update prompt,
// the screen wake lock, the launch queue, install and the iOS hint.
const SW_FILE = 'dist-e2e/sw.js';

let relay: TestRelay;
let originalSw: string;
test.beforeAll(async () => {
  relay = await startTestRelay();
  originalSw = readFileSync(SW_FILE, 'utf8');
});
test.afterAll(async () => {
  writeFileSync(SW_FILE, originalSw);
  await relay?.close();
});

async function newContext(browser: Browser, name: string, opts: { userAgent?: string; init?: () => void } = {}): Promise<BrowserContext> {
  const ctx = await browser.newContext({ userAgent: opts.userAgent, viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(
    ([relayUrl, n]) => {
      localStorage.setItem('nostr-call:relays', relayUrl);
      localStorage.setItem('nostr-call:name', n);
      localStorage.setItem('nostr-call:ice', '[]');
    },
    [relay.url, name] as const,
  );
  if (opts.init) await ctx.addInitScript(opts.init);
  return ctx;
}

async function openControlled(ctx: BrowserContext, url = './'): Promise<Page> {
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('pageerror', e.message));
  await page.goto(url);
  await page.waitForFunction(() => navigator.serviceWorker?.controller !== null, null, { timeout: 20_000 });
  return page;
}

async function hostRoom(browser: Browser): Promise<{ page: Page; invite: string }> {
  const page = await (await newContext(browser, 'Hana')).newPage();
  await page.goto('./');
  await page.click('#start-cta');
  await page.click('#go');
  await expect(page.locator('#leave')).toBeVisible();
  return { page, invite: page.url() };
}

test('the service worker registers, controls the page and precaches only the app shell', async ({ browser }) => {
  const ctx = await newContext(browser, 'Sue');
  const page = await openControlled(ctx);
  const info = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    const keys = await caches.keys();
    const cached = (await (await caches.open(keys[0])).keys()).map((r) => new URL(r.url).pathname).sort();
    return { scope: reg?.scope, script: navigator.serviceWorker.controller?.scriptURL, keys, cached };
  });
  expect(new URL(info.scope!).pathname).toBe('/');
  expect(new URL(info.script!).pathname).toBe('/sw.js');
  expect(info.keys).toHaveLength(1);
  expect(info.cached).toContain('/');
  expect(info.cached).toContain('/manifest.webmanifest');
  expect(info.cached).toContain('/icon-192.png');
  expect(info.cached).toContain('/sample/host.jpg');
  expect(info.cached.some((p) => /^\/assets\/index-.*\.js$/.test(p))).toBe(true);
  expect(info.cached).not.toContain('/client-metadata.json');
  expect(info.cached).not.toContain('/og.png');
  // Not intercepted: client-metadata.json comes from the network (no cache entry is made).
  await page.evaluate(() => fetch('/client-metadata.json').then((r) => r.json()));
  const after = await page.evaluate(async () => (await (await caches.open((await caches.keys())[0])).keys()).length);
  expect(after).toBe(info.cached.length);
  await ctx.close();
});

test('offline, the top screen still opens', async ({ browser }) => {
  const ctx = await newContext(browser, 'Sue');
  const page = await openControlled(ctx);
  await ctx.setOffline(true);
  await page.reload();
  await expect(page.locator('#start-cta')).toBeVisible();
  await page.click('#join-link-button');
  await expect(page.locator('#paste-link')).toBeVisible();
  // A path outside the shell is not served from the cache.
  const res = await page.evaluate(() => fetch('/og.png').then((r) => r.status, () => 'network error'));
  expect(res).toBe('network error');
  await ctx.setOffline(false);
  await ctx.close();
});

test('paste a room link (v2 and v1) on the top screen and join; the secret stays in the fragment', async ({ browser }) => {
  const host = await hostRoom(browser);
  const ctx = await newContext(browser, 'Sue');
  const page = await openControlled(ctx);
  // リンクで参加 opens the paste sheet.
  await page.click('#join-link-button');
  await expect(page.locator('#paste-sheet')).toBeVisible();
  await expect(page.locator('#paste-link')).toHaveAttribute('aria-label', /Room link|ルームのリンク/);

  // Not a room link: an error, no navigation.
  await page.fill('#paste-link', 'https://getupchat.app/?x=1');
  await page.click('#paste-go');
  await expect(page.locator('#paste-error')).toBeVisible();
  expect(new URL(page.url()).hash).toBe('');

  // A v1 link (any origin) opens its join screen.
  const v1 = '#' + formatRoomFragment({ v: 1, secret: crypto.getRandomValues(new Uint8Array(32)), hostPubkey: getPublicKey(generateSecretKey()), mode: 'anonymous', name: 'Old room' });
  await page.fill('#paste-link', `  https://example.invalid/${v1}  `);
  await page.keyboard.press('Enter');
  await expect(page.locator('#room-title')).toHaveText('Old room');
  expect(new URL(page.url()).hash).toBe(v1);
  await page.goBack();
  await page.click('#join-link-button');
  await expect(page.locator('#paste-link')).toBeVisible();

  // The host's v2 link, as copied: join and listen.
  await page.fill('#paste-link', host.invite);
  await page.click('#paste-go');
  await expect(page.locator('#room-peek')).toHaveAttribute('data-state', 'found', { timeout: 20_000 });
  const fragment = new URL(host.invite).hash;
  expect(new URL(page.url()).hash).toBe(fragment);
  expect(new URL(page.url()).search).toBe('');
  await page.click('#go');
  await expect(page.locator('#leave')).toBeVisible();
  await expect(host.page.locator('#listener-count')).toHaveText(/1/, { timeout: 20_000 });
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  expect(stored).not.toContain(fragment.slice(1, 23));
  await ctx.close();
  await host.page.context().close();
});

test('an update waits: no prompt and no reload in a room; after leaving, "Update available" and reload applies it', async ({ browser }) => {
  const ctx = await newContext(browser, 'Hana');
  const page = await openControlled(ctx);
  const oldScript = await page.evaluate(() => navigator.serviceWorker.controller!.scriptURL);
  await page.click('#start-cta');
  await page.click('#go');
  await expect(page.locator('#leave')).toBeVisible();
  await page.evaluate(() => ((window as any).__noReload = true));

  // A new build is deployed while in the room.
  writeFileSync(SW_FILE, originalSw.replace(/const VERSION = "([0-9a-f]+)";/, 'const VERSION = "$1-next";'));
  await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())!.update());
  await page.waitForFunction(async () => !!(await navigator.serviceWorker.getRegistration())?.waiting, null, { timeout: 20_000 });
  await page.waitForTimeout(1000);
  await expect(page.locator('#update-snackbar')).toBeHidden();
  expect(await page.evaluate(() => (window as any).__noReload)).toBe(true);
  await expect(page.locator('#leave')).toBeVisible();
  // The new worker installed its cache but did not take over: the old one still serves this page.
  const caches_ = () => page.evaluate(() => caches.keys());
  expect((await caches_()).some((k) => !k.endsWith('-next'))).toBe(true);
  expect(await page.evaluate(() => navigator.serviceWorker.controller!.scriptURL)).toBe(oldScript);
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())!.active!.state)).toBe('activated');

  // Leave: the prompt shows; reload takes the new version.
  await page.click('#leave');
  await expect(page.locator('#update-snackbar')).toBeVisible();
  await expect(page.locator('#update-snackbar-text')).toHaveText(/Update available|更新があります/);
  await Promise.all([page.waitForEvent('load'), page.click('#update-snackbar-action')]);
  await expect(page.locator('#start-cta')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__noReload)).toBeUndefined();
  // The new version is active and the old cache is gone.
  await expect.poll(async () => (await caches_()).every((k) => k.endsWith('-next'))).toBe(true);
  await expect(page.locator('#update-snackbar')).toBeHidden();
  writeFileSync(SW_FILE, originalSw);
  await ctx.close();
});

test('screen wake lock: requested in the room, re-acquired on visibilitychange, released on leave', async ({ browser }) => {
  const ctx = await newContext(browser, 'Hana', {
    init: () => {
      const log: string[] = ((window as any).__wakeLog = []);
      const sentinels: any[] = ((window as any).__wakeSentinels = []);
      Object.defineProperty(navigator, 'wakeLock', {
        configurable: true,
        value: {
          request: async (type: string) => {
            log.push('request:' + type);
            const s = { released: false, release: async () => ((s.released = true), log.push('release')) };
            sentinels.push(s);
            return s;
          },
        },
      });
    },
  });
  const page = await ctx.newPage();
  await page.goto('./');
  expect(await page.evaluate(() => (window as any).__wakeLog)).toEqual([]);
  await page.click('#start-cta');
  await page.click('#go');
  await expect(page.locator('#leave')).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as any).__wakeLog)).toEqual(['request:screen']);
  // The browser drops the lock when the page is hidden; coming back asks again.
  await page.evaluate(() => {
    (window as any).__wakeSentinels[0].released = true;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => page.evaluate(() => (window as any).__wakeLog)).toEqual(['request:screen', 'request:screen']);
  await page.click('#leave');
  await expect.poll(() => page.evaluate(() => (window as any).__wakeLog)).toEqual(['request:screen', 'request:screen', 'release']);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as any).__wakeLog)).toHaveLength(3);
  await ctx.close();
});

test('a room link launched into the installed app: opens on the top screen; in a room it asks before leaving', async ({ browser }) => {
  const ctx = await newContext(browser, 'Hana', {
    init: () => {
      Object.defineProperty(window, 'launchQueue', { configurable: true, value: { setConsumer: (cb: unknown) => ((window as any).__launch = cb) } });
    },
  });
  const page = await ctx.newPage();
  await page.goto('./');
  const other = '#' + formatRoomFragment({ v: 2, secret: newRoomSecret(), hostFp: hostFingerprint(getPublicKey(generateSecretKey())) });
  await page.evaluate((u) => (window as any).__launch({ targetURL: u }), 'https://getupchat.app/' + other);
  await expect(page.locator('#room-peek')).toBeVisible();
  expect(new URL(page.url()).hash).toBe(other);

  await page.click('#home-logo');
  await page.click('#start-cta');
  await page.click('#go');
  await expect(page.locator('#leave')).toBeVisible();
  const own = new URL(page.url()).hash;
  // The room's own link: nothing happens.
  await page.evaluate((u) => (window as any).__launch({ targetURL: u }), 'https://getupchat.app/' + own);
  await page.waitForTimeout(300);
  await expect(page.locator('#launch-snackbar')).toBeHidden();
  // Another room: a snackbar; Join asks to leave; cancel keeps the room.
  await page.evaluate((u) => (window as any).__launch({ targetURL: u }), 'https://getupchat.app/' + other);
  await expect(page.locator('#launch-snackbar-text')).toHaveText(/another room|別の部屋/);
  await page.click('#launch-snackbar-action');
  await page.click('#confirm-cancel');
  await expect(page.locator('#leave')).toBeVisible();
  await page.evaluate((u) => (window as any).__launch({ targetURL: u }), 'https://getupchat.app/' + other);
  await page.click('#launch-snackbar-action');
  await page.click('#confirm-ok');
  await expect(page.locator('#room-peek')).toBeVisible();
  expect(new URL(page.url()).hash).toBe(other);
  await ctx.close();
});

test('install: the top screen shows the install button once the browser offers it', async ({ browser }) => {
  const ctx = await newContext(browser, 'Sue');
  const page = await ctx.newPage();
  await page.goto('./');
  // In the settings sheet, only while the browser offers it.
  await page.click('#settings-button');
  await expect(page.locator('#install-button')).toBeHidden();
  await page.evaluate(() => {
    const e = new Event('beforeinstallprompt', { cancelable: true }) as any;
    e.prompt = async () => ((window as any).__prompted = true);
    e.userChoice = Promise.resolve({ outcome: 'accepted' });
    dispatchEvent(e);
  });
  await expect(page.locator('#install-button')).toBeVisible();
  await expect(page.locator('#install-button')).toHaveAttribute('aria-label', /Install the app|アプリをインストール/);
  await page.click('#install-button');
  expect(await page.evaluate(() => (window as any).__prompted)).toBe(true);
  await expect(page.locator('#install-button')).toBeHidden();
  await ctx.close();
});

test('iOS Safari (not installed): a dismissible Add to Home Screen hint; not in other iOS browsers', async ({ browser }) => {
  const safari =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
  const ctx = await newContext(browser, 'Sue', { userAgent: safari });
  const page = await ctx.newPage();
  await page.goto('./');
  await expect(page.locator('#ios-install-hint')).toBeVisible();
  await expect(page.locator('#ios-install-hint')).toHaveText(/Add to Home Screen|ホーム画面に追加/);
  await page.click('#ios-hint-close');
  await expect(page.locator('#ios-install-hint')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('#start-cta')).toBeVisible();
  await expect(page.locator('#ios-install-hint')).toHaveCount(0);
  await ctx.close();

  const chrome = safari.replace('Version/18.0', 'CriOS/130.0.0.0');
  const ctx2 = await newContext(browser, 'Sue', { userAgent: chrome });
  const page2 = await ctx2.newPage();
  await page2.goto('./');
  await expect(page2.locator('#start-cta')).toBeVisible();
  await expect(page2.locator('#ios-install-hint')).toHaveCount(0);
  await ctx2.close();
});
