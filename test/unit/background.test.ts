import { describe, expect, it } from 'vitest';
import {
  BG_CHUNK_BYTES,
  BgAssembler,
  MAX_BG_BYTES,
  bgImageFromBytes,
  bgKey,
  DEFAULT_BG_VIEW,
  bgStyle,
  chunkBytes,
  edgeColour,
  hostBgAnnounce,
  parseBgAnnounce,
  parseBgControl,
  sha256Hex,
  withBgView,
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
  // An announce from a host before fit/pos/scrim/fill existed.
  const good = { hash: 'c'.repeat(64), size: 1234, mime: 'image/webp', w: 1280, h: 720 };
  const goodParsed = { ...good, fit: 'cover', pos: 'center', scrim: 'medium', tile: 'medium' };

  it('parses a valid announce and null (no background)', () => {
    expect(parseBgAnnounce(good)).toEqual(goodParsed);
    expect(parseBgAnnounce(null)).toBeNull();
  });

  it('parses fit, focal point, scrim and letterbox fill', () => {
    const full = { ...good, fit: 'contain', pos: 'top', scrim: 'light', tile: 'large', fill: '#a0b1c2' };
    expect(parseBgAnnounce(full)).toEqual(full);
    for (const fit of ['cover', 'contain', 'stretch', 'tile']) expect(parseBgAnnounce({ ...good, fit })!.fit).toBe(fit);
    for (const pos of ['top', 'center', 'bottom']) expect(parseBgAnnounce({ ...good, pos })!.pos).toBe(pos);
    for (const scrim of ['light', 'medium', 'strong']) expect(parseBgAnnounce({ ...good, scrim })!.scrim).toBe(scrim);
    for (const tile of ['small', 'medium', 'large']) expect(parseBgAnnounce({ ...good, tile })!.tile).toBe(tile);
  });

  it('back-compat: a missing fit/pos/scrim/tile means cover / center / medium / medium, and no fill', () => {
    const a = parseBgAnnounce(good)!;
    expect([a.fit, a.pos, a.scrim, a.tile]).toEqual(['cover', 'center', 'medium', 'medium']);
    expect('fill' in a).toBe(false);
  });

  it('invalid view values are ignored (defaults), the image is kept', () => {
    const a = parseBgAnnounce({ ...good, fit: 'zoom', pos: 42, scrim: 'none', tile: 'huge', fill: 'red' })!;
    expect(a).toEqual(goodParsed);
    expect(parseBgAnnounce({ ...good, fill: '#ABCDEF' })!.fill).toBeUndefined(); // lowercase hex only
    expect(parseBgAnnounce({ ...good, fill: '#abc' })!.fill).toBeUndefined();
    expect(parseBgAnnounce({ ...good, fill: 'url(x)' })!.fill).toBeUndefined();
    expect(parseBgAnnounce({ ...good, fit: { x: 1 } })!.fit).toBe('cover');
  });

  it('parseSignal keeps fit/pos/scrim/fill on the host hello', () => {
    const bg = { ...good, fit: 'tile', pos: 'bottom', scrim: 'strong', tile: 'small', fill: '#000000' };
    expect(parseSignal(JSON.stringify({ v: 1, type: 'hello', from: HOST, ts: Date.now(), role: 'host', bg }), HOST)!.bg).toEqual(bg);
    const odd = parseSignal(JSON.stringify({ v: 1, type: 'hello', from: HOST, ts: Date.now(), role: 'host', bg: { ...good, fit: 'x' } }), HOST)!;
    expect(odd.bg).toEqual(goodParsed);
  });

  it('a view change is a new key (redraw) but the same image (no new transfer)', () => {
    const a = parseBgAnnounce(good)!;
    const b = { ...a, fit: 'tile' as const };
    expect(bgKey(a)).not.toBe(bgKey(b));
    expect(bgKey(b)).not.toBe(bgKey({ ...b, tile: 'large' }));
    expect(bgKey(a)).toBe(bgKey(parseBgAnnounce(good)));
    expect(bgKey(null)).toBeNull();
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
    expect(parseSignal(hello(good), HOST)!.bg).toEqual(goodParsed);
    expect(parseSignal(hello(null), HOST)!.bg).toBeNull();
    const bad = parseSignal(hello({ ...good, size: 10 ** 9 }), HOST)!;
    expect(bad).not.toBeNull();
    expect('bg' in bad).toBe(false);
    expect('bg' in parseSignal(hello(good, HOST, 'chat'), HOST)!).toBe(false);
  });

  it('only the host’s own hello counts: a forged announce from anyone else is ignored', () => {
    // A listener (or a forger) sends a hello with a bg field, signed by its own key.
    const forged = parseSignal(JSON.stringify({ v: 1, type: 'hello', from: OTHER, ts: Date.now(), role: 'host', bg: good }), OTHER)!;
    expect(forged.bg).toEqual(goodParsed);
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

describe('background view', () => {
  it('maps each fit to CSS that every participant applies the same way', () => {
    const v = { ...DEFAULT_BG_VIEW };
    expect(bgStyle({ ...v, fit: 'cover', pos: 'top' })).toMatchObject({ backgroundSize: 'cover', backgroundPosition: 'center top', backgroundRepeat: 'no-repeat' });
    expect(bgStyle({ ...v, fit: 'contain', fill: '#112233' })).toMatchObject({ backgroundSize: 'contain', backgroundRepeat: 'no-repeat', backgroundColor: '#112233' });
    expect(bgStyle({ ...v, fit: 'stretch' })).toMatchObject({ backgroundSize: '100% 100%', backgroundRepeat: 'no-repeat' });
    expect(bgStyle({ ...v, fit: 'tile' })).toMatchObject({ backgroundSize: '33.333vw auto', backgroundRepeat: 'repeat' });
    expect(bgStyle({ ...v, fit: 'tile', tile: 'small' }).backgroundSize).toBe('20vw auto');
    expect(bgStyle({ ...v, fit: 'tile', tile: 'large' }).backgroundSize).toBe('50vw auto');
    // A preview frame: the same share of its own width.
    expect(bgStyle({ ...v, fit: 'tile' }, '%').backgroundSize).toBe('33.333% auto');
  });

  it('edge colour: the average of the outermost pixels, ignoring the inside', () => {
    const w = 4, h = 4;
    const d = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const edge = x === 0 || y === 0 || x === w - 1 || y === h - 1;
        d.set(edge ? [0x20, 0x40, 0x80, 255] : [255, 255, 255, 255], i);
      }
    expect(edgeColour(d, w, h)).toBe('#204080');
    expect(edgeColour(new Uint8ClampedArray(w * h * 4), w, h)).toBeUndefined(); // fully transparent
  });

  it('bgImageFromBytes carries the view and the fill', async () => {
    const { announce } = await bgImageFromBytes(bytes(100), 'image/webp', 10, 10, '#010203', { fit: 'contain', pos: 'center', scrim: 'light', tile: 'small' });
    expect(parseBgAnnounce(announce)).toEqual(announce);
    expect(announce.fill).toBe('#010203');
  });
});

describe('background crop vs view', () => {
  it('a view change (fit, focus, scrim, tile) keeps the hash and the bytes; other bytes (a new crop) change it', async () => {
    const img = await bgImageFromBytes(bytes(5000, 1), 'image/webp', 100, 100, '#000000');
    const tiled = withBgView(img, { fit: 'tile', tile: 'large', scrim: 'strong', pos: 'top' });
    expect(tiled.announce.hash).toBe(img.announce.hash);
    expect(tiled.bytes).toBe(img.bytes);
    expect(bgKey(tiled.announce)).not.toBe(bgKey(img.announce));
    const recropped = await bgImageFromBytes(bytes(4000, 2), 'image/webp', 50, 50, '#000000', { fit: 'tile', pos: 'top', scrim: 'strong', tile: 'large' });
    expect(recropped.announce.hash).not.toBe(img.announce.hash);
    expect(recropped.announce.fit).toBe('tile');
  });
});
