import { describe, expect, it } from 'vitest';
import {
  EventDeduper,
  REPLAY_WINDOW_SEC,
  MAX_CHAT_LENGTH,
  RateLimiter,
  Roster,
  cleanChatText,
  effectiveRole,
  isOfferer,
  isPolite,
  joinsVoiceMesh,
  linkKind,
  offersFirst,
  parseSealed,
  parseSignal,
  STAGE_TROUBLE_MS,
  anonymousTag,
  personId,
  profilePlacement,
  sanitizeProfile,
  stageMemberState,
  stageState,
  inviteStale,
  INVITE_STALE_MS,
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
  it('only the pinned host pubkey can be host; speaker needs the roster and the claim', () => {
    const r = new Roster(A);
    expect(effectiveRole('host', A, A, r)).toBe('host');
    expect(effectiveRole('listener', A, A, r)).toBe('host');
    expect(effectiveRole('host', B, A, r)).toBe('listener');
    // Self-declared speaker (v1 behaviour) is no longer enough.
    expect(effectiveRole('speaker', B, A, r)).toBe('listener');
    expect(effectiveRole(undefined, B, A, r)).toBe('listener');
    r.set(B, true);
    expect(effectiveRole('speaker', B, A, r)).toBe('speaker');
    // Approved but has not turned the mic on yet.
    expect(effectiveRole('listener', B, A, r)).toBe('listener');
  });

  it('listeners are not in the voice mesh; only the host feeds them', () => {
    expect(joinsVoiceMesh('host', 'speaker')).toBe(true);
    expect(joinsVoiceMesh('speaker', 'speaker')).toBe(true);
    expect(joinsVoiceMesh('host', 'listener')).toBe(false);
    expect(joinsVoiceMesh('listener', 'speaker')).toBe(false);
    expect(linkKind('host', 'speaker')).toBe('mesh');
    expect(linkKind('speaker', 'speaker')).toBe('mesh');
    expect(linkKind('host', 'listener')).toBe('feed');
    expect(linkKind('listener', 'host')).toBe('feed');
    expect(linkKind('speaker', 'listener')).toBe(null);
    expect(linkKind('listener', 'listener')).toBe(null);
  });

  it('the host always offers the feed; the mesh uses the smaller pubkey', () => {
    expect(offersFirst('feed', 'host', B, A)).toBe(true);
    expect(offersFirst('feed', 'listener', A, B)).toBe(false);
    expect(offersFirst('mesh', 'speaker', A, B)).toBe(true);
    expect(offersFirst('mesh', 'host', B, A)).toBe(false);
  });
});

const H = 'a'.repeat(64); // pinned host
const S = 'b'.repeat(64); // listener who becomes a speaker
const X = 'c'.repeat(64); // someone else

function msg(type: string, from: string, extra: Record<string, unknown> = {}, ts = Date.now()) {
  return { v: 1, type, from, profile: { name: 'n' }, ts, ...extra } as any;
}

