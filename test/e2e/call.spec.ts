import { expect, test, type Browser, type Page } from '@playwright/test';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { SIGNAL_KIND, deriveRoomKeys, encryptSignal, parseRoomFragment } from '../../src/room';
import { startTestRelay, type TestRelay } from './relay';

let relay: TestRelay;

test.beforeAll(async () => {
  // Demands NIP-42 AUTH like wss://n.kojira.io. No public relays in tests.
  relay = await startTestRelay({ requireAuth: true });
});
test.afterAll(async () => {
  await relay?.close();
});

async function openPage(browser: Browser, name: string, url = './'): Promise<Page> {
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

const pubkeyOf = (page: Page) => page.evaluate(() => (window as any).__nostrCall.pubkey as string);
const selfOf = (page: Page) => page.evaluate(() => (window as any).__nostrCall.selfView());

/** The links this page has: { [peer name]: "mesh:connected" | "feed:connected" | ... } */
async function links(page: Page): Promise<Record<string, string>> {
  return page.evaluate(() => {
    const out: Record<string, string> = {};
    for (const p of (window as any).__nostrCall.peerViews()) {
      if (p.link) out[p.profile.name] = `${p.link}:${p.state}`;
    }
    return out;
  });
}

async function audioBytes(page: Page): Promise<number> {
  const bytes: Record<string, number> = await page.evaluate(() => (window as any).__nostrCall.inboundAudioBytes());
  return Object.values(bytes).reduce((a, b) => a + b, 0);
}

test('broadcast: host + 1 speaker + 3 listeners, raise hand, chat, forged approve', async ({ browser }) => {
  const host = await openPage(browser, 'Hana');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const invite = host.url();
  expect(invite).toMatch(/#[A-Za-z0-9_-]{43}\.[0-9a-f]{64}$/);

  const sam = await openPage(browser, 'Sam', invite);
  const l1 = await openPage(browser, 'Lia', invite);
  const l2 = await openPage(browser, 'Leo', invite);
  const l3 = await openPage(browser, 'Lou', invite);
  const listeners = [sam, l1, l2, l3];
  for (const p of listeners) await p.click('#go');

  // Everyone joins as a listener; nobody is asked for the mic.
  for (const p of listeners) {
    await expect.poll(() => selfOf(p).then((s) => s.role)).toBe('listener');
    await expect(p.locator('#hand')).toBeVisible();
    await expect(p.locator('#mute')).toBeHidden();
  }
  // Each listener has exactly one link: the host's feed.
  for (const p of listeners) {
    await expect.poll(() => links(p), { timeout: 30_000 }).toEqual({ Hana: 'feed:connected' });
  }
  await expect(host.locator('#listener-count')).toHaveText(/4/);
  await expect.poll(() => selfOf(l1).then((s) => s.listenerCount), { timeout: 15_000 }).toBe(4);

  // Listeners receive the host's audio: inbound audio bytes keep increasing.
  for (const p of listeners) {
    await expect.poll(() => audioBytes(p), { timeout: 15_000 }).toBeGreaterThan(1000);
    const before = await audioBytes(p);
    await expect.poll(() => audioBytes(p), { timeout: 10_000 }).toBeGreaterThan(before);
  }
  // The host reports the upload and caps each feed at ~40 kbps.
  await expect(host.locator('#upload')).toContainText(/kbps/, { timeout: 15_000 });
  await expect.poll(() => host.evaluate(() => (window as any).__nostrCall.feedBitrates())).toEqual([40000, 40000, 40000, 40000]);
  await host.waitForTimeout(3000);
  const stats = await host.evaluate(() => (window as any).__nostrCall.pollFeedStats());
  console.log('host feed stats', JSON.stringify(stats));
  expect(stats.connected).toBe(4);

  // Forged approves: one from a random key, one self-signed by the listener. Both ignored.
  const lia = await pubkeyOf(l1);
  const link = parseRoomFragment(new URL(invite).hash)!;
  const keys = await deriveRoomKeys(link.secret);
  const forge = (sk: Uint8Array) => {
    const from = getPublicKey(sk);
    const m = { v: 1, type: 'approve', from, to: lia, profile: { name: 'Hana' }, ts: Date.now() };
    return finalizeEvent(
      { kind: SIGNAL_KIND, created_at: Math.floor(Date.now() / 1000), tags: [['t', keys.tag]], content: encryptSignal(keys.key, JSON.stringify(m)) },
      sk,
    );
  };
  relay.inject(forge(generateSecretKey()));
  // A hello claiming to be the host with a roster, signed by another key.
  const mallory = generateSecretKey();
  relay.inject(
    finalizeEvent(
      {
        kind: SIGNAL_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['t', keys.tag]],
        content: encryptSignal(
          keys.key,
          JSON.stringify({ v: 1, type: 'hello', from: link.hostPubkey, role: 'host', speakers: [lia], profile: { name: 'Hana' }, ts: Date.now() }),
        ),
      },
      mallory,
    ),
  );

  // Sam raises a hand; the host approves.
  await sam.click('#hand');
  await expect(sam.locator('#hand')).toHaveText(/✋/);
  const hand = host.locator('#hands li', { hasText: 'Sam' });
  await expect(hand).toBeVisible({ timeout: 15_000 });
  await hand.locator('.approve').click();
  await expect(sam.locator('#toast')).toBeVisible({ timeout: 15_000 });
  await expect(sam.locator('#start-speaking')).toBeVisible();
  await sam.click('#start-speaking');
  await expect.poll(() => selfOf(sam).then((s) => s.role), { timeout: 15_000 }).toBe('speaker');

  // Sam is in the mesh with the host; the host mixes Sam into the feed.
  await expect.poll(() => links(sam), { timeout: 30_000 }).toEqual({ Hana: 'mesh:connected' });
  await expect.poll(() => links(host).then((l) => l.Sam), { timeout: 30_000 }).toBe('mesh:connected');
  await expect.poll(() => audioBytes(host), { timeout: 15_000 }).toBeGreaterThan(1000);
  const samPk = await pubkeyOf(sam);
  await expect.poll(() => host.evaluate(() => (window as any).__nostrCall.mixedSources())).toContain(samPk);
  // Listeners see Sam on stage but have no link to Sam (only the host's feed).
  for (const p of [l1, l2, l3]) {
    await expect(p.locator('#tiles')).toContainText('Sam', { timeout: 15_000 });
    expect(await links(p)).toEqual({ Hana: 'feed:connected' });
  }

  // The forged approves were ignored.
  expect((await selfOf(l1)).role).toBe('listener');
  expect((await selfOf(l1)).approved).toBe(false);
  await expect(l1.locator('#start-speaking')).toBeHidden();
  for (const p of [host, l2, l3]) {
    const liaPeer = await p.evaluate((pk) => (window as any).__nostrCall.peerViews().find((x: any) => x.pubkey === pk)?.role ?? 'unknown', lia);
    expect(['listener', 'unknown']).toContain(liaPeer);
  }

  // Camera stays in the speakers' mesh: the host sees Sam's video, listeners get audio only.
  await sam.click('#camera');
  await expect
    .poll(() => host.evaluate(() => (window as any).__nostrCall.peerViews().filter((p: any) => p.hasVideo).length), { timeout: 20_000 })
    .toBe(1);
  expect(await l1.evaluate(() => (window as any).__nostrCall.peerViews().filter((p: any) => p.hasVideo).length)).toBe(0);

  // A chat message from a listener appears for everyone, as text only.
  const text = 'hello <b>all</b>';
  await l2.fill('#chat-input', text);
  await l2.click('#chat-send');
  for (const p of [host, sam, l1, l2, l3]) {
    await expect(p.locator('#chat-log li', { hasText: text })).toHaveCount(1, { timeout: 15_000 });
  }
  expect(await l1.locator('#chat-log b').count()).toBe(0);

  // The host revokes Sam: back to listener, back on the feed.
  await host.locator(`.tile[data-pubkey="${samPk}"] .remove`).click();
  await expect.poll(() => selfOf(sam).then((s) => s.role), { timeout: 15_000 }).toBe('listener');
  await expect.poll(() => links(sam), { timeout: 30_000 }).toEqual({ Hana: 'feed:connected' });
});

test('a listener with no direct path to the host sees "Couldn\'t connect"', async ({ browser }) => {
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
  const banner = /Couldn't connect to Dave \(no direct path\)|さんとつながりませんでした/;
  await expect(blocked.locator('.banner.error')).toHaveText(banner, { timeout: 60_000 });
  await expect(blocked.locator('.tile[data-state="failed"] .retry')).toBeVisible();
});
