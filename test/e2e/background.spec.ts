import { expect, test, type Browser, type Page } from '@playwright/test';
import { cartoonPng, gradientPng } from './png';
import { startTestRelay, type TestRelay } from './relay';
import { approveHand } from './ui';

// Room background: the host picks it, everyone (listeners over the feed link,
// speakers over the mesh link) shows the same verified image; removing it clears it for everyone; late joiners get it.
let relay: TestRelay;
test.beforeAll(async () => {
  relay = await startTestRelay({ requireAuth: true });
});
test.afterAll(async () => {
  await relay?.close();
});

async function openPage(browser: Browser, name: string, url = './'): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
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

/** What the page shows: the hash of the verified image behind the room, and whether the layer has a background image. */
const shown = (page: Page) =>
  page.evaluate(() => {
    const layer = document.getElementById('room-bg');
    return {
      hash: (window as any).__nostrCall?.backgroundHash() ?? null,
      layerHash: layer && !layer.hidden ? (layer.dataset.hash ?? null) : null,
      image: layer && !layer.hidden ? getComputedStyle(layer).backgroundImage : 'none',
    };
  });

async function expectBackground(page: Page, hash: string | null) {
  await expect.poll(async () => (await shown(page)).hash, { timeout: 20_000 }).toBe(hash);
  const s = await shown(page);
  expect(s.layerHash).toBe(hash);
  if (hash) expect(s.image).toMatch(/^url\("blob:/);
  else expect(s.image).toBe('none');
}

async function pickBackground(host: Page, png: Buffer): Promise<string> {
  await host.click('#bg-button');
  const before = (await host.locator('#bg-preview').getAttribute('data-hash')) ?? '';
  await host.setInputFiles('#bg-file', { name: 'bg.png', mimeType: 'image/png', buffer: png });
  await expect(host.locator('#bg-preview')).toBeVisible();
  await expect(host.locator('#bg-preview')).not.toHaveAttribute('data-hash', before);
  const hash = await host.locator('#bg-preview').getAttribute('data-hash');
  await host.click('#bg-sheet-close');
  expect(hash).toMatch(/^[0-9a-f]{64}$/);
  return hash!;
}

test('the host sets a background; a listener and a speaker show the same one; removing clears it; a late listener gets it', async ({ browser }) => {
  const host = await openPage(browser, 'Hana');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const invite = host.url();
  const lia = await openPage(browser, 'Lia', invite);
  await lia.click('#go');
  const sam = await openPage(browser, 'Sam', invite);
  await sam.click('#go');
  await expect.poll(() => host.evaluate(() => (window as any).__nostrCall.peerViews().filter((p: any) => p.state === 'connected').length), { timeout: 20_000 }).toBe(2);

  // Big enough to need several chunks even after re-encoding.
  const first = await pickBackground(host, gradientPng(1600, 1000, 0));
  const size = await host.evaluate(() => (window as any).__nostrCall['bg'].bytes.length);
  expect(size).toBeLessThanOrEqual(150 * 1024);
  expect(size).toBeGreaterThan(16 * 1024); // several chunks
  const dims = await host.evaluate(() => (window as any).__nostrCall['bg'].announce);
  expect(Math.max(dims.w, dims.h)).toBeLessThanOrEqual(1280);
  await expectBackground(host, first);
  await expectBackground(lia, first);
  await expectBackground(sam, first);

  // Sam goes on stage (mesh link with the host); a new background then reaches Sam over the mesh link.
  await sam.click('#hand');
  await approveHand(host, 'Sam');
  await sam.click('#start-speaking');
  await expect.poll(() => sam.evaluate(() => (window as any).__nostrCall.selfView().stage), { timeout: 30_000 }).toBe('live');
  const second = await pickBackground(host, gradientPng(900, 1400, 1));
  expect(second).not.toBe(first);
  await expectBackground(host, second);
  await expectBackground(lia, second);
  await expectBackground(sam, second);
  expect(await sam.evaluate(() => (window as any).__nostrCall.peerViews().find((p: any) => p.role === 'host').link)).toBe('mesh');

  // Removing it clears it for everyone.
  await host.click('#bg-button');
  await host.click('#bg-remove');
  await host.click('#bg-sheet-close');
  await expectBackground(host, null);
  await expectBackground(lia, null);
  await expectBackground(sam, null);

  // Set again (from the cache on the others' side), then a late listener gets it over its new feed link.
  const third = await pickBackground(host, gradientPng(1200, 800, 2));
  await expectBackground(lia, third);
  await expectBackground(sam, third);
  const late = await openPage(browser, 'Late', invite);
  await late.click('#go');
  await expectBackground(late, third);
});

test('a background picked on the create screen is there from the start', async ({ browser }) => {
  const host = await openPage(browser, 'Hana');
  // A visible row on the create screen, not hidden in Settings.
  await expect(host.locator('#bg-picker')).toBeVisible();
  await expect(host.locator('#bg-choose')).toBeVisible();
  await expect(host.locator('#bg-remove')).toBeHidden();
  await host.setInputFiles('#bg-file', { name: 'bg.png', mimeType: 'image/png', buffer: gradientPng(800, 600, 1) });
  await expect(host.locator('#bg-preview')).toBeVisible();
  await expect(host.locator('#bg-preview')).not.toHaveAttribute('data-hash', '');
  const hash = (await host.locator('#bg-preview').getAttribute('data-hash'))!;
  await expect(host.locator('#bg-remove')).toBeVisible();
  await host.click('#go');
  await expectBackground(host, hash);
  const lia = await openPage(browser, 'Lia', host.url());
  await lia.click('#go');
  await expectBackground(lia, hash);
  // Listeners have no picker and no background button.
  await expect(lia.locator('#bg-button')).toBeHidden();
  await lia.click('#info-button');
  await expect(lia.locator('#bg-picker')).toHaveCount(0);
});

/** What the bg layer looks like: computed fit and the scrim (its strength and opacity). */
const layerLook = (page: Page) =>
  page.evaluate(() => {
    const layer = document.getElementById('room-bg')!;
    const cs = getComputedStyle(layer);
    return {
      fit: layer.dataset.fit ?? null,
      size: cs.backgroundSize,
      repeat: cs.backgroundRepeat,
      colour: cs.backgroundColor,
      scrim: layer.dataset.scrim ?? null,
      scrimOpacity: getComputedStyle(layer, '::after').opacity,
    };
  });

test('fit and scrim: the host picks a square image, Whole + light scrim; a listener renders the same; Tile follows', async ({ browser }) => {
  const host = await openPage(browser, 'Hana');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const lia = await openPage(browser, 'Lia', host.url());
  await lia.click('#go');
  await expect.poll(() => host.evaluate(() => (window as any).__nostrCall.peerViews().filter((p: any) => p.state === 'connected').length), { timeout: 20_000 }).toBe(1);

  await expect(host.locator('#bg-button')).toBeVisible();
  await expect(host.locator('#bg-button')).toHaveAttribute('aria-label', /.+/);
  await host.click('#bg-button');
  await expect(host.locator('#bg-sheet')).toBeVisible();
  await host.setInputFiles('#bg-file', { name: 'cat.png', mimeType: 'image/png', buffer: cartoonPng(900) });
  await expect(host.locator('#bg-preview')).not.toHaveAttribute('data-hash', '');
  const hash = (await host.locator('#bg-preview').getAttribute('data-hash'))!;
  // Kept whole: square stays square.
  const dims = await host.evaluate(() => (window as any).__nostrCall['bg'].announce);
  expect(dims.w).toBe(dims.h);
  expect(dims.fill).toMatch(/^#[0-9a-f]{6}$/);
  await host.click('label[for="bg-fit-contain"]');
  await host.click('label[for="bg-scrim-light"]');
  // Live preview for the host, behind the sheet.
  await expect.poll(async () => (await layerLook(host)).size).toBe('contain');
  await host.click('#bg-sheet-close');

  await expectBackground(lia, hash);
  await expect.poll(async () => (await layerLook(lia)).fit, { timeout: 20_000 }).toBe('contain');
  const h = await layerLook(host);
  const l = await layerLook(lia);
  expect(l).toEqual(h);
  expect(l).toMatchObject({ size: 'contain', repeat: 'no-repeat', scrim: 'light' });
  expect(l.colour).not.toBe('rgba(0, 0, 0, 0)'); // letterbox fill from the host
  const medium = await lia.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--room-bg-scrim-medium').trim());
  expect(Number(l.scrimOpacity)).toBeLessThan(Number(medium));

  // Tile: the listener follows (same image, no new transfer).
  await host.click('#bg-button');
  await host.click('label[for="bg-fit-tile"]');
  await host.click('#bg-sheet-close');
  await expect.poll(async () => (await layerLook(lia)).fit, { timeout: 20_000 }).toBe('tile');
  expect((await layerLook(lia)).repeat).toBe('repeat');
  expect((await layerLook(lia)).size).toBe((await layerLook(host)).size);
  expect(await lia.evaluate(() => (window as any).__nostrCall.backgroundHash())).toBe(hash);
});
