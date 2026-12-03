import { expect, test, type Page } from '@playwright/test';
import { startTestRelay, type TestRelay } from './relay';

let relay: TestRelay;

test.beforeAll(async () => {
  relay = await startTestRelay({ requireAuth: true });
});
test.afterAll(async () => {
  await relay?.close();
});

async function openPage(browser: import('@playwright/test').Browser, name: string, url = './'): Promise<Page> {
  const ctx = await browser.newContext();
  // Point the app at the local relay only; no public relays in tests. No STUN needed on one host.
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

async function connectedPeers(page: Page) {
  return page.evaluate(() => {
    const call = (window as any).__nostrCall;
    if (!call) return { connected: 0, withAudio: 0 };
    const peers = call.peerViews();
    return {
      connected: peers.filter((p: any) => p.state === 'connected').length,
      withAudio: peers.filter((p: any) => p.stream && p.stream.getAudioTracks().length > 0).length,
    };
  });
}

test('three browsers form a voice mesh over a local relay', async ({ browser }) => {
  const host = await openPage(browser, 'Alice');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const invite = host.url();
  expect(invite).toMatch(/#[A-Za-z0-9_-]{43}\.[0-9a-f]{64}$/);

  const bob = await openPage(browser, 'Bob', invite);
  const carol = await openPage(browser, 'Carol', invite);
  await bob.click('#go');
  await carol.click('#go');

  const pages = [host, bob, carol];
  for (const page of pages) {
    await expect.poll(() => connectedPeers(page), { timeout: 60_000 }).toEqual({ connected: 2, withAudio: 2 });
  }

  // Audio actually flows from both peers on every page.
  for (const page of pages) {
    await expect
      .poll(
        async () => {
          const bytes: Record<string, number> = await page.evaluate(() => (window as any).__nostrCall.inboundAudioBytes());
          const vals = Object.values(bytes);
          return vals.length === 2 && vals.every((b) => b > 1000);
        },
        { timeout: 20_000 },
      )
      .toBe(true);
  }

  // Tiles show names and the connected state.
  await expect(host.locator('.tile[data-state="connected"]')).toHaveCount(3);
  await expect(host.locator('#tiles')).toContainText('Bob');
  await expect(host.locator('#tiles')).toContainText('Carol');

  // Camera toggle renegotiates and the others see video.
  await bob.click('#camera');
  await expect.poll(() => host.evaluate(() => (window as any).__nostrCall.peerViews().filter((p: any) => p.hasVideo).length), { timeout: 20_000 }).toBe(1);

  // Leaving sends bye: the others drop to one peer.
  await carol.click('#leave');
  await expect.poll(() => connectedPeers(host), { timeout: 15_000 }).toEqual({ connected: 1, withAudio: 1 });
  await expect.poll(() => connectedPeers(bob), { timeout: 15_000 }).toEqual({ connected: 1, withAudio: 1 });
});

test('a pair with no direct path shows "Couldn\'t connect"', async ({ browser }) => {
  const host = await openPage(browser, 'Dave');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  // Simulate a network with no direct path: this page may only use relay
  // candidates, and there is no TURN server, so ICE can never succeed.
  const blocked = await openPage(browser, 'Erin', host.url());
  await blocked.evaluate(() => {
    const Orig = RTCPeerConnection;
    (window as any).RTCPeerConnection = function (cfg: RTCConfiguration) {
      return new Orig({ ...cfg, iceTransportPolicy: 'relay' });
    };
    (window as any).RTCPeerConnection.prototype = Orig.prototype;
  });
  await blocked.click('#go');
  const banner = /Couldn't connect to (Erin|Dave) \(no direct path\)|さんとつながりませんでした/;
  await expect(host.locator('.banner.error')).toHaveText(banner, { timeout: 60_000 });
  await expect(blocked.locator('.banner.error')).toHaveText(banner, { timeout: 60_000 });
  await expect(host.locator('.tile[data-state="failed"] .retry')).toBeVisible();
});
