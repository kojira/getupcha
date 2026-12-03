// Room background picked by the host: announced in the host's signed hello,
// the bytes go peer to peer over a reliable data channel ('bg') on the links
// with the host, in chunks, and are shown only after the SHA-256 matches.
// Nothing goes through the relays except the small announce.
import { cropOutputSize, fullCrop, roundCrop, type CropRect } from './crop';

/** How the image fills the room: crop to cover, show whole (letterboxed), stretch, or repeat. */
export type BgFit = 'cover' | 'contain' | 'stretch' | 'tile';
/** Focal point for `cover`. */
export type BgPos = 'top' | 'center' | 'bottom';
/** Strength of the theme-coloured scrim over the image. */
export type BgScrim = 'light' | 'medium' | 'strong';
/** Tile width for `tile`: a fifth, a third or half of the room's width. */
export type BgTile = 'small' | 'medium' | 'large';
export const BG_FITS: readonly BgFit[] = ['cover', 'contain', 'stretch', 'tile'];
export const BG_POSITIONS: readonly BgPos[] = ['top', 'center', 'bottom'];
export const BG_SCRIMS: readonly BgScrim[] = ['light', 'medium', 'strong'];
export const BG_TILES: readonly BgTile[] = ['small', 'medium', 'large'];
/** Tile width as a percentage of the room's width. */
const TILE_PERCENT: Record<BgTile, string> = { small: '20', medium: '33.333', large: '50' };

/** How the host wants everyone to render the image (part of the announce). */
export interface BgView {
  fit: BgFit;
  pos: BgPos;
  scrim: BgScrim;
  tile: BgTile;
}
export const DEFAULT_BG_VIEW: BgView = { fit: 'cover', pos: 'center', scrim: 'medium', tile: 'medium' };

/** What the host's hello says about the background; null = none. */
export interface BgAnnounce extends BgView {
  /** SHA-256 of the image bytes, hex */
  hash: string;
  /** bytes */
  size: number;
  mime: BgMime;
  w: number;
  h: number;
  /** letterbox colour for `contain` (#rrggbb): the average of the image's edge pixels, computed by the host when encoding */
  fill?: string;
}

export type BgMime = 'image/webp' | 'image/jpeg';
const MIMES: ReadonlySet<string> = new Set(['image/webp', 'image/jpeg']);

/** Receivers reject anything larger than this (and larger than announced). */
export const MAX_BG_BYTES = 512 * 1024;
/** What the host's re-encoding aims for. */
export const TARGET_BG_BYTES = 150 * 1024;
/** Long side of the re-encoded image. */
export const BG_MAX_SIDE = 1280;
export const BG_CHUNK_BYTES = 16 * 1024;
/** Data channel label for background transfers. */
export const BG_CHANNEL = 'bg';
/** The host sends one image to one peer at most this many times (a peer asking again and again gets nothing more). */
export const MAX_BG_SENDS_PER_PEER = 5;
const MAX_SIDE_ANNOUNCED = 8192;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX_COLOUR = /^#[0-9a-f]{6}$/;

function pick<T extends string>(x: unknown, allowed: readonly T[], fallback: T): T {
  return typeof x === 'string' && (allowed as readonly string[]).includes(x) ? (x as T) : fallback;
}

/**
 * Validates an announce from a decrypted hello. Returns the announce, null
 * (no background), or undefined if it is absent or malformed (then ignored).
 */
export function parseBgAnnounce(x: unknown): BgAnnounce | null | undefined {
  if (x === null) return null;
  if (!x || typeof x !== 'object') return undefined;
  const { hash, size, mime, w, h, fit, pos, scrim, tile, fill } = x as Record<string, unknown>;
  if (typeof hash !== 'string' || !HEX64.test(hash)) return undefined;
  if (!Number.isInteger(size) || (size as number) < 1 || (size as number) > MAX_BG_BYTES) return undefined;
  if (typeof mime !== 'string' || !MIMES.has(mime)) return undefined;
  const side = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= MAX_SIDE_ANNOUNCED;
  if (!side(w) || !side(h)) return undefined;
  // The view fields are optional (older hosts send none); missing or unknown values fall back to the defaults.
  return {
    hash,
    size: size as number,
    mime: mime as BgMime,
    w: w as number,
    h: h as number,
    fit: pick(fit, BG_FITS, DEFAULT_BG_VIEW.fit),
    pos: pick(pos, BG_POSITIONS, DEFAULT_BG_VIEW.pos),
    scrim: pick(scrim, BG_SCRIMS, DEFAULT_BG_VIEW.scrim),
    tile: pick(tile, BG_TILES, DEFAULT_BG_VIEW.tile),
    ...(typeof fill === 'string' && HEX_COLOUR.test(fill) ? { fill } : {}),
  };
}

