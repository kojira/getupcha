// Tiny in-process Nostr relay for tests only: no storage, just fan-out of
// events to matching subscriptions (enough for ephemeral signalling).
import { WebSocketServer, type WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { verifyEvent } from 'nostr-tools/pure';

type Filter = Record<string, any>;

function matches(f: Filter, ev: any): boolean {
  if (f.kinds && !f.kinds.includes(ev.kind)) return false;
  if (f.since !== undefined && ev.created_at < f.since) return false;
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
  close(): Promise<void>;
}

export async function startTestRelay(): Promise<TestRelay> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const subs = new Map<WebSocket, Map<string, Filter[]>>();
  let count = 0;

  wss.on('connection', (ws) => {
    subs.set(ws, new Map());
    ws.on('message', (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!Array.isArray(msg)) return;
      if (msg[0] === 'REQ') {
        subs.get(ws)!.set(msg[1], msg.slice(2));
        ws.send(JSON.stringify(['EOSE', msg[1]]));
      } else if (msg[0] === 'CLOSE') {
        subs.get(ws)?.delete(msg[1]);
      } else if (msg[0] === 'EVENT') {
        const ev = msg[1];
        const ok = verifyEvent(ev);
        ws.send(JSON.stringify(['OK', ev?.id, ok, ok ? '' : 'invalid: bad signature']));
        if (!ok) return;
        count++;
        for (const [client, s] of subs) {
          for (const [id, filters] of s) {
            if (filters.some((f) => matches(f, ev))) client.send(JSON.stringify(['EVENT', id, ev]));
          }
        }
      }
    });
    ws.on('close', () => subs.delete(ws));
  });

  const { port } = wss.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}`,
    eventCount: () => count,
    close: () =>
      new Promise((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => r());
      }),
  };
}
