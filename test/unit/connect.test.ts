import { describe, expect, it } from 'vitest';
import { DEFAULT_CONNECT_TIMEOUTS as T, connectVerdict, parseConnectTimeouts, type ConnectProgress } from '../../src/connect';

const base: ConnectProgress = {
  retried: false,
  elapsedMs: 0,
  hasPc: true,
  connectionState: 'connecting',
  iceConnectionState: 'checking',
  pairSucceeded: false,
  sinceRemoteCandidateMs: null,
};
const v = (p: Partial<ConnectProgress>) => connectVerdict({ ...base, ...p });

describe('connectVerdict', () => {
  it('waits during the first window, then retries once, then fails after the retry window', () => {
    expect(v({ elapsedMs: 30_000 })).toBe('wait'); // the old 30 s timeout no longer gives up
    expect(v({ elapsedMs: T.giveUpMs - 1 })).toBe('wait');
    expect(v({ elapsedMs: T.giveUpMs })).toBe('retry');
    expect(v({ retried: true, elapsedMs: T.retryMs - 1 })).toBe('wait');
    expect(v({ retried: true, elapsedMs: T.retryMs })).toBe('fail');
  });

  it('a connected link is never given up', () => {
    expect(v({ connectionState: 'connected', elapsedMs: 10 * T.giveUpMs })).toBe('wait');
    expect(v({ connectionState: 'connected', retried: true, elapsedMs: 10 * T.giveUpMs })).toBe('wait');
  });

  it('connectionState failed gives up at once (retry first, then fail)', () => {
    expect(v({ connectionState: 'failed', elapsedMs: 1 })).toBe('retry');
    expect(v({ connectionState: 'failed', retried: true, elapsedMs: 1 })).toBe('fail');
  });

  it('keeps waiting while ICE is still checking with recent remote candidates', () => {
    const late = { elapsedMs: T.giveUpMs + 5_000, iceConnectionState: 'checking' as const };
    expect(v({ ...late, sinceRemoteCandidateMs: T.recentCandidateMs - 1 })).toBe('wait');
    expect(v({ ...late, sinceRemoteCandidateMs: T.recentCandidateMs })).toBe('retry');
    expect(v({ ...late, sinceRemoteCandidateMs: null })).toBe('retry');
    // Recent candidates only count while ICE is checking.
    expect(v({ ...late, iceConnectionState: 'disconnected', sinceRemoteCandidateMs: 1 })).toBe('retry');
    expect(v({ retried: true, elapsedMs: T.retryMs + 1, sinceRemoteCandidateMs: 1 })).toBe('wait');
  });

  it('keeps waiting when a candidate pair has succeeded', () => {
    expect(v({ elapsedMs: T.giveUpMs * 2, pairSucceeded: true, iceConnectionState: 'connected' })).toBe('wait');
    expect(v({ retried: true, elapsedMs: T.retryMs * 2, pairSucceeded: true })).toBe('wait');
  });

  it('a non-offerer without an offer waits noOfferMs (nudging meanwhile)', () => {
    const noPc = { hasPc: false, connectionState: null, iceConnectionState: null };
    expect(v({ ...noPc, elapsedMs: T.noOfferMs - 1 })).toBe('wait');
    expect(v({ ...noPc, elapsedMs: T.noOfferMs })).toBe('retry');
    expect(v({ ...noPc, retried: true, elapsedMs: T.retryMs - 1 })).toBe('wait');
    expect(v({ ...noPc, retried: true, elapsedMs: T.retryMs })).toBe('fail');
  });

  it('uses the given timeouts', () => {
    const t = { giveUpMs: 1000, retryMs: 500, noOfferMs: 800, recentCandidateMs: 100, hostGoneMs: 2000 };
    expect(connectVerdict({ ...base, elapsedMs: 1000 }, t)).toBe('retry');
    expect(connectVerdict({ ...base, retried: true, elapsedMs: 500 }, t)).toBe('fail');
    expect(connectVerdict({ ...base, hasPc: false, elapsedMs: 800 }, t)).toBe('retry');
  });
});

describe('parseConnectTimeouts', () => {
  it('defaults, partial overrides, junk ignored', () => {
    expect(parseConnectTimeouts(null)).toEqual(T);
    expect(parseConnectTimeouts('not json')).toEqual(T);
    expect(parseConnectTimeouts('[1,2]')).toEqual(T);
    expect(parseConnectTimeouts('{"giveUpMs":5000,"retryMs":-1,"noOfferMs":"x"}')).toEqual({ ...T, giveUpMs: 5000 });
    expect(parseConnectTimeouts('{"hostGoneMs":3000}')).toEqual({ ...T, hostGoneMs: 3000 });
  });
  it('defaults are 60 s / 30 s retry / 60 s no offer / 10 s recent candidate', () => {
    expect(T).toEqual({ giveUpMs: 60_000, retryMs: 30_000, noOfferMs: 60_000, recentCandidateMs: 10_000, hostGoneMs: 20_000 });
  });
});
