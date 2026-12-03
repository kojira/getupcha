import { expect, test, type Browser, type Page } from '@playwright/test';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { SIGNAL_KIND, deriveRoomKeys, encryptSignal, parseRoomFragment } from '../../src/room';
import { startTestRelay, type TestRelay } from './relay';
import { approveHand, sendChat } from './ui';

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
  // Default mode: named, host-only names (the v2 behaviour).
  expect(invite).toMatch(/#[A-Za-z0-9_-]{43}\.[0-9a-f]{64}\.m=n-h$/);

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
  await expect(sam.locator('#hand')).toHaveAttribute('aria-pressed', 'true');
  const hand = host.locator('#hands li', { hasText: 'Sam' });
  await expect(hand).toHaveCount(1, { timeout: 15_000 });
  await approveHand(host, hand);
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
  await sendChat(l2, text);
  for (const p of [host, sam, l1, l2, l3]) {
    await expect(p.locator('#chat-log li', { hasText: text })).toHaveCount(1, { timeout: 15_000 });
  }
  expect(await l1.locator('#chat-log b').count()).toBe(0);

  // Remove asks first: Cancel (and Esc, and the scrim) keep Sam on stage.
  const samRemove = host.locator(`.tile[data-pubkey="${samPk}"] .remove`);
  await samRemove.click();
  await expect(host.locator('#confirm-dialog')).toBeVisible();
  await expect(host.locator('#confirm-title')).toHaveText(/Remove Sam from the stage\?|Samさんをステージから降ろしますか？/);
  await expect(host.locator('#confirm-dialog')).toContainText(/They go back to listening\.|リスナーに戻ります/);
  await host.click('#confirm-cancel');
  await expect(host.locator('#confirm-dialog')).toHaveCount(0);
  await samRemove.click();
  await host.keyboard.press('Escape');
  await expect(host.locator('#confirm-dialog')).toHaveCount(0);
  await samRemove.click();
  await host.locator('#confirm-scrim').click({ position: { x: 5, y: 5 } });
  await expect(host.locator('#confirm-dialog')).toHaveCount(0);
  await host.waitForTimeout(1500);
  expect((await selfOf(sam)).role).toBe('speaker');
  await expect(host.locator(`.tile[data-pubkey="${samPk}"]`)).toBeVisible();
  // Confirming removes Sam: back to listener, back on the feed.
  await samRemove.click();
  await host.click('#confirm-ok');
  await expect.poll(() => selfOf(sam).then((s) => s.role), { timeout: 15_000 }).toBe('listener');
  await expect.poll(() => links(sam), { timeout: 30_000 }).toEqual({ Hana: 'feed:connected' });
});

test('a listener with no direct path to the host: auto-retry ("Still connecting…"), then "Having trouble connecting" + Retry', async ({ browser }) => {
  const host = await openPage(browser, 'Dave');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  // Simulate a network with no direct path: this page may only use relay
  // candidates, and there is no TURN server, so ICE can never succeed.
  const blocked = await openPage(browser, 'Erin', host.url());
  await blocked.evaluate(() => {
    // Short windows for the test (the defaults are 60 s, then a 30 s retry).
    localStorage.setItem('nostr-call:timeouts', JSON.stringify({ giveUpMs: 8000, retryMs: 8000, noOfferMs: 8000, recentCandidateMs: 2000 }));
    const Orig = RTCPeerConnection;
    (window as any).RTCPeerConnection = function (cfg: RTCConfiguration) {
      return new Orig({ ...cfg, iceTransportPolicy: 'relay' });
    };
    (window as any).RTCPeerConnection.prototype = Orig.prototype;
  });
  await blocked.click('#go');
  const hostTile = blocked.locator('.tile[data-role="host"]');
  // First the automatic retry, without any failure shown.
  await expect(hostTile).toContainText(/Still connecting…|まだ接続中…/, { timeout: 30_000 });
  await expect(blocked.locator('.notice.error')).toHaveCount(0);
  await expect(hostTile.locator('.retry')).toBeHidden();
  // Then the softer failure, with Retry.
  const banner = /Having trouble connecting to Dave|Daveさんとつながりにくい状態です/;
  await expect(blocked.locator('.notice.error')).toHaveText(banner, { timeout: 30_000 });
  await expect(blocked.locator('.tile[data-state="failed"] .retry')).toBeVisible();
});