describe('Roster: signed approve/revoke', () => {
  it('a host approve makes a speaker; revoke demotes back to listener', () => {
    const r = new Roster(H);
    expect(r.apply(msg('approve', H, { to: S }, 1))).toBe(true);
    expect(r.has(S)).toBe(true);
    expect(effectiveRole('speaker', S, H, r)).toBe('speaker');
    expect(r.apply(msg('revoke', H, { to: S }, 2))).toBe(true);
    expect(r.has(S)).toBe(false);
    expect(effectiveRole('speaker', S, H, r)).toBe('listener');
  });

  it('a forged approve from a non-host is ignored', () => {
    const r = new Roster(H);
    expect(r.apply(msg('approve', X, { to: X }, 1))).toBe(false);
    expect(r.apply(msg('approve', S, { to: S }, 2))).toBe(false);
    expect(r.apply(msg('hello', X, { speakers: [X] }, 3))).toBe(false);
    expect(r.list()).toEqual([]);
    expect(effectiveRole('speaker', X, H, r)).toBe('listener');
  });

  it('the host hello roster replaces the list; older host messages do not undo newer ones', () => {
    const r = new Roster(H);
    r.apply(msg('approve', H, { to: S }, 10));
    // A delayed hello from before the approve.
    expect(r.apply(msg('hello', H, { speakers: [] }, 5))).toBe(false);
    expect(r.has(S)).toBe(true);
    expect(r.apply(msg('hello', H, { speakers: [X] }, 20))).toBe(true);
    expect(r.list()).toEqual([X]);
    // The host cannot list itself as a speaker.
    r.apply(msg('hello', H, { speakers: [H, X] }, 30));
    expect(r.list()).toEqual([X]);
  });

  it('parseSignal cleans the room name in a hello and rejects a non-string one', () => {
    expect(parseSignal(JSON.stringify(msg('hello', H, { roomName: ' Talk\n night ' })), H)?.roomName).toBe('Talk night');
    expect(parseSignal(JSON.stringify(msg('hello', H, { roomName: '' })), H)?.roomName).toBe('');
    expect(parseSignal(JSON.stringify(msg('hello', H, { roomName: 5 })), H)).toBe(null);
  });

  it('parseSignal requires a pubkey subject for approve/revoke', () => {
    expect(parseSignal(JSON.stringify(msg('approve', H, { to: S })), H)?.to).toBe(S);
    expect(parseSignal(JSON.stringify(msg('approve', H)), H)).toBe(null);
    expect(parseSignal(JSON.stringify(msg('revoke', H, { to: 'nope' })), H)).toBe(null);
    // from must match the event signer: an approve "from" the host signed by someone else is dropped.
    expect(parseSignal(JSON.stringify(msg('approve', H, { to: S })), X)).toBe(null);
    expect(parseSignal(JSON.stringify(msg('hello', H, { speakers: ['x'] })), H)).toBe(null);
  });
});

describe('raise/lower', () => {
  it('raise and lower are valid directed messages', () => {
    expect(parseSignal(JSON.stringify(msg('raise', S, { to: H })), S)?.type).toBe('raise');
    expect(parseSignal(JSON.stringify(msg('lower', S, { to: H })), S)?.type).toBe('lower');
    expect(parseSignal(JSON.stringify(msg('hello', S, { to: H, role: 'listener', hand: true })), S)?.hand).toBe(true);
    expect(parseSignal(JSON.stringify(msg('hello', S, { hand: 'yes' })), S)).toBe(null);
  });
});

describe('chat', () => {
  it('validates, trims and length-caps the text', () => {
    expect(cleanChatText('  hi  ')).toBe('hi');
    expect(cleanChatText('')).toBe(null);
    expect(cleanChatText('   ')).toBe(null);
    expect(cleanChatText(42)).toBe(null);
    expect(cleanChatText('a'.repeat(MAX_CHAT_LENGTH))).toHaveLength(MAX_CHAT_LENGTH);
    expect(cleanChatText('a'.repeat(MAX_CHAT_LENGTH + 1))).toBe(null);
    // Counted in code points, so emoji are not penalised.
    expect(cleanChatText('😀'.repeat(MAX_CHAT_LENGTH))).not.toBe(null);
    expect(cleanChatText('a\u0000b\u001bc\nd')).toBe('abc\nd');
  });

  it('keeps markup as plain text (the UI renders with textContent)', () => {
    const evil = '<img src=x onerror=alert(1)><script>x</script>';
    expect(cleanChatText(evil)).toBe(evil);
    const m = parseSignal(JSON.stringify(msg('chat', S, { text: evil })), S);
    expect(m?.text).toBe(evil);
  });

  it('parseSignal drops chat without valid text', () => {
    expect(parseSignal(JSON.stringify(msg('chat', S, { text: '' })), S)).toBe(null);
    expect(parseSignal(JSON.stringify(msg('chat', S, { text: 'x'.repeat(501) })), S)).toBe(null);
    expect(parseSignal(JSON.stringify(msg('chat', S, { text: ' ok ' })), S)?.text).toBe('ok');
  });

  it('rate limit: burst of 3, then 1 per second', () => {
    const lim = new RateLimiter(3, 1000, 0);
    expect([lim.take(0), lim.take(0), lim.take(0), lim.take(0)]).toEqual([true, true, true, false]);
    expect(lim.take(500)).toBe(false);
    expect(lim.take(1000)).toBe(true);
    expect(lim.take(1100)).toBe(false);
    expect(lim.take(10_000)).toBe(true);
    expect(lim.take(10_000)).toBe(true);
    expect(lim.take(10_000)).toBe(true);
    expect(lim.take(10_000)).toBe(false);
  });
});

