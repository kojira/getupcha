// Tiny in-process Nostr relay for tests only: no storage, just fan-out of
// events to matching subscriptions (enough for ephemeral signalling).
import { WebSocketServer, type WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { verifyEvent } from 'nostr-tools/pure';

type Filter = Record<string, any>;

function matches(f: Filter, ev: any): boolean {
  if (f.kinds && !f.kinds.includes(ev.kind)) return false;
  if (f.since !== undefined && ev.created_at < f.since) return false;
  if (f.authors && !f.authors.includes(ev.pubkey)) return false;
  for (const [k, vals] of Object.entries(f)) {
    if (!k.startsWith('#') || !Array.isArray(vals)) continue;
    const name = k.slice(1);
    if (!ev.tags.some((t: string[]) => t[0] === name && vals.includes(t[1]))) return false;
  }
  return true;
}

export interface TestRelay {
  url: string;
  eventCount(): number;
  /** stored addressable events (e.g. the public room listings), expired ones included */
  stored(kind: number): any[];
  /** Delivers an event to all matching subscriptions as if a client had published it (kind 0 is also stored). */
  inject(ev: any): void;
  close(): Promise<void>;
}

/** `requireAuth`: like n.kojira.io, demand NIP-42 AUTH (any key) before REQ/EVENT. */
export async function startTestRelay(opts: { requireAuth?: boolean } = {}): Promise<TestRelay> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const subs = new Map<WebSocket, Map<string, Filter[]>>();
  let count = 0;
  /** profiles (kind 0, replaceable) are stored, latest per author; everything else is only fanned out */
  const profiles = new Map<string, any>();
  /** addressable events (30000–39999) are stored, latest per kind:pubkey:d, like strfry; NIP-40 expired ones are not served, NIP-09 `a` deletions remove them */
  const addressable = new Map<string, any>();
  const tagOf = (ev: any, n: string) => ev.tags.find((t: string[]) => t[0] === n)?.[1];
  const expired = (ev: any) => {
    const exp = Number(tagOf(ev, 'expiration'));
    return Number.isFinite(exp) && exp <= Math.floor(Date.now() / 1000);
  };
  function store(ev: any) {
    if (ev.kind >= 30000 && ev.kind < 40000) {
      const key = `${ev.kind}:${ev.pubkey}:${tagOf(ev, 'd') ?? ''}`;
      if (!(addressable.get(key)?.created_at > ev.created_at)) addressable.set(key, ev);
    } else if (ev.kind === 5) {
      for (const t of ev.tags) {
        const cur = t[0] === 'a' ? addressable.get(t[1]) : undefined;
        if (cur && cur.pubkey === ev.pubkey && cur.created_at <= ev.created_at) addressable.delete(t[1]);
      }
    }
  }

  function fanOut(ev: any) {
    for (const [client, s] of subs) {
      for (const [id, filters] of s) {
        if (filters.some((f) => matches(f, ev))) client.send(JSON.stringify(['EVENT', id, ev]));
      }
    }
  }

  wss.on('connection', (ws) => {
    subs.set(ws, new Map());
    const challenge = randomUUID();
    let authed = !opts.requireAuth;
    if (opts.requireAuth) ws.send(JSON.stringify(['AUTH', challenge]));
    ws.on('message', (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!Array.isArray(msg)) return;
      if (msg[0] === 'AUTH') {
        const ev = msg[1];
        const tag = (n: string) => ev?.tags?.find((t: string[]) => t[0] === n)?.[1];
        const ok = !!ev && ev.kind === 22242 && verifyEvent(ev) && tag('challenge') === challenge && !!tag('relay');
        if (ok) authed = true;
        ws.send(JSON.stringify(['OK', ev?.id, ok, ok ? '' : 'invalid: bad auth']));
      } else if (!authed && msg[0] === 'REQ') {
        ws.send(JSON.stringify(['CLOSED', msg[1], 'auth-required: authenticate first']));
      } else if (!authed && msg[0] === 'EVENT') {
        ws.send(JSON.stringify(['OK', msg[1]?.id, false, 'auth-required: authenticate first']));
      } else if (msg[0] === 'REQ') {
        const filters: Filter[] = msg.slice(2);
        subs.get(ws)!.set(msg[1], filters);
        for (const ev of profiles.values()) {
          if (filters.some((f) => matches(f, ev))) ws.send(JSON.stringify(['EVENT', msg[1], ev]));
        }
        const stored = [...addressable.values()].filter((ev) => !expired(ev) && filters.some((f) => matches(f, ev))).sort((a, b) => b.created_at - a.created_at);
        const limit = Math.max(0, ...filters.map((f) => (typeof f.limit === 'number' ? f.limit : Infinity)));
        for (const ev of stored.slice(0, limit)) ws.send(JSON.stringify(['EVENT', msg[1], ev]));
        ws.send(JSON.stringify(['EOSE', msg[1]]));
      } else if (msg[0] === 'CLOSE') {
        subs.get(ws)?.delete(msg[1]);
      } else if (msg[0] === 'EVENT') {
        const ev = msg[1];
        const ok = verifyEvent(ev);
        ws.send(JSON.stringify(['OK', ev?.id, ok, ok ? '' : 'invalid: bad signature']));
        if (!ok) return;
        if (ev.kind === 0 && !(profiles.get(ev.pubkey)?.created_at > ev.created_at)) profiles.set(ev.pubkey, ev);
        store(ev);
        count++;
        fanOut(ev);
      }
    });
    ws.on('close', () => subs.delete(ws));
  });

  const { port } = wss.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}`,
    eventCount: () => count,
    stored: (kind) => [...addressable.values()].filter((ev) => ev.kind === kind),
    inject: (ev) => {
      if (ev.kind === 0) profiles.set(ev.pubkey, ev);
      fanOut(ev);
    },
    close: () =>
      new Promise((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => r());
      }),
  };
}
