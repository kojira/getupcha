// Minimal multi-relay client: publish to all, subscribe on all, reconnect.
import type { Event } from 'nostr-tools/core';
import type { Filter } from 'nostr-tools/filter';

export const DEFAULT_RELAYS = ['wss://relay.damus.io', 'wss://nos.lol', 'wss://relay.primal.net'];

const RATE_LIMIT_PAUSE_MS = 60_000;

export type RelayStatus = 'connecting' | 'open' | 'closed';

class RelayConn {
  ws: WebSocket | null = null;
  status: RelayStatus = 'closed';
  private retry = 0;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** publishing is paused until this time after the relay rate-limits us */
  private pausedUntil = 0;

  constructor(
    readonly url: string,
    private filter: Filter,
    private onEvent: (ev: Event, url: string) => void,
    private onStatus: () => void,
  ) {
    this.connect();
  }

  private connect() {
    if (this.closed) return;
    this.status = 'connecting';
    this.onStatus();
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.status = 'open';
      this.onStatus();
      ws.send(JSON.stringify(['REQ', 'call', this.filter]));
    };
    ws.onmessage = (msg) => {
      let data: any;
      try {
        data = JSON.parse(String(msg.data));
      } catch {
        return;
      }
      if (!Array.isArray(data)) return;
      if (data[0] === 'EVENT' && data[2]) this.onEvent(data[2], this.url);
      else if (data[0] === 'OK' && data[2] === false) {
        const reason = String(data[3] ?? '');
        if (/rate|limit|banned|slow/i.test(reason)) {
          if (Date.now() >= this.pausedUntil) console.warn(`relay ${this.url} rate-limited us, pausing 60s: ${reason}`);
          this.pausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS;
        } else {
          console.warn(`relay ${this.url} rejected event: ${reason}`);
        }
      }
      else if (data[0] === 'NOTICE' || data[0] === 'CLOSED') console.warn(`relay ${this.url} ${data[0]}: ${data.slice(1).join(' ')}`);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.status = 'closed';
      this.onStatus();
      this.scheduleReconnect();
    };
    ws.onerror = () => ws.close();
  }

  private scheduleReconnect() {
    if (this.closed) return;
    const delay = Math.min(30000, 1000 * 2 ** this.retry++);
    this.timer = setTimeout(() => this.connect(), delay);
  }

  send(ev: Event): boolean {
    if (Date.now() < this.pausedUntil) return false;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(['EVENT', ev]));
      return true;
    }
    return false;
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    const ws = this.ws;
    this.ws = null;
    this.status = 'closed';
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(['CLOSE', 'call']));
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }
}

export class RelayPool {
  private conns: RelayConn[];

  constructor(
    urls: string[],
    filter: Filter,
    onEvent: (ev: Event, url: string) => void,
    private onStatus: (statuses: { url: string; status: RelayStatus }[]) => void = () => {},
  ) {
    this.conns = urls.map((u) => new RelayConn(u, filter, onEvent, () => this.emitStatus()));
  }

  private emitStatus() {
    // conns is assigned after the constructor's map; skip early callbacks.
    if (!this.conns) return;
    this.onStatus(this.conns.map((c) => ({ url: c.url, status: c.status })));
  }

  /** Returns the number of relays the event was handed to. */
  publish(ev: Event): number {
    let n = 0;
    for (const c of this.conns) if (c.send(ev)) n++;
    return n;
  }

  openCount(): number {
    return this.conns.filter((c) => c.status === 'open').length;
  }

  close() {
    for (const c of this.conns) c.close();
  }
}

export function parseRelayList(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => /^wss?:\/\/[^\s]+$/.test(s));
}
