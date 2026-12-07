import { expect, test, type Browser, type Page } from '@playwright/test';
import { startTestRelay, type TestRelay } from './relay';
import { approveHand, openAdvanced, toStartStep } from './ui';

// Video broadcast (#12): the host's camera goes to listeners on the feed and fills the whole room (live-stream layout)
// while the host chooses full screen; the host can switch to a stage tile and back, and switch cameras (replaceTrack).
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

const callOf = (page: Page, f: string) => page.evaluate((fn) => (window as any).__nostrCall[fn](), f);

/** The tile filling the room behind everything, if any: its size and the video's natural size. */
const stageVideo = (page: Page) =>
  page.evaluate(() => {
    const tile = document.querySelector<HTMLElement>('#app.video-full .tile.stage-video');
    if (!tile) return null;
    const r = tile.getBoundingClientRect();
    const v = tile.querySelector('video')!;
    return { w: Math.round(r.width), h: Math.round(r.height), vw: v.videoWidth, vh: v.videoHeight, playing: !v.paused && v.readyState >= 2 };
  });

const inboundVideoBytes = (page: Page) =>
  page.evaluate(async () => {
    let bytes = 0;
    for (const pc of (window as any).__pcs as RTCPeerConnection[]) {
      (await pc.getStats()).forEach((r: any) => {
        if (r.type === 'inbound-rtp' && r.kind === 'video') bytes += r.bytesReceived ?? 0;
      });
    }
    return bytes;
  });

test('host video: full screen for listeners by default, the host toggles tiles, audio-only rooms unchanged', async ({ browser }) => {
  const host = await openPage(browser, 'Hana');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const lia = await openPage(browser, 'Lia', host.url(), true);
  await lia.addInitScript(() => {
    const pcs: RTCPeerConnection[] = ((window as any).__pcs = []);
    const Orig = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends Orig {
      constructor(c?: RTCConfiguration) {
        super(c);
        pcs.push(this);
      }
    } as typeof RTCPeerConnection;
  });
  await lia.reload();
  await lia.click('#go');
  await expect.poll(() => host.evaluate(() => (window as any).__nostrCall.peerViews().filter((p: any) => p.state === 'connected').length), { timeout: 20_000 }).toBe(1);

  // Audio only: the normal room, no video tools.
  for (const p of [host, lia]) {
    await expect(p.locator('#app')).not.toHaveClass(/video-full/);
    await expect(p.locator('#video-tools')).toBeHidden();
  }
  expect((await callOf(host, 'selfView')).hostVideo).toBe('off');
  // The feed carries a video sender with no track while the camera is off.
  expect(await callOf(host, 'feedVideo')).toEqual([expect.objectContaining({ track: null })]);

  // Camera on: full screen by default, on the host and (over the feed) on the listener.
  await host.click('#camera');
  await expect(host.locator('#app')).toHaveClass(/video-full/);
  await expect(host.locator('#video-layout')).toBeVisible();
  await expect(host.locator('#video-layout')).toHaveAttribute('aria-pressed', 'true');
  await expect(host.locator('#video-layout')).toHaveAttribute('aria-label', /.+/);
  await expect(host.locator('#local-tile')).toHaveClass(/stage-video/);
  await expect.poll(() => callOf(host, 'feedVideo').then((v: any[]) => v[0]?.track), { timeout: 10_000 }).not.toBeNull();
  const enc = (await callOf(host, 'feedVideo'))[0];
  expect(enc.maxBitrate).toBe(400_000);
  expect(enc.scale).toBeGreaterThanOrEqual(1);

  await expect(lia.locator('#app')).toHaveClass(/video-full/, { timeout: 20_000 });
  await expect.poll(() => stageVideo(lia), { timeout: 20_000 }).toMatchObject({ w: 390, h: 844, playing: true });
  await expect.poll(() => inboundVideoBytes(lia), { timeout: 15_000 }).toBeGreaterThan(5000);
  // Listeners see no host-only controls; the overlays are over the video, the chat input still works.
  await expect(lia.locator('#video-tools')).toBeHidden();
  await expect(lia.locator('#chat-input')).toBeVisible();
  await expect(lia.locator('#controls')).toBeVisible();
  // White text over the video in both schemes (the overlays use the dark colour roles).
  const titleColor = await lia.evaluate(() => getComputedStyle(document.getElementById('room-title')!).color);
  expect(titleColor).toBe('rgb(255, 255, 255)');
  // Tapping the full-screen video does not open the old in-page full screen.
  await lia.locator('.tile.stage-video video').click({ force: true });
  await expect(lia.locator('.tile.fullscreen')).toHaveCount(0);

  // Clear view: only the video (and the eye button to come back).
  await lia.click('#clear-view');
  await expect(lia.locator('#chat-input')).not.toBeVisible();
  await expect(lia.locator('.room-bar')).toHaveCSS('visibility', 'hidden');
  await expect(lia.locator('#clear-view')).toBeVisible();
  await expect.poll(() => stageVideo(lia)).toMatchObject({ w: 390, h: 844 });
  await lia.click('#clear-view');
  await expect(lia.locator('#chat-input')).toBeVisible();

  // The host switches to a stage tile: everyone follows; the video stays.
  await host.click('#video-layout');
  await expect(host.locator('#video-layout')).toHaveAttribute('aria-pressed', 'false');
  for (const p of [host, lia]) await expect(p.locator('#app')).not.toHaveClass(/video-full/, { timeout: 20_000 });
  await expect(lia.locator('.tile.has-video[data-role="host"]')).toBeVisible();
  expect((await callOf(lia, 'selfView')).hostVideo).toBe('tiles');
  // And back to full screen.
  await host.click('#video-layout');
  await expect(lia.locator('#app')).toHaveClass(/video-full/, { timeout: 20_000 });

  // Camera off: back to the audio room for everyone; audio still flows.
  await host.click('#camera');
  for (const p of [host, lia]) await expect(p.locator('#app')).not.toHaveClass(/video-full/, { timeout: 20_000 });
  await expect(lia.locator('.tile.has-video')).toHaveCount(0);
  expect(await callOf(host, 'feedVideo')).toEqual([expect.objectContaining({ track: null })]);
  // Turning it on again starts in full screen.
  await host.click('#camera');
  await expect(lia.locator('#app')).toHaveClass(/video-full/, { timeout: 20_000 });
});

