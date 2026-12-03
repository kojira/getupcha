import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import type { Event } from 'nostr-tools/core';
import { AUTH_KIND, DEFAULT_RELAYS, RelayConn, authEventTemplate, parseRelayList, type SocketLike } from '../../src/relays';

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: any[] = [];
  onopen: ((e: any) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: any) => void) | null = null;
  onerror: ((e: any) => void) | null = null;
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(msg: unknown[]) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

const URL = 'wss://n.example';

function setup() {
  const sk = generateSecretKey();
  let sock!: FakeSocket;
  const received: Event[] = [];
  const conn = new RelayConn(
    URL,
    { kinds: [21333] },
    (ev) => received.push(ev),
    () => {},
    (t) => finalizeEvent(t, sk),
    () => (sock = new FakeSocket()),
  );
  sock.open();
  return { sk, sock, conn, received };
}

describe('default relays', () => {
  it('are only the kojira.io relays', () => {
    expect(DEFAULT_RELAYS).toEqual(['wss://r.kojira.io', 'wss://x.kojira.io', 'wss://n.kojira.io']);
  });
  it('parseRelayList keeps ws(s) urls only', () => {
    expect(parseRelayList('wss://a.example\nhttp://b\n ws://c:1, x')).toEqual(['wss://a.example', 'ws://c:1']);
  });
});

describe('NIP-42 AUTH', () => {
  it('builds a kind 22242 event with relay and challenge tags', () => {
    const t = authEventTemplate(URL, 'chal-1', 1_800_000_000);
    expect(t).toEqual({ kind: AUTH_KIND, created_at: 1_800_000_000, tags: [['relay', URL], ['challenge', 'chal-1']], content: '' });
    expect(AUTH_KIND).toBe(22242);
  });

  it('answers a challenge with an event signed by the per-call key', () => {
    const { sk, sock } = setup();
    sock.receive(['AUTH', 'abc']);
    const auth = sock.sent.find((m) => m[0] === 'AUTH');
    expect(auth).toBeTruthy();
    const ev = auth[1];
    expect(ev.kind).toBe(22242);
    expect(ev.pubkey).toBe(getPublicKey(sk));
    expect(ev.tags).toEqual([['relay', URL], ['challenge', 'abc']]);
    expect(verifyEvent(ev)).toBe(true);
  });

  it('retries the REQ and an EVENT rejected with auth-required: after AUTH succeeds', () => {
    const { sk, sock, conn } = setup();
    expect(sock.sent.filter((m) => m[0] === 'REQ')).toHaveLength(1);
    const ev = finalizeEvent({ kind: 21333, created_at: Math.floor(Date.now() / 1000), tags: [], content: 'x' }, sk);
    expect(conn.send(ev)).toBe(true);
    sock.receive(['CLOSED', 'call', 'auth-required: please auth']);
    sock.receive(['OK', ev.id, false, 'auth-required: please auth']);
    sock.receive(['AUTH', 'abc']);
    const authEv = sock.sent.find((m) => m[0] === 'AUTH')[1];
    // Nothing is retried before the relay accepts the AUTH.
    expect(sock.sent.filter((m) => m[0] === 'REQ')).toHaveLength(1);
    expect(sock.sent.filter((m) => m[0] === 'EVENT')).toHaveLength(1);
    sock.receive(['OK', authEv.id, true, '']);
    expect(sock.sent.filter((m) => m[0] === 'REQ')).toHaveLength(2);
    const events = sock.sent.filter((m) => m[0] === 'EVENT');
    expect(events).toHaveLength(2);
    expect(events[1][1].id).toBe(ev.id);
  });

  it('a refused AUTH does not resend', () => {
    const { sk, sock, conn } = setup();
    const ev = finalizeEvent({ kind: 21333, created_at: Math.floor(Date.now() / 1000), tags: [], content: 'x' }, sk);
    conn.send(ev);
    sock.receive(['OK', ev.id, false, 'auth-required: x']);
    sock.receive(['AUTH', 'abc']);
    const authEv = sock.sent.find((m) => m[0] === 'AUTH')[1];
    sock.receive(['OK', authEv.id, false, 'restricted: no']);
    expect(sock.sent.filter((m) => m[0] === 'EVENT')).toHaveLength(1);
  });

  it('rate-limit rejection still pauses publishing', () => {
    const { sk, sock, conn } = setup();
    const ev = finalizeEvent({ kind: 21333, created_at: Math.floor(Date.now() / 1000), tags: [], content: 'x' }, sk);
    conn.send(ev);
    sock.receive(['OK', ev.id, false, 'rate-limited: slow down']);
    const ev2 = finalizeEvent({ kind: 21333, created_at: Math.floor(Date.now() / 1000), tags: [], content: 'y' }, sk);
    expect(conn.send(ev2)).toBe(false);
  });
});
