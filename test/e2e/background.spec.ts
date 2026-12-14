import { expect, test, type Browser, type Page } from '@playwright/test';
import { cartoonPng, gradientPng } from './png';
import { startTestRelay, type TestRelay } from './relay';
import { approveHand, openAdvanced, toStartStep } from './ui';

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
  if (!new URL(page.url()).hash) await toStartStep(page);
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

/** Picks a file in the open background sheet; the crop editor opens on the whole image, Apply keeps it whole. */
async function chooseFile(host: Page, png: Buffer) {
  await host.setInputFiles('#bg-file', { name: 'bg.png', mimeType: 'image/png', buffer: png });
  await expect(host.locator('#crop-dialog')).toBeVisible();
  await host.click('#crop-apply');
  await expect(host.locator('#crop-dialog')).toHaveCount(0);
}

async function pickBackground(host: Page, png: Buffer): Promise<string> {
  await host.click('#bg-button');
  const before = (await host.locator('#bg-preview').getAttribute('data-hash')) ?? '';
  await chooseFile(host, png);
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
  // A visible row on the create screen, not hidden in Settings; it opens the background sheet.
  await openAdvanced(host);
  await expect(host.locator('#bg-start-row')).toBeVisible();
  await expect(host.locator('#bg-row-thumb')).toBeHidden();
  await openAdvanced(host);
  await host.click('#bg-open');
  await expect(host.locator('#bg-sheet')).toBeVisible();
  await expect(host.locator('#bg-choose')).toBeVisible();
  await expect(host.locator('#bg-remove')).toBeHidden();
  await expect(host.locator('#bg-crop')).toBeHidden();
  await chooseFile(host, gradientPng(800, 600, 1));
  await expect(host.locator('#bg-preview')).not.toHaveAttribute('data-hash', '');
  const hash = (await host.locator('#bg-preview').getAttribute('data-hash'))!;
  await expect(host.locator('#bg-remove')).toBeVisible();
  await expect(host.locator('#bg-crop')).toBeVisible();
  await host.click('#bg-sheet-close');
  await expect(host.locator('#bg-row-thumb')).toHaveAttribute('data-hash', hash);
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
  await chooseFile(host, cartoonPng(900));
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
  // Fit and scrim are two changes (two hellos): wait until the listener shows both.
  const h = await layerLook(host);
  await expect.poll(() => layerLook(lia), { timeout: 20_000 }).toEqual(h);
  const l = await layerLook(lia);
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

/** Drags with the mouse from one point to another in small steps. */
async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
}

/** In the open crop editor: drags the bottom-right corner to the centre of the image (the top-left quadrant of a square). */
async function cropTopLeftQuadrant(host: Page) {
  await expect(host.locator('#crop-box')).toHaveAttribute('data-crop', /^0,0,\d+,\d+$/);
  const img = (await host.locator('#crop-image').boundingBox())!;
  const se = (await host.locator('#crop-handle-se').boundingBox())!;
  await drag(host, { x: se.x + se.width / 2, y: se.y + se.height / 2 }, { x: img.x + img.width / 2, y: img.y + img.height / 2 });
}

/** The natural size of the image a page shows behind the room (decoded from its verified blob). */
const shownSize = (page: Page) =>
  page.evaluate(async () => {
    const layer = document.getElementById('room-bg')!;
    const url = layer.dataset.url;
    if (!url) return null;
    const img = new Image();
    img.src = url;
    await img.decode();
    return { w: img.naturalWidth, h: img.naturalHeight };
  });

