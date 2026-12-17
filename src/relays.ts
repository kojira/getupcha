// Minimal multi-relay client: publish to all, subscribe on all, reconnect,
// back off when rate-limited, and answer NIP-42 AUTH challenges.
import type { Event, EventTemplate } from 'nostr-tools/core';
import type { Filter } from 'nostr-tools/filter';

export const DEFAULT_RELAYS = ['wss://r.kojira.io', 'wss://x.kojira.io', 'wss://n.kojira.io'];

const RATE_LIMIT_PAUSE_MS = 60_000;
/** Recently published events kept so one rejected with `auth-required:` can be resent after AUTH. */
const RECENT_SENT_MAX = 64;
const SUB_ID = 'call';
let queryCounter = 0;

export const AUTH_KIND = 22242;

/** NIP-42 auth event template for a relay challenge (sign it with the per-call key). */
export function authEventTemplate(relayUrl: string, challenge: string, nowSec = Math.floor(Date.now() / 1000)): EventTemplate {
  return {
    kind: AUTH_KIND,
    created_at: nowSec,
    tags: [
      ['relay', relayUrl],
      ['challenge', challenge],
    ],
    content: '',
  };
}

/** Signs an event template with our per-call key. */
export type EventSigner = (t: EventTemplate) => Event;

export type RelayStatus = 'connecting' | 'open' | 'closed';

/** Subset of the browser WebSocket we use; injectable for unit tests. */
export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((e: any) => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: ((e: any) => void) | null;
  onerror: ((e: any) => void) | null;
}
export type SocketFactory = (url: string) => SocketLike;

const OPEN = 1;
const defaultSocket: SocketFactory = (url) => new WebSocket(url) as unknown as SocketLike;

function isAuthRequired(reason: string): boolean {
  return reason.startsWith('auth-required:');
}

export class RelayConn {
  ws: SocketLike | null = null;
  status: RelayStatus = 'closed';
  private retry = 0;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** publishing is paused until this time after the relay rate-limits us */
  private pausedUntil = 0;
  /** id of our AUTH event waiting for OK; null when none is in flight */
  private authEventId: string | null = null;
  private authed = false;
  /** the REQ was CLOSED with auth-required: resend after AUTH succeeds */
  private reqNeedsAuth = false;
  /** events rejected with auth-required: resend after AUTH succeeds */
  private awaitingAuth: Event[] = [];
  private recentSent = new Map<string, Event>();
  /** one-shot queries (e.g. a kind 0 lookup) by subscription id */
  private queries = new Map<string, { filter: Filter; onEvent: (ev: Event) => void; onDone: () => void; needsAuth: boolean; persistent: boolean }>();

  constructor(
    readonly url: string,
    /** one subscription; several filters go in the same REQ */
    private filter: Filter | Filter[],
    private onEvent: (ev: Event, url: string) => void,
    private onStatus: () => void,
    private signer: EventSigner | null = null,
    private makeSocket: SocketFactory = defaultSocket,
  ) {
    this.connect();
  }

  private connect() {
    if (this.closed) return;
    this.status = 'connecting';
    this.onStatus();
    let ws: SocketLike;
    try {
      ws = this.makeSocket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.authed = false;
    this.authEventId = null;
    this.reqNeedsAuth = false;
    this.awaitingAuth = [];
    ws.onopen = () => {
      this.retry = 0;
      this.status = 'open';
      this.onStatus();
      this.sendReq();
      for (const [id, q] of this.queries) this.raw(['REQ', id, q.filter]);
    };
    ws.onmessage = (msg) => this.onMessage(msg.data);
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.status = 'closed';
      this.onStatus();
      this.scheduleReconnect();
    };
    ws.onerror = () => ws.close();
  }

  private raw(msg: unknown[]) {
    if (this.ws && this.ws.readyState === OPEN) this.ws.send(JSON.stringify(msg));
  }

  private sendReq() {
    this.raw(['REQ', SUB_ID, ...(Array.isArray(this.filter) ? this.filter : [this.filter])]);
  }

  private onMessage(rawData: unknown) {
    let data: any;
    try {
      data = JSON.parse(String(rawData));
    } catch {
      return;
    }
    if (!Array.isArray(data)) return;
    const [type] = data;
    if (type === 'EVENT' && data[2]) {
      const q = this.queries.get(data[1]);
      if (q) q.onEvent(data[2]);
      else if (data[1] === SUB_ID) this.onEvent(data[2], this.url);
    } else if (type === 'EOSE' && this.queries.has(data[1]) && !this.queries.get(data[1])!.persistent) this.endQuery(data[1]);
    else if (type === 'AUTH' && typeof data[1] === 'string') this.answerAuth(data[1]);
    else if (type === 'OK') this.onOk(String(data[1] ?? ''), data[2] === true, String(data[3] ?? ''));
    else if (type === 'CLOSED') {
      const reason = String(data[2] ?? '');
      const q = this.queries.get(data[1]);
      if (data[1] === SUB_ID && isAuthRequired(reason)) {
        this.reqNeedsAuth = true;
        // Already authenticated (e.g. the CLOSED raced our AUTH): just ask again.
        if (this.authed) this.retryAfterAuth();
      } else if (q && isAuthRequired(reason) && !q.needsAuth) {
        q.needsAuth = true;
        if (this.authed) this.retryAfterAuth();
      } else if (q) this.endQuery(data[1], false);
      else console.warn(`relay ${this.url} CLOSED: ${reason}`);
    } else if (type === 'NOTICE') console.warn(`relay ${this.url} NOTICE: ${data.slice(1).join(' ')}`);
  }