/** Everything that changes what is shown (image and view); equal keys = nothing to redraw. */
export function bgKey(a: BgAnnounce | null | undefined): string | null {
  return a ? [a.hash, a.fit, a.pos, a.scrim, a.tile, a.fill ?? ''].join('|') : null;
}

/** The same announce for the same image, with another view. */
export function withBgView(img: BgImage, view: Partial<BgView>): BgImage {
  return { bytes: img.bytes, announce: { ...img.announce, ...view } };
}

/**
 * CSS for a background layer showing `a`. `unit` sizes the tiles for `tile`:
 * 'vw' for the full-screen room layer, '%' for a smaller preview frame (the
 * same share of its width).
 */
export function bgStyle(a: BgView & { fill?: string }, unit: 'vw' | '%' = 'vw'): { backgroundSize: string; backgroundPosition: string; backgroundRepeat: string; backgroundColor: string } {
  switch (a.fit) {
    case 'contain':
      return { backgroundSize: 'contain', backgroundPosition: 'center', backgroundRepeat: 'no-repeat', backgroundColor: a.fill ?? '' };
    case 'stretch':
      return { backgroundSize: '100% 100%', backgroundPosition: 'center', backgroundRepeat: 'no-repeat', backgroundColor: '' };
    case 'tile':
      return { backgroundSize: `${TILE_PERCENT[a.tile] ?? TILE_PERCENT.medium}${unit} auto`, backgroundPosition: 'center', backgroundRepeat: 'repeat', backgroundColor: '' };
    default:
      return { backgroundSize: 'cover', backgroundPosition: `center ${a.pos}`, backgroundRepeat: 'no-repeat', backgroundColor: '' };
  }
}

/**
 * The average colour of the outermost pixels of an RGBA image (#rrggbb), used
 * as the letterbox fill for `contain`; undefined if the edge is transparent.
 */
export function edgeColour(data: Uint8ClampedArray | Uint8Array, w: number, h: number): string | undefined {
  let r = 0, g = 0, b = 0, n = 0;
  const add = (x: number, y: number) => {
    const i = (y * w + x) * 4;
    const a = data[i + 3] / 255;
    r += data[i] * a;
    g += data[i + 1] * a;
    b += data[i + 2] * a;
    n += a;
  };
  for (let x = 0; x < w; x++) {
    add(x, 0);
    if (h > 1) add(x, h - 1);
  }
  for (let y = 1; y < h - 1; y++) {
    add(0, y);
    if (w > 1) add(w - 1, y);
  }
  if (n < 1) return undefined;
  const hex = (v: number) => Math.round(v / n).toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

/**
 * The background announce we act on: only from the host's own hello (the
 * caller has checked the event signature and that `from` is the signer), so a
 * forged announce from anyone else is ignored. undefined = nothing to apply.
 */
export function hostBgAnnounce(m: { type: string; from: string; bg?: BgAnnounce | null }, hostPubkey: string): BgAnnounce | null | undefined {
  if (m.type !== 'hello' || m.from !== hostPubkey) return undefined;
  return m.bg;
}

/** Same image (the view may differ). */
export function sameBg(a: BgAnnounce | null | undefined, b: BgAnnounce | null | undefined): boolean {
  return (a?.hash ?? null) === (b?.hash ?? null);
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Splits the image into data channel messages of at most `size` bytes. */
export function chunkBytes(bytes: Uint8Array, size = BG_CHUNK_BYTES): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.subarray(i, Math.min(i + size, bytes.length)));
  return out;
}

/** Control messages on the 'bg' channel (JSON strings; image chunks are binary). */
export type BgControl = { bgStart: { hash: string; size: number } } | { bgWant: string };

export function parseBgControl(data: string): BgControl | null {
  let x: any;
  try {
    x = JSON.parse(data);
  } catch {
    return null;
  }
  if (x && typeof x.bgWant === 'string' && HEX64.test(x.bgWant)) return { bgWant: x.bgWant };
  const s = x?.bgStart;
  if (s && typeof s.hash === 'string' && HEX64.test(s.hash) && Number.isInteger(s.size) && s.size >= 1 && s.size <= MAX_BG_BYTES) {
    return { bgStart: { hash: s.hash, size: s.size } };
  }
  return null;
}

/**
 * Reassembles one transfer for the announced image. Rejects a start that
 * does not match the announce, more bytes than announced (or than
 * MAX_BG_BYTES), and in `finish` a hash that does not match.
 */
export class BgAssembler {
  private parts: Uint8Array[] = [];
  private received = 0;
  private started = false;
  failed = false;

  constructor(readonly announce: BgAnnounce) {}

  /** true if the header fits the announce (then chunks are accepted) */
  start(h: { hash: string; size: number }): boolean {
    if (h.hash !== this.announce.hash || h.size !== this.announce.size || h.size > MAX_BG_BYTES) {
      this.failed = true;
      return false;
    }
    this.started = true;
    this.parts = [];
    this.received = 0;
    return true;
  }