test('crop: the host crops a square image to its top-left quadrant; a listener gets only that part; a fit change follows without a resend', async ({ browser }) => {
  const host = await openPage(browser, 'Hana');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const lia = await openPage(browser, 'Lia', host.url());
  await lia.click('#go');
  await expect.poll(() => host.evaluate(() => (window as any).__nostrCall.peerViews().filter((p: any) => p.state === 'connected').length), { timeout: 20_000 }).toBe(1);

  await host.click('#bg-button');
  await host.setInputFiles('#bg-file', { name: 'cat.png', mimeType: 'image/png', buffer: cartoonPng(800) });
  await expect(host.locator('#crop-dialog')).toBeVisible();
  // The editor shows the original with the frame on the whole image; corner hit areas are at least 24px.
  await expect(host.locator('#crop-box')).toHaveAttribute('data-crop', '0,0,800,800');
  const handle = (await host.locator('#crop-handle-nw').boundingBox())!;
  expect(Math.min(handle.width, handle.height)).toBeGreaterThanOrEqual(24);
  await cropTopLeftQuadrant(host);
  const crop = (await host.locator('#crop-box').getAttribute('data-crop'))!.split(',').map(Number);
  expect(crop[0]).toBe(0);
  expect(crop[1]).toBe(0);
  expect(Math.abs(crop[2] - 400)).toBeLessThanOrEqual(8);
  expect(Math.abs(crop[3] - 400)).toBeLessThanOrEqual(8);
  await host.click('#crop-apply');
  await expect(host.locator('#crop-dialog')).toHaveCount(0);
  await expect(host.locator('#bg-preview')).not.toHaveAttribute('data-hash', '');
  const hash = (await host.locator('#bg-preview').getAttribute('data-hash'))!;
  const announce = await host.evaluate(() => (window as any).__nostrCall['bg'].announce);
  expect([announce.w, announce.h]).toEqual([crop[2], crop[3]]);

  // The listener gets an image of the crop's size (and aspect), not the whole picture.
  await expectBackground(lia, hash);
  const got = (await shownSize(lia))!;
  expect(got).toEqual({ w: crop[2], h: crop[3] });

  // Re-crop without picking again: the editor opens on the original with the last crop; Reset = the whole image, a new hash.
  await host.click('#bg-crop');
  await expect(host.locator('#crop-box')).toHaveAttribute('data-crop', crop.join(','));
  await host.click('label[for="crop-aspect-16:9"]');
  const wide = (await host.locator('#crop-box').getAttribute('data-crop'))!.split(',').map(Number);
  expect(wide[2] / wide[3]).toBeCloseTo(16 / 9, 1);
  await host.click('#crop-reset');
  await expect(host.locator('#crop-box')).toHaveAttribute('data-crop', '0,0,800,800');
  // Cancel keeps the current crop.
  await host.click('#crop-cancel');
  expect(await host.locator('#bg-preview').getAttribute('data-hash')).toBe(hash);

  // Fit = tile (and a tile size): the same image, the listener redraws from its copy.
  const sendsBefore = await host.evaluate(() => [...(window as any).__nostrCall['peers'].values()].map((p: any) => p.bgSends).reduce((a: number, b: number) => a + b, 0));
  await host.click('label[for="bg-fit-tile"]');
  await expect(host.locator('#bg-tile')).toBeVisible();
  await host.click('label[for="bg-tile-small"]');
  await host.click('#bg-sheet-close');
  expect(await host.locator('#bg-preview').getAttribute('data-hash')).toBe(hash);
  await expect.poll(async () => (await layerLook(lia)).fit, { timeout: 20_000 }).toBe('tile');
  await expect.poll(async () => (await layerLook(lia)).size).toBe((await layerLook(host)).size);
  expect((await layerLook(lia)).repeat).toBe('repeat');
  expect(await lia.evaluate(() => (window as any).__nostrCall.backgroundHash())).toBe(hash);
  const sendsAfter = await host.evaluate(() => [...(window as any).__nostrCall['peers'].values()].map((p: any) => p.bgSends).reduce((a: number, b: number) => a + b, 0));
  expect(sendsAfter).toBe(sendsBefore);
});

test('pre-broadcast: crop + whole + scrim set on the create screen (with the room preview); a joining listener sees them', async ({ browser }) => {
  const host = await openPage(browser, 'Hana');
  await openAdvanced(host);
  await host.click('#bg-open');
  await expect(host.locator('#bg-look')).toBeVisible();
  await host.setInputFiles('#bg-file', { name: 'cat.png', mimeType: 'image/png', buffer: cartoonPng(800) });
  await cropTopLeftQuadrant(host);
  const crop = (await host.locator('#crop-box').getAttribute('data-crop'))!.split(',').map(Number);
  await host.click('#crop-apply');
  await expect(host.locator('#bg-preview')).not.toHaveAttribute('data-hash', '');
  await host.click('label[for="bg-fit-contain"]');
  await host.click('label[for="bg-scrim-strong"]');
  // The preview frame shows the same look.
  const look = host.locator('#bg-look .room-bg');
  await expect(look).toHaveAttribute('data-fit', 'contain');
  await expect(look).toHaveAttribute('data-scrim', 'strong');
  const hash = (await host.locator('#bg-preview').getAttribute('data-hash'))!;
  await host.click('#bg-sheet-close');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();

  const lia = await openPage(browser, 'Lia', host.url());
  await lia.click('#go');
  await expectBackground(lia, hash);
  await expect.poll(async () => (await layerLook(lia)).fit, { timeout: 20_000 }).toBe('contain');
  expect((await layerLook(lia)).scrim).toBe('strong');
  expect(await shownSize(lia)).toEqual({ w: crop[2], h: crop[3] });
  // The host can still re-crop in the room (the original came along).
  await host.click('#bg-button');
  await expect(host.locator('#bg-crop')).toBeVisible();
});