describe('sealed SDP/ICE', () => {
  it('offer/answer/ice need sdp/candidates either inline or sealed', () => {
    expect(parseSignal(JSON.stringify(msg('offer', S, { to: H, sealed: 'abc' })), S)?.sealed).toBe('abc');
    expect(parseSignal(JSON.stringify(msg('offer', S, { to: H })), S)).toBe(null);
    expect(parseSealed(JSON.stringify({ sdp: 'v=0' }), 'offer')).toEqual({ sdp: 'v=0' });
    expect(parseSealed(JSON.stringify({ candidates: [] }), 'ice')).toEqual({ candidates: [] });
    expect(parseSealed(JSON.stringify({}), 'answer')).toBe(null);
    expect(parseSealed('nope', 'ice')).toBe(null);
  });

  it('link must be mesh or feed', () => {
    expect(parseSignal(JSON.stringify(msg('ice', S, { to: H, link: 'feed', sealed: 'x' })), S)?.link).toBe('feed');
    expect(parseSignal(JSON.stringify(msg('ice', S, { to: H, link: 'sfu', sealed: 'x' })), S)).toBe(null);
  });
});

describe('room mode: where the profile goes', () => {
  it('anonymous: a listener hello carries no name until it chats or raises a hand', () => {
    expect(profilePlacement('anonymous', 'listener', 'hello', false)).toBe('none');
    expect(profilePlacement('anonymous', 'listener', 'lower', false)).toBe('none');
    expect(profilePlacement('anonymous', 'listener', 'chat', false)).toBe('clear');
    expect(profilePlacement('anonymous', 'listener', 'raise', false)).toBe('sealed');
    // after chatting or raising a hand the host knows the name, so hellos say it (to the host only)
    expect(profilePlacement('anonymous', 'listener', 'hello', true)).toBe('sealed');
  });

  it('named rooms: listener hello/raise carry the name sealed to the host, never in the clear', () => {
    for (const mode of ['named-host', 'named-everyone'] as const) {
      expect(profilePlacement(mode, 'listener', 'hello', false)).toBe('sealed');
      expect(profilePlacement(mode, 'listener', 'raise', false)).toBe('sealed');
      expect(profilePlacement(mode, 'listener', 'chat', false)).toBe('clear');
    }
  });

  it('listener offer/answer/ice/bye carry no name; host and speakers are public', () => {
    for (const type of ['offer', 'answer', 'ice', 'bye'] as const) expect(profilePlacement('named-host', 'listener', type, true)).toBe('none');
    for (const mode of ['named-host', 'named-everyone', 'anonymous'] as const) {
      expect(profilePlacement(mode, 'host', 'hello', false)).toBe('clear');
      expect(profilePlacement(mode, 'speaker', 'hello', false)).toBe('clear');
    }
  });

  it('parseSignal: a hello may come without a profile, chat may not', () => {
    const hello = { v: 1, type: 'hello', from: S, to: H, role: 'listener', ts: Date.now() };
    expect(parseSignal(JSON.stringify(hello), S)?.profile).toBeUndefined();
    expect(parseSignal(JSON.stringify({ ...hello, type: 'chat', to: undefined, text: 'hi' }), S)).toBe(null);
    expect(parseSignal(JSON.stringify({ ...hello, profile: { name: '' } }), S)).toBe(null);
  });

  it('parseSealed: hello/raise carry a sealed profile; offer may add one', () => {
    expect(parseSealed(JSON.stringify({ profile: { name: 'Lia' } }), 'hello')).toEqual({ profile: { name: 'Lia' } });
    expect(parseSealed(JSON.stringify({ profile: { name: 'Lia' } }), 'raise')).toEqual({ profile: { name: 'Lia' } });
    expect(parseSealed(JSON.stringify({}), 'hello')).toBe(null);
    expect(parseSealed(JSON.stringify({ profile: { name: ' ' } }), 'hello')).toBe(null);
    expect(parseSealed(JSON.stringify({ profile: { name: 'Lia' } }), 'chat')).toBe(null);
  });

  it('host hello: mode, people and live are validated; an unknown mode reads as anonymous', () => {
    const base = { v: 1, type: 'hello', from: H, role: 'host', profile: { name: 'Hana' }, ts: Date.now() };
    expect(parseSignal(JSON.stringify({ ...base, mode: 'named-everyone' }), H)?.mode).toBe('named-everyone');
    expect(parseSignal(JSON.stringify({ ...base, mode: 'future' }), H)?.mode).toBe('anonymous');
    const people = [[personId(S), '  Lia ']];
    expect(parseSignal(JSON.stringify({ ...base, people }), H)?.people).toEqual([[personId(S), 'Lia']]);
    expect(parseSignal(JSON.stringify({ ...base, people: [['xyz', 'Lia']] }), H)).toBe(null);
    expect(parseSignal(JSON.stringify({ ...base, people: [[personId(S), '']] }), H)).toBe(null);
    expect(parseSignal(JSON.stringify({ ...base, live: [S] }), H)?.live).toEqual([S]);
    expect(parseSignal(JSON.stringify({ ...base, live: ['nope'] }), H)).toBe(null);
  });

  it('anonymous label tag and person id come from the pubkey', () => {
    expect(anonymousTag('a1b2' + '0'.repeat(60))).toBe('a1b2');
    expect(personId(S)).toHaveLength(16);
  });
});

