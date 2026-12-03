import { describe, expect, it } from 'vitest';
import {
  EventDeduper,
  REPLAY_WINDOW_SEC,
  effectiveRole,
  isOfferer,
  isPolite,
  joinsVoiceMesh,
  parseSignal,
  sanitizeProfile,
  withinReplayWindow,
} from '../../src/signal';

const A = '1'.repeat(64);
const B = 'f'.repeat(64);

describe('offer role', () => {
  it('exactly one side of a pair offers: the smaller pubkey', () => {
    expect(isOfferer(A, B)).toBe(true);
    expect(isOfferer(B, A)).toBe(false);
    for (let i = 0; i < 50; i++) {
      const x = crypto.randomUUID();
      const y = crypto.randomUUID();
      if (x === y) continue;
      expect(isOfferer(x, y)).not.toBe(isOfferer(y, x));
    }
  });

  it('the offerer is the impolite peer', () => {
    expect(isPolite(A, B)).toBe(false);
    expect(isPolite(B, A)).toBe(true);
  });
});

describe('replay window', () => {
  const now = 1_800_000_000_000;
  const nowSec = now / 1000;
  it('accepts recent events and drops old or far-future ones', () => {
    expect(withinReplayWindow(nowSec, now)).toBe(true);
    expect(withinReplayWindow(nowSec - REPLAY_WINDOW_SEC, now)).toBe(true);
    expect(withinReplayWindow(nowSec - REPLAY_WINDOW_SEC - 1, now)).toBe(false);
    expect(withinReplayWindow(nowSec - 3600, now)).toBe(false);
    expect(withinReplayWindow(nowSec + REPLAY_WINDOW_SEC + 1, now)).toBe(false);
  });
});

describe('EventDeduper', () => {
  it('reports repeats and forgets after the ttl', () => {
    const d = new EventDeduper(1000);
    expect(d.seen('a', 0)).toBe(false);
    expect(d.seen('a', 10)).toBe(true);
    expect(d.seen('b', 10)).toBe(false);
    d.prune(2000);
    expect(d.size).toBe(0);
  });

  it('stays bounded', () => {
    const d = new EventDeduper(1000);
    for (let i = 0; i < 2000; i++) d.seen(String(i), i * 10);
    expect(d.size).toBeLessThan(700);
  });
});

describe('roles', () => {
  it('only the pinned host pubkey can be host', () => {
    expect(effectiveRole('host', A, A)).toBe('host');
    expect(effectiveRole('speaker', A, A)).toBe('host');
    expect(effectiveRole('host', B, A)).toBe('listener');
    expect(effectiveRole('speaker', B, A)).toBe('speaker');
    expect(effectiveRole(undefined, B, A)).toBe('listener');
  });

  it('listeners are not in the voice mesh', () => {
    expect(joinsVoiceMesh('host', 'speaker')).toBe(true);
    expect(joinsVoiceMesh('speaker', 'speaker')).toBe(true);
    expect(joinsVoiceMesh('host', 'listener')).toBe(false);
    expect(joinsVoiceMesh('listener', 'speaker')).toBe(false);
  });
});

describe('parseSignal', () => {
  const base = { v: 1, type: 'hello', from: A, profile: { name: 'x' }, ts: 1, role: 'speaker' };
  it('accepts a valid message', () => {
    expect(parseSignal(JSON.stringify(base), A)?.type).toBe('hello');
  });
  it('rejects a from that does not match the event signer', () => {
    expect(parseSignal(JSON.stringify(base), B)).toBeNull();
  });
  it('rejects malformed content', () => {
    expect(parseSignal('not json', A)).toBeNull();
    expect(parseSignal(JSON.stringify({ ...base, type: 'evil' }), A)).toBeNull();
    expect(parseSignal(JSON.stringify({ ...base, role: 'admin' }), A)).toBeNull();
    expect(parseSignal(JSON.stringify({ ...base, type: 'offer' }), A)).toBeNull();
    expect(parseSignal(JSON.stringify({ ...base, v: 2 }), A)).toBeNull();
  });
  it('rejects a missing profile name', () => {
    expect(parseSignal(JSON.stringify({ ...base, profile: { name: ' ' } }), A)).toBeNull();
    expect(parseSignal(JSON.stringify({ ...base, profile: undefined }), A)).toBeNull();
  });
});

describe('sanitizeProfile', () => {
  it('truncates long names and keeps only safe optional fields', () => {
    expect(sanitizeProfile({ name: 'y'.repeat(100) })!.name).toHaveLength(40);
    expect(sanitizeProfile({ name: 'a', iconUrl: 'https://x.example/i.png', source: 'nostr' })).toEqual({
      name: 'a',
      iconUrl: 'https://x.example/i.png',
      source: 'nostr',
    });
    expect(sanitizeProfile({ name: 'a', iconUrl: 'javascript:alert(1)', source: 'No Way!' })).toEqual({ name: 'a' });
  });
  it('never trusts a sender-claimed verified flag', () => {
    expect(sanitizeProfile({ name: 'a', verified: true })!.verified).toBeUndefined();
  });
});
