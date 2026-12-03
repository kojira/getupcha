// When to give up on a WebRTC link: a pure decision, so it can be unit tested.

/**
 * Timing of the "can't connect" decision (see DESIGN.md, "Connect timing").
 * Tests may shorten these via localStorage `nostr-call:timeouts`.
 */
export interface ConnectTimeouts {
  /** first attempt: no working pair after this long → auto-retry */
  giveUpMs: number;
  /** a retry (the automatic one, or the Retry button) has its own, shorter window */
  retryMs: number;
  /** non-offerer: no offer for this long (despite nudges) → auto-retry / give up */
  noOfferMs: number;
  /** ICE still `checking` with a remote candidate this recent counts as progress: keep waiting */
  recentCandidateMs: number;
  /** room view, not the host: no host hello for this long since joining → "ended or not started" */
  hostGoneMs: number;
}

export const DEFAULT_CONNECT_TIMEOUTS: ConnectTimeouts = {
  giveUpMs: 60_000,
  retryMs: 30_000,
  noOfferMs: 60_000,
  recentCandidateMs: 10_000,
  hostGoneMs: 20_000,
};

/** Reads a partial override (JSON object of positive numbers); anything else is ignored. */
export function parseConnectTimeouts(raw: string | null): ConnectTimeouts {
  const out = { ...DEFAULT_CONNECT_TIMEOUTS };
  if (!raw) return out;
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object') return out;
    for (const k of Object.keys(out) as (keyof ConnectTimeouts)[]) {
      const n = v[k];
      if (typeof n === 'number' && Number.isFinite(n) && n > 0) out[k] = n;
    }
  } catch {
    /* ignore */
  }
  return out;
}

export interface ConnectProgress {
  /** this attempt is a retry (automatic or the Retry button): its failure is shown */
  retried: boolean;
  /** since the current attempt began */
  elapsedMs: number;
  /** false = we are the non-offerer and no offer has arrived yet */
  hasPc: boolean;
  connectionState: RTCPeerConnectionState | null;
  iceConnectionState: RTCIceConnectionState | null;
  /** getStats has a candidate pair in state `succeeded` */
  pairSucceeded: boolean;
  /** since the last remote ICE candidate arrived; null = none yet */
  sinceRemoteCandidateMs: number | null;
}

/**
 * `wait` (still making progress or inside the window), `retry` (give the
 * first attempt up: rebuild once, quietly) or `fail` (the retry did not work
 * either: show "having trouble connecting" + Retry).
 */
export type ConnectVerdict = 'wait' | 'retry' | 'fail';

export function connectVerdict(p: ConnectProgress, t: ConnectTimeouts = DEFAULT_CONNECT_TIMEOUTS): ConnectVerdict {
  if (p.connectionState === 'connected') return 'wait';
  const window = p.retried ? t.retryMs : p.hasPc ? t.giveUpMs : t.noOfferMs;
  let givingUp: boolean;
  if (p.connectionState === 'failed') givingUp = true;
  else if (p.elapsedMs < window) givingUp = false;
  else if (!p.hasPc) givingUp = true;
  else {
    const stillChecking =
      p.iceConnectionState === 'checking' && p.sinceRemoteCandidateMs !== null && p.sinceRemoteCandidateMs < t.recentCandidateMs;
    givingUp = !p.pairSucceeded && !stillChecking;
  }
  if (!givingUp) return 'wait';
  return p.retried ? 'fail' : 'retry';
}