test('camera choice: the list and the front/back flip switch cameras with replaceTrack; a speaker keeps its tile', async ({ browser }) => {
  const host = await openPage(browser, 'Hana', './', true);
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const sam = await openPage(browser, 'Sam', host.url());
  await sam.click('#go');
  await sam.click('#hand');
  await approveHand(host, 'Sam');
  await sam.click('#start-speaking');
  await expect.poll(() => host.evaluate(() => (window as any).__nostrCall.peerViews().find((p: any) => p.profile.name === 'Sam')?.state), { timeout: 30_000 }).toBe('connected');

  // The host's mic on, so its audio to Sam can be measured across the camera switch.
  await host.click('#mute');
  await expect(host.locator('#mute')).toHaveAttribute('data-muted', 'false');
  await host.click('#camera');
  await expect(host.locator('#app')).toHaveClass(/video-full/);
  // The speaker sees the host's mesh video full screen too.
  await expect(sam.locator('#app')).toHaveClass(/video-full/, { timeout: 20_000 });
  await expect.poll(() => callOf(host, 'meshVideo').then((v: any[]) => v[0]), { timeout: 10_000 }).not.toBeNull();
  const first = (await callOf(host, 'meshVideo'))[0];
  // Front camera (or a desktop one): mirrored self view.
  await expect(host.locator('#local-tile')).toHaveClass(/mirrored/);

  // The camera list: one fake camera, checked; picking it again changes nothing.
  await expect(host.locator('#camera-pick')).toHaveAttribute('aria-label', /.+/);
  await host.click('#camera-pick');
  await expect(host.locator('#camera-sheet')).toBeVisible();
  await expect(host.locator('#camera-list input[type="radio"]')).toHaveCount(1);
  await expect(host.locator('#camera-list input[type="radio"]')).toBeChecked();
  await host.click('#camera-sheet-close');

  // Flip (touch device): a new track replaces the old one on the mesh and the feeds, no renegotiation, audio kept.
  await expect(host.locator('#camera-flip')).toBeVisible();
  const audioBefore = await callOf(sam, 'inboundAudioBytes').then((b: any) => Object.values(b).reduce((a: number, x: any) => a + x, 0));
  await host.click('#camera-flip');
  await expect.poll(() => callOf(host, 'meshVideo').then((v: any[]) => v[0]), { timeout: 10_000 }).not.toBe(first);
  expect((await callOf(host, 'meshVideo'))[0]).not.toBeNull();
  await expect(host.locator('#app')).toHaveClass(/video-full/);
  await expect.poll(() => host.evaluate(() => JSON.parse(localStorage.getItem('nostr-call:camera') ?? '{}').facing)).toBe('environment');
  await expect
    .poll(() => callOf(sam, 'inboundAudioBytes').then((b: any) => Object.values(b).reduce((a: number, x: any) => a + x, 0)), { timeout: 10_000 })
    .toBeGreaterThan(audioBefore as number);
  await expect.poll(() => stageVideo(sam), { timeout: 20_000 }).toMatchObject({ playing: true });

  // A speaker's camera stays a small tile over the host's full-screen video.
  await sam.click('#camera');
  await expect(host.locator('.tile.has-video:not(.stage-video)')).toHaveCount(1, { timeout: 20_000 });
  await expect(host.locator('#app')).toHaveClass(/video-full/);
  await expect(sam.locator('#video-layout')).toBeHidden();
});