/** The host creates a room with the given visibility mode; returns the host page and the invite link. */
async function startRoom(browser: Browser, name: string, mode: 'named-host' | 'named-everyone' | 'anonymous') {
  const host = await openPage(browser, name);
  await host.check(`#mode-${mode}`);
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  return { host, invite: host.url() };
}

test('anonymous room: the host sees only a count until a listener chats', async ({ browser }) => {
  const { host, invite } = await startRoom(browser, 'Ana', 'anonymous');
  expect(invite).toMatch(/\.m=a$/);
  const names = ['Bo', 'Cy', 'Di'];
  const pages: Page[] = [];
  for (const n of names) {
    const p = await openPage(browser, n, invite);
    // The mode is shown before joining.
    await expect(p.locator('#mode-info')).toHaveAttribute('data-mode', 'anonymous');
    await expect(p.locator('#mode-note')).toHaveText(/Nobody sees your name|コメントや挙手をするまで/);
    await p.click('#info-button');
    await expect(p.locator('#ip-note')).toBeVisible();
    await p.click('#info-sheet-close');
    await p.click('#go');
    pages.push(p);
  }
  for (const p of pages) await expect.poll(() => links(p), { timeout: 30_000 }).toEqual({ Ana: 'feed:connected' });
  await expect(host.locator('#audience')).toHaveText(/3 anonymous listeners|匿名のリスナー 3 人/, { timeout: 15_000 });
  const hostKnows = () => host.evaluate(() => (window as any).__nostrCall.peerViews().filter((p: any) => p.named).map((p: any) => p.profile.name));
  expect(await hostKnows()).toEqual([]);
  for (const n of names) await expect(host.locator('body')).not.toContainText(n);
  await expect(pages[0].locator('#mode-info')).toHaveAttribute('data-mode', 'anonymous');

  // Cy chats: from now on the host (and the chat) knows Cy's name; the others stay anonymous.
  await sendChat(pages[1], 'hi from Cy');
  await expect(host.locator('#chat-log li', { hasText: 'hi from Cy' })).toContainText('Cy', { timeout: 15_000 });
  await expect.poll(hostKnows, { timeout: 15_000 }).toEqual(['Cy']);
  await expect(host.locator('#audience')).toHaveText(/Cy.*2 anonymous listeners|Cy.*匿名のリスナー 2 人/);
  // Di raises a hand: the host sees the name in the hands list.
  await pages[2].click('#hand');
  await expect(host.locator('#hands li', { hasText: 'Di' })).toHaveCount(1, { timeout: 15_000 });
  await expect.poll(hostKnows, { timeout: 15_000 }).toEqual(expect.arrayContaining(['Cy', 'Di']));
  await expect(host.locator('#audience')).toHaveText(/1 anonymous listener\b|匿名のリスナー 1 人/);
  await expect(host.locator('body')).not.toContainText('Bo');
});

test('named/everyone room: listeners see who is listening and "X joined"', async ({ browser }) => {
  const { host, invite } = await startRoom(browser, 'Eve', 'named-everyone');
  expect(invite).toMatch(/\.m=n-e$/);
  const fay = await openPage(browser, 'Fay', invite);
  await expect(fay.locator('#mode-info')).toHaveAttribute('data-mode', 'named-everyone');
  await fay.click('#go');
  await expect.poll(() => links(fay), { timeout: 30_000 }).toEqual({ Eve: 'feed:connected' });
  await expect(fay.locator('#audience')).toContainText('Fay', { timeout: 15_000 });
  await expect(host.locator('#chat-log li.system', { hasText: 'Fay' })).toHaveCount(1, { timeout: 15_000 });

  const gus = await openPage(browser, 'Gus', invite);
  await gus.click('#go');
  // Fay was already in: she gets "Gus joined" and sees both names; Gus sees Fay.
  await expect(fay.locator('#chat-log li.system', { hasText: 'Gus' })).toHaveCount(1, { timeout: 20_000 });
  await expect(fay.locator('#audience')).toContainText('Gus');
  await expect(gus.locator('#audience')).toContainText('Fay', { timeout: 20_000 });
  await expect(gus.locator('#mode-info')).toHaveAttribute('data-mode', 'named-everyone');
});

