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

describe('one-shot query (kind 0 lookups on the room relays)', () => {
  it('sends its own REQ, collects events for it only, and closes on EOSE', () => {
    const { sock, conn, received } = setup();
    const got: Event[] = [];
    let done = 0;
    conn.query('q1', { kinds: [0], authors: ['ab'.repeat(32)], limit: 1 }, (ev) => got.push(ev), () => done++);
    expect(sock.sent.at(-1)).toEqual(['REQ', 'q1', { kinds: [0], authors: ['ab'.repeat(32)], limit: 1 }]);
    const ev = finalizeEvent({ kind: 0, created_at: 1, tags: [], content: '{}' }, generateSecretKey());
    sock.receive(['EVENT', 'q1', ev]);
    expect(got).toHaveLength(1);
    expect(received).toHaveLength(0);
    sock.receive(['EOSE', 'q1']);
    expect(done).toBe(1);
    expect(sock.sent.at(-1)).toEqual(['CLOSE', 'q1']);
  });

  it('is resent after AUTH when the relay closes it with auth-required:', () => {
    const { sock, conn } = setup();
    let done = 0;
    conn.query('q2', { kinds: [0] }, () => {}, () => done++);
    sock.receive(['CLOSED', 'q2', 'auth-required: please']);
    expect(done).toBe(0);
    sock.receive(['AUTH', 'c']);
    const authEv = sock.sent.find((m) => m[0] === 'AUTH')[1];
    sock.receive(['OK', authEv.id, true, '']);
    expect(sock.sent.filter((m) => m[0] === 'REQ' && m[1] === 'q2')).toHaveLength(2);
    sock.receive(['CLOSED', 'q2', 'error: nope']);
    expect(done).toBe(1);
  });

  it('a persistent one (zap receipts) stays open after EOSE and is sent again after a reconnect', () => {
    const { sock, conn } = setup();
    const got: Event[] = [];
    conn.query('s1', { kinds: [9735], '#p': ['cd'.repeat(32)] }, (ev) => got.push(ev), () => {}, true);
    sock.receive(['EOSE', 's1']);
    expect(sock.sent.some((m) => m[0] === 'CLOSE' && m[1] === 's1')).toBe(false);
    const ev = finalizeEvent({ kind: 9735, created_at: 1, tags: [], content: '' }, generateSecretKey());
    sock.receive(['EVENT', 's1', ev]);
    expect(got).toHaveLength(1);
    // The socket drops and comes back: the subscription is sent again on open.
    sock.open();
    expect(sock.sent.filter((m) => m[0] === 'REQ' && m[1] === 's1')).toHaveLength(2);
    conn.cancelQuery('s1');
    expect(sock.sent.at(-1)).toEqual(['CLOSE', 's1']);
  });
});