  private answerAuth(challenge: string) {
    if (!this.signer) return;
    const ev = this.signer(authEventTemplate(this.url, challenge));
    this.authEventId = ev.id;
    this.raw(['AUTH', ev]);
  }

  private onOk(id: string, ok: boolean, reason: string) {
    if (id && id === this.authEventId) {
      this.authEventId = null;
      if (ok) {
        this.authed = true;
        this.retryAfterAuth();
      } else console.warn(`relay ${this.url} refused AUTH: ${reason}`);
      return;
    }
    const sent = this.recentSent.get(id);
    if (ok) {
      this.recentSent.delete(id);
      return;
    }
    if (isAuthRequired(reason)) {
      if (sent && !this.awaitingAuth.includes(sent)) this.awaitingAuth.push(sent);
      if (this.authed) this.retryAfterAuth();
    } else if (/rate|limit|banned|slow/i.test(reason)) {
      if (Date.now() >= this.pausedUntil) console.warn(`relay ${this.url} rate-limited us, pausing 60s: ${reason}`);
      this.pausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS;
    } else {
      console.warn(`relay ${this.url} rejected event: ${reason}`);
    }
  }

  /** After a successful AUTH, resend what the relay turned away with auth-required:. */
  private retryAfterAuth() {
    if (this.reqNeedsAuth) {
      this.reqNeedsAuth = false;
      this.sendReq();
    }
    for (const ev of this.awaitingAuth.splice(0)) this.send(ev);
    for (const [id, q] of this.queries) {
      if (!q.needsAuth) continue;
      this.raw(['REQ', id, q.filter]);
    }
  }

  /**
   * One-shot REQ on this relay (answers AUTH like the main subscription);
   * `onDone` runs on EOSE, CLOSED or `cancelQuery`. A `persistent` one stays
   * open after EOSE (and is sent again after a reconnect) until cancelled.
   */
  query(id: string, filter: Filter, onEvent: (ev: Event) => void, onDone: () => void, persistent = false) {
    this.queries.set(id, { filter, onEvent, onDone, needsAuth: false, persistent });
    this.raw(['REQ', id, filter]);
  }

  cancelQuery(id: string) {
    if (this.queries.has(id)) this.endQuery(id);
  }

  private endQuery(id: string, sendClose = true) {
    const q = this.queries.get(id);
    if (!q) return;
    this.queries.delete(id);
    if (sendClose) this.raw(['CLOSE', id]);
    q.onDone();
  }

  private scheduleReconnect() {
    if (this.closed) return;
    const delay = Math.min(30000, 1000 * 2 ** this.retry++);
    this.timer = setTimeout(() => this.connect(), delay);
  }

  send(ev: Event): boolean {
    if (Date.now() < this.pausedUntil) return false;
    if (this.ws && this.ws.readyState === OPEN) {
      this.recentSent.set(ev.id, ev);
      if (this.recentSent.size > RECENT_SENT_MAX) this.recentSent.delete(this.recentSent.keys().next().value!);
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
        if (ws.readyState === OPEN) ws.send(JSON.stringify(['CLOSE', SUB_ID]));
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
    filter: Filter | Filter[],
    onEvent: (ev: Event, url: string) => void,
    private onStatus: (statuses: { url: string; status: RelayStatus }[]) => void = () => {},
    signer: EventSigner | null = null,
  ) {
    this.conns = urls.map((u) => new RelayConn(u, filter, onEvent, () => this.emitStatus(), signer));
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

  /**
   * One-shot query on our relays only (no others): collects events until every
   * relay has sent EOSE/CLOSED or `timeoutMs` passes.
   */
  query(filter: Filter, timeoutMs = 4000): Promise<Event[]> {
    const id = `q${++queryCounter}`;
    const out = new Map<string, Event>();
    return new Promise((resolve) => {
      let pending = this.conns.length;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        for (const c of this.conns) c.cancelQuery(id);
        resolve([...out.values()]);
      };
      const timer = setTimeout(finish, timeoutMs);
      if (pending === 0) finish();
      for (const c of this.conns) {
        c.query(
          id,
          filter,
          (ev) => out.set(ev.id, ev),
          () => {
            if (--pending <= 0) finish();
          },
        );
      }
    });
  }

  /**
   * A second, long-lived subscription on our relays only (e.g. zap receipts);
   * stays open across reconnects. Returns the function that closes it.
   */
  subscribe(filter: Filter, onEvent: (ev: Event) => void): () => void {
    const id = `s${++queryCounter}`;
    for (const c of this.conns) c.query(id, filter, onEvent, () => {}, true);
    return () => {
      for (const c of this.conns) c.cancelQuery(id);
    };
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
