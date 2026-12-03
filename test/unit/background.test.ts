import { describe, expect, it } from 'vitest';
import {
  BG_CHUNK_BYTES,
  BgAssembler,
  MAX_BG_BYTES,
  bgImageFromBytes,
  chunkBytes,
  hostBgAnnounce,
  parseBgAnnounce,
  parseBgControl,
  sha256Hex,
} from '../../src/background';
import { parseSignal } from '../../src/signal';

const HOST = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

function bytes(n: number, seed = 1): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) & 0xff;
  return b;
}

async function transfer(img: Uint8Array, mutate?: (chunks: Uint8Array[]) => Uint8Array[]) {
  const { announce } = await bgImageFromBytes(img, 'image/webp', 640, 360);
  const a = new BgAssembler(announce);
  expect(a.start({ hash: announce.hash, size: announce.size })).toBe(true);
  let chunks: Uint8Array[] = chunkBytes(img).map((c) => c.slice());
  if (mutate) chunks = mutate(chunks);
  let last: string = 'more';
  for (const c of chunks) {
    last = a.push(c);
    if (last !== 'more') break;
  }
  return { last, out: last === 'complete' ? await a.finish() : null, announce };
}

describe('background chunks', () => {
  it('splits into 16 KB chunks and reassembles to the same bytes; the hash matches', async () => {
    const img = bytes(100_000);
    const chunks = chunkBytes(img);
    expect(chunks).toHaveLength(Math.ceil(100_000 / BG_CHUNK_BYTES));
    expect(chunks.every((c) => c.length <= BG_CHUNK_BYTES)).toBe(true);
    const { last, out, announce } = await transfer(img);
    expect(last).toBe('complete');
    expect(out).toEqual(img);
    expect(announce.hash).toBe(await sha256Hex(img));
    expect(announce.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a corrupted chunk (hash mismatch)', async () => {
    const { last, out } = await transfer(bytes(50_000), (cs) => {
      cs[1][7] ^= 0xff;
      return cs;
    });
    expect(last).toBe('complete');
    expect(out).toBeNull();
  });

  it('rejects more bytes than announced', async () => {
    const { last, out } = await transfer(bytes(40_000), (cs) => [...cs, new Uint8Array(10)]);
    expect(last).toBe('complete'); // stops at the announced size …
    expect(out).toEqual(bytes(40_000));
    const { announce } = await bgImageFromBytes(bytes(40_000), 'image/jpeg', 10, 10);
    const a = new BgAssembler(announce);
    a.start({ hash: announce.hash, size: announce.size });
    expect(a.push(new Uint8Array(40_001))).toBe('error'); // … and a chunk past it is an error
    expect(await a.finish()).toBeNull();
  });

  it('rejects a header that does not match the announce, and chunks before a header', async () => {
    const { announce } = await bgImageFromBytes(bytes(1000), 'image/webp', 10, 10);
    const a = new BgAssembler(announce);
    expect(a.push(new Uint8Array(10))).toBe('error');
    expect(a.start({ hash: OTHER, size: 1000 })).toBe(false);
    const b = new BgAssembler(announce);
    expect(b.start({ hash: announce.hash, size: 999 })).toBe(false);
  });

  it('an incomplete transfer gives nothing', async () => {
    const { announce } = await bgImageFromBytes(bytes(1000), 'image/webp', 10, 10);
    const a = new BgAssembler(announce);
    a.start({ hash: announce.hash, size: 1000 });
    expect(a.push(bytes(500))).toBe('more');
    expect(await a.finish()).toBeNull();
  });
});

describe('background announce', () => {
  const good = { hash: 'c'.repeat(64), size: 1234, mime: 'image/webp', w: 1280, h: 720 };

  it('parses a valid announce and null (no background)', () => {
    expect(parseBgAnnounce(good)).toEqual(good);
    expect(parseBgAnnounce(null)).toBeNull();
  });

  it('ignores malformed announces: bad hash, too large, other types, odd sizes', () => {
    expect(parseBgAnnounce({ ...good, hash: 'xyz' })).toBeUndefined();
    expect(parseBgAnnounce({ ...good, size: MAX_BG_BYTES + 1 })).toBeUndefined();
    expect(parseBgAnnounce({ ...good, size: 0 })).toBeUndefined();
    expect(parseBgAnnounce({ ...good, mime: 'image/svg+xml' })).toBeUndefined();
    expect(parseBgAnnounce({ ...good, mime: 'text/html' })).toBeUndefined();
    expect(parseBgAnnounce({ ...good, w: 0 })).toBeUndefined();
    expect(parseBgAnnounce({ ...good, h: 1.5 })).toBeUndefined();
    expect(parseBgAnnounce('x')).toBeUndefined();
    expect(parseBgAnnounce(undefined)).toBeUndefined();
  });

  it('parseSignal keeps a valid announce on hello, drops a malformed one (not the hello) and any on other types', () => {
    const hello = (bg: unknown, from = HOST, type = 'hello') => JSON.stringify({ v: 1, type, from, ts: Date.now(), role: 'host', bg, ...(type === 'chat' ? { text: 'hi', profile: { name: 'x' } } : {}) });
    expect(parseSignal(hello(good), HOST)!.bg).toEqual(good);
    expect(parseSignal(hello(null), HOST)!.bg).toBeNull();
    const bad = parseSignal(hello({ ...good, size: 10 ** 9 }), HOST)!;
    expect(bad).not.toBeNull();
    expect('bg' in bad).toBe(false);
    expect('bg' in parseSignal(hello(good, HOST, 'chat'), HOST)!).toBe(false);
  });

  it('only the host’s own hello counts: a forged announce from anyone else is ignored', () => {
    // A listener (or a forger) sends a hello with a bg field, signed by its own key.
    const forged = parseSignal(JSON.stringify({ v: 1, type: 'hello', from: OTHER, ts: Date.now(), role: 'host', bg: good }), OTHER)!;
    expect(forged.bg).toEqual(good);
    expect(hostBgAnnounce(forged, HOST)).toBeUndefined();
    // Claiming to be the host with another key fails earlier: `from` must be the signer.
    expect(parseSignal(JSON.stringify({ v: 1, type: 'hello', from: HOST, ts: Date.now(), bg: good }), OTHER)).toBeNull();
    // The host's hello counts, null included (removal).
    const real = parseSignal(JSON.stringify({ v: 1, type: 'hello', from: HOST, ts: Date.now(), role: 'host', bg: null }), HOST)!;
    expect(hostBgAnnounce(real, HOST)).toBeNull();
    // A host hello without the field changes nothing.
    expect(hostBgAnnounce({ type: 'hello', from: HOST }, HOST)).toBeUndefined();
  });

  it('control messages on the channel', () => {
    expect(parseBgControl(JSON.stringify({ bgWant: good.hash }))).toEqual({ bgWant: good.hash });
    expect(parseBgControl(JSON.stringify({ bgStart: { hash: good.hash, size: 10 } }))).toEqual({ bgStart: { hash: good.hash, size: 10 } });
    expect(parseBgControl(JSON.stringify({ bgStart: { hash: good.hash, size: MAX_BG_BYTES + 1 } }))).toBeNull();
    expect(parseBgControl('{"bgWant":"zz"}')).toBeNull();
    expect(parseBgControl('not json')).toBeNull();
  });
});