  /** 'more' (keep going), 'complete' (all announced bytes are here) or 'error' (dropped) */
  push(chunk: Uint8Array): 'more' | 'complete' | 'error' {
    if (!this.started || this.failed) return 'error';
    if (this.received + chunk.length > this.announce.size || this.received + chunk.length > MAX_BG_BYTES) {
      this.failed = true;
      this.parts = [];
      return 'error';
    }
    this.parts.push(chunk.slice());
    this.received += chunk.length;
    return this.received === this.announce.size ? 'complete' : 'more';
  }

  /** The verified bytes, or null if incomplete or the hash does not match. */
  async finish(): Promise<Uint8Array | null> {
    if (this.failed || !this.started || this.received !== this.announce.size) return null;
    const bytes = new Uint8Array(this.received);
    let o = 0;
    for (const p of this.parts) {
      bytes.set(p, o);
      o += p.length;
    }
    this.parts = [];
    if ((await sha256Hex(bytes)) !== this.announce.hash) {
      this.failed = true;
      return null;
    }
    return bytes;
  }
}

/** A background ready to announce and send. */
export interface BgImage {
  announce: BgAnnounce;
  bytes: Uint8Array;
}

export async function bgImageFromBytes(bytes: Uint8Array, mime: BgMime, w: number, h: number, fill?: string, view: BgView = DEFAULT_BG_VIEW): Promise<BgImage> {
  return { bytes, announce: { hash: await sha256Hex(bytes), size: bytes.length, mime, w, h, ...view, ...(fill ? { fill } : {}) } };
}

/** Host only: the picked file as it is (never sent), kept in memory so the host can crop again without picking again. */
export interface BgSource {
  blob: Blob;
  /** size of the decoded image (EXIF orientation applied) */
  w: number;
  h: number;
}

/** Host: checks and measures a picked file. Throws 'not-image' or a decoding error. */
export async function loadBgSource(file: Blob): Promise<BgSource> {
  if (!file.type.startsWith('image/')) throw new Error('not-image');
  const bitmap = await createImageBitmap(file);
  try {
    return { blob: file, w: bitmap.width, h: bitmap.height };
  } finally {
    bitmap.close();
  }
}

/**
 * Host: re-encodes a picked image in the browser (canvas). Only the `crop`
 * region (original pixels; default the whole image) is drawn, scaled down so
 * its long side fits BG_MAX_SIDE (aspect ratio kept), WebP (JPEG where WebP
 * encoding is missing), lowering quality and then size until it is under
 * TARGET_BG_BYTES. Receivers only ever get this cropped image. Re-encoding
 * drops EXIF and any other metadata. Throws 'not-image' / 'too-big' /
 * decoding errors.
 */
export async function encodeBackground(file: Blob, view: BgView = DEFAULT_BG_VIEW, crop?: CropRect): Promise<BgImage> {
  if (!file.type.startsWith('image/')) throw new Error('not-image');
  const bitmap = await createImageBitmap(file);
  try {
    const r = roundCrop(crop ?? fullCrop(bitmap.width, bitmap.height), bitmap.width, bitmap.height);
    const draw = (canvas: HTMLCanvasElement, w: number, h: number) => {
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, r.x, r.y, r.w, r.h, 0, 0, w, h);
      return ctx;
    };
    // The letterbox colour for `contain`, from a small copy of the cropped image.
    const fill = edgeColour(draw(document.createElement('canvas'), 32, 32).getImageData(0, 0, 32, 32).data, 32, 32);
    const finish = async (blob: Blob, w: number, h: number): Promise<BgImage> => {
      const mime: BgMime = blob.type === 'image/webp' ? 'image/webp' : 'image/jpeg';
      return bgImageFromBytes(new Uint8Array(await blob.arrayBuffer()), mime, w, h, fill, view);
    };
    let best: { blob: Blob; w: number; h: number } | null = null;
    for (const side of [BG_MAX_SIDE, 960, 720]) {
      const { w, h } = cropOutputSize(r, side);
      const canvas = document.createElement('canvas');
      draw(canvas, w, h);
      for (const q of [0.7, 0.6, 0.5, 0.4]) {
        let blob = await toBlob(canvas, 'image/webp', q);
        if (!blob || blob.type !== 'image/webp') blob = await toBlob(canvas, 'image/jpeg', q);
        if (!blob) continue;
        if (!best || blob.size < best.blob.size) best = { blob, w, h };
        if (blob.size <= TARGET_BG_BYTES) return finish(blob, w, h);
      }
    }
    if (best && best.blob.size <= MAX_BG_BYTES) return finish(best.blob, best.w, best.h);
    throw new Error('too-big');
  } finally {
    bitmap.close();
  }
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}