test('Start speaking shows "Connecting…" with a spinner, then "on stage"', async ({ browser }) => {
  const { host, invite } = await startRoom(browser, 'Hal', 'named-host');
  const ivy = await openPage(browser, 'Ivy', invite);
  await ivy.click('#go');
  await expect.poll(() => links(ivy), { timeout: 30_000 }).toEqual({ Hal: 'feed:connected' });
  await ivy.click('#hand');
  await approveHand(host, 'Ivy');
  await expect(ivy.locator('#start-speaking')).toBeVisible({ timeout: 15_000 });
  // Slow down Ivy's new connections a little so the connecting state is visible.
  await ivy.evaluate(() => {
    const orig = RTCPeerConnection.prototype.setRemoteDescription;
    RTCPeerConnection.prototype.setRemoteDescription = function (this: RTCPeerConnection, d?: RTCSessionDescriptionInit) {
      return new Promise<void>((r) => setTimeout(r, 2500)).then(() => (orig as any).call(this, d));
    } as any;
  });
  await ivy.click('#start-speaking');
  await expect(ivy.locator('#start-speaking')).toHaveText(/Connecting…|接続中…/);
  await expect(ivy.locator('#start-speaking')).toHaveClass(/busy/);
  await expect(ivy.locator('#start-speaking')).toBeDisabled();
  await expect.poll(() => selfOf(ivy).then((x) => x.stage)).toBe('connecting');
  const ivyPk = await pubkeyOf(ivy);
  await expect(host.locator(`.tile[data-pubkey="${ivyPk}"]`)).toHaveAttribute('data-state', /connecting|new/, { timeout: 10_000 });
  // Then: on stage, the button is gone.
  await expect(ivy.locator('#stage-status')).toHaveText(/You're on stage|話しています/, { timeout: 30_000 });
  await expect(ivy.locator('#start-speaking')).toBeHidden();
  expect((await selfOf(ivy)).stage).toBe('live');
  await expect(host.locator(`.tile[data-pubkey="${ivyPk}"]`)).toHaveAttribute('data-state', 'connected', { timeout: 15_000 });
});

test('approve puts the person on stage at once: invited → Connecting… → live, for the host and another listener', async ({ browser }) => {
  const { host, invite } = await startRoom(browser, 'Kai', 'named-host');
  const jo = await openPage(browser, 'Jo', invite);
  const max = await openPage(browser, 'Max', invite);
  await jo.click('#go');
  await max.click('#go');
  await expect.poll(() => links(jo), { timeout: 30_000 }).toEqual({ Kai: 'feed:connected' });
  await expect.poll(() => links(max), { timeout: 30_000 }).toEqual({ Kai: 'feed:connected' });
  // Max must already have the host's roster (empty) so the approve is the only change.
  await expect.poll(() => selfOf(max).then((x) => x.listenerCount), { timeout: 15_000 }).toBe(2);
  await jo.click('#hand');
  const joPk = await pubkeyOf(jo);
  await expect(host.locator('#hands li', { hasText: 'Jo' })).toHaveCount(1, { timeout: 15_000 });
  await approveHand(host, 'Jo');

  // Right after the approve: the host and Max both see Jo's tile as invited.
  const hostTile = host.locator(`.tile[data-pubkey="${joPk}"]`);
  const maxTile = max.locator(`.tile[data-pubkey="${joPk}"]`);
  await expect(hostTile).toHaveAttribute('data-state', 'invited', { timeout: 2_000 });
  await expect(hostTile).toContainText(/Approved — waiting for them to start|許可しました・話しはじめるのを待っています/);
  await expect(hostTile.locator('.remove')).toBeVisible();
  await expect(maxTile).toHaveAttribute('data-state', 'invited', { timeout: 2_000 });
  await expect(maxTile).toContainText(/Joining the stage…|壇上に上がる準備中…/);
  // Named/host room: Max may not learn Jo's name; the tile has a neutral label.
  await expect(maxTile).toContainText(/Listener|リスナー/);
  await expect(maxTile.locator('.label > div').first()).toHaveText(/^(Listener|リスナー)$/);
  // Jo: the pending own tile with a pulsing Start speaking.
  await expect(jo.locator('#local-tile')).toBeVisible({ timeout: 15_000 });
  await expect(jo.locator('#local-tile')).toContainText(/Tap 'Start speaking' to go on stage|「話しはじめる」をタップ/);
  await expect(jo.locator('#start-speaking')).toHaveClass(/pulse/);
  await expect(jo.locator('#tile-start-speaking')).toBeVisible();

  // Slow down Jo's new connections so "Connecting…" is visible, then start from the tile button.
  await jo.evaluate(() => {
    const orig = RTCPeerConnection.prototype.setRemoteDescription;
    RTCPeerConnection.prototype.setRemoteDescription = function (this: RTCPeerConnection, d?: RTCSessionDescriptionInit) {
      return new Promise<void>((r) => setTimeout(r, 2500)).then(() => (orig as any).call(this, d));
    } as any;
  });
  await jo.click('#tile-start-speaking');
  await expect(jo.locator('#local-tile')).toHaveAttribute('data-state', 'connecting');
  await expect(jo.locator('#tile-start-speaking')).toBeHidden();
  await expect(hostTile).toHaveAttribute('data-state', /connecting|new/, { timeout: 10_000 });
  await expect(maxTile).toHaveAttribute('data-state', 'connecting', { timeout: 10_000 });
  await expect(maxTile).toContainText(/Connecting…|接続中…/);
  // Then live everywhere.
  await expect(jo.locator('#stage-status')).toHaveText(/You're on stage|話しています/, { timeout: 30_000 });
  await expect(jo.locator('#local-tile')).toHaveAttribute('data-state', 'connected');
  await expect(hostTile).toHaveAttribute('data-state', 'connected', { timeout: 15_000 });
  await expect(maxTile).toHaveAttribute('data-state', 'connected', { timeout: 15_000 });
  await expect(maxTile).toHaveAttribute('data-stage', 'live');
});

test('room name: in the link, shown before joining and as the title; the host hello wins over an edited link', async ({ browser }) => {
  const host = await openPage(browser, 'Ren');
  // No name: the default title.
  await expect(host.locator('#room-title')).toHaveText(/^(GetupCha!|ゲラっちゃ！)$/);
  await host.fill('#room-name', '金曜夜 <b>talk</b>');
  await host.click('#go');
  await expect(host.locator('#leave')).toBeVisible();
  const invite = host.url();
  expect(invite).toMatch(/\.m=n-h\.n=[A-Za-z0-9_-]+$/);
  await expect(host.locator('#room-title')).toHaveText('金曜夜 <b>talk</b>');
  expect(await host.title()).toContain('金曜夜 <b>talk</b>');

  // The join screen shows it before joining (as text, never HTML).
  const sue = await openPage(browser, 'Sue', invite);
  await expect(sue.locator('#room-title')).toHaveText('金曜夜 <b>talk</b>');
  expect(await sue.locator('#room-title b').count()).toBe(0);
  expect(await sue.title()).toContain('金曜夜');

  // Someone edits the name in the link: after joining, the host's signed hello wins.
  const forged = invite.replace(/\.n=[A-Za-z0-9_-]+$/, '.n=' + Buffer.from('Fake room').toString('base64url'));
  const tim = await openPage(browser, 'Tim', forged);
  await expect(tim.locator('#room-title')).toHaveText('Fake room');
  await tim.click('#go');
  await expect(tim.locator('#room-title')).toHaveText('金曜夜 <b>talk</b>', { timeout: 20_000 });
  expect(await tim.title()).toContain('金曜夜');

  // Old links without a name: the default title.
  const old = await openPage(browser, 'Uma', invite.replace(/\.m=n-h\.n=.*$/, ''));
  await expect(old.locator('#room-title')).toHaveText(/^(GetupCha!|ゲラっちゃ！)$/);
});