describe('stage state after Start speaking', () => {
  it('idle → connecting → live, or trouble after 20 s', () => {
    const t0 = 1_000_000;
    expect(stageState(false, false, t0, t0)).toBe('idle');
    expect(stageState(true, false, t0, t0)).toBe('connecting');
    expect(stageState(true, false, t0, t0 + STAGE_TROUBLE_MS - 1)).toBe('connecting');
    expect(stageState(true, false, t0, t0 + STAGE_TROUBLE_MS)).toBe('trouble');
    expect(stageState(true, true, t0, t0 + 1)).toBe('live');
    expect(stageState(true, true, t0, t0 + STAGE_TROUBLE_MS * 2)).toBe('live');
    // Retry restarts the clock.
    expect(stageState(true, false, t0 + STAGE_TROUBLE_MS, t0 + STAGE_TROUBLE_MS + 1)).toBe('connecting');
  });
});

describe('stage member state (approved people on stage)', () => {
  it('invited until they claim speaker, then connecting until connected, then live', () => {
    expect(stageMemberState(false, false, false)).toBeNull();
    // A claim without the host's approval is not on stage.
    expect(stageMemberState(false, true, true)).toBeNull();
    expect(stageMemberState(true, false, false)).toBe('invited');
    // Not claiming speaker wins over a stale "connected" (e.g. stepped down, link still up).
    expect(stageMemberState(true, false, true)).toBe('invited');
    expect(stageMemberState(true, true, false)).toBe('connecting');
    expect(stageMemberState(true, true, true)).toBe('live');
  });
  it('"Not started yet" after INVITE_STALE_MS', () => {
    const t0 = 1_000_000;
    expect(inviteStale(t0, t0)).toBe(false);
    expect(inviteStale(t0, t0 + INVITE_STALE_MS - 1)).toBe(false);
    expect(inviteStale(t0, t0 + INVITE_STALE_MS)).toBe(true);
  });
});
