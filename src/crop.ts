// Crop rectangle math for the host's background crop editor. Rectangles are in
// the original image's pixels; the crop is applied on the host when encoding,
// so receivers only ever get the cropped image.

export interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Aspect presets in the crop editor: free, the current screen, square, landscape and portrait video. */
export type CropAspect = 'free' | 'screen' | '1:1' | '16:9' | '9:16';
export const CROP_ASPECTS: readonly CropAspect[] = ['free', 'screen', '1:1', '16:9', '9:16'];
export type CropCorner = 'nw' | 'ne' | 'sw' | 'se';
export const CROP_CORNERS: readonly CropCorner[] = ['nw', 'ne', 'sw', 'se'];

/** Smallest crop side in image pixels (smaller images: the whole side). */
export const MIN_CROP_SIDE = 16;

/** Width / height for a preset; null = free. `screen` is the current viewport. */
export function cropAspectRatio(a: CropAspect, screen: { w: number; h: number }): number | null {
  switch (a) {
    case 'screen':
      return screen.w > 0 && screen.h > 0 ? screen.w / screen.h : null;
    case '1:1':
      return 1;
    case '16:9':
      return 16 / 9;
    case '9:16':
      return 9 / 16;
    default:
      return null;
  }
}

/** The whole image (リセット). */
export function fullCrop(iw: number, ih: number): CropRect {
  return { x: 0, y: 0, w: iw, h: ih };
}

export function isFullCrop(r: CropRect, iw: number, ih: number): boolean {
  return r.x === 0 && r.y === 0 && r.w === iw && r.h === ih;
}

export function sameCrop(a: CropRect, b: CropRect): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const minSide = (side: number) => Math.min(MIN_CROP_SIDE, side);

/** Keeps a rectangle inside the image with at least the minimum size (size first, then position). */
export function clampCrop(r: CropRect, iw: number, ih: number): CropRect {
  const w = clamp(r.w, minSide(iw), iw);
  const h = clamp(r.h, minSide(ih), ih);
  return { x: clamp(r.x, 0, iw - w), y: clamp(r.y, 0, ih - h), w, h };
}

/** Whole pixels inside the image (what the encoder draws). */
export function roundCrop(r: CropRect, iw: number, ih: number): CropRect {
  const x = clamp(Math.round(r.x), 0, iw - 1);
  const y = clamp(Math.round(r.y), 0, ih - 1);
  return { x, y, w: clamp(Math.round(r.w), 1, iw - x), h: clamp(Math.round(r.h), 1, ih - y) };
}

/** Moves the rectangle by (dx, dy), stopping at the image edges. */
export function moveCrop(r: CropRect, dx: number, dy: number, iw: number, ih: number): CropRect {
  return clampCrop({ ...r, x: r.x + dx, y: r.y + dy }, iw, ih);
}

/**
 * The largest rectangle with this aspect ratio (w/h) that fits in the image,
 * centred where `around` is centred (moved back inside the image if needed).
 */
export function aspectCrop(around: CropRect, ratio: number, iw: number, ih: number): CropRect {
  let w = iw;
  let h = w / ratio;
  if (h > ih) {
    h = ih;
    w = h * ratio;
  }
  const cx = around.x + around.w / 2;
  const cy = around.y + around.h / 2;
  return { x: clamp(cx - w / 2, 0, iw - w), y: clamp(cy - h / 2, 0, ih - h), w, h };
}

/**
 * Drags one corner by (dx, dy) from the rectangle `r` (the opposite corner
 * stays put). With a ratio the height follows the width. Never leaves the
 * image, never smaller than the minimum.
 */
export function resizeCrop(r: CropRect, corner: CropCorner, dx: number, dy: number, iw: number, ih: number, ratio: number | null): CropRect {
  const west = corner === 'nw' || corner === 'sw';
  const north = corner === 'nw' || corner === 'ne';
  // The fixed corner and the room from it to the image edge in the drag direction.
  const ax = west ? r.x + r.w : r.x;
  const ay = north ? r.y + r.h : r.y;
  const maxW = west ? ax : iw - ax;
  const maxH = north ? ay : ih - ay;
  let w = r.w + (west ? -dx : dx);
  let h = r.h + (north ? -dy : dy);
  if (ratio) {
    // Follow whichever side moved further (relative to the ratio), then fit.
    if (Math.abs(h * ratio - r.w) > Math.abs(w - r.w)) w = h * ratio;
    const lo = Math.max(minSide(iw), minSide(ih) * ratio);
    w = clamp(w, Math.min(lo, maxW, maxH * ratio), Math.min(maxW, maxH * ratio));
    h = w / ratio;
  } else {
    w = clamp(w, Math.min(minSide(iw), maxW), maxW);
    h = clamp(h, Math.min(minSide(ih), maxH), maxH);
  }
  return { x: west ? ax - w : ax, y: north ? ay - h : ay, w, h };
}

/** The encoded size of a crop: scaled down (never up) so the long side is at most `maxSide`. */
export function cropOutputSize(r: { w: number; h: number }, maxSide: number): { w: number; h: number } {
  const scale = Math.min(1, maxSide / Math.max(r.w, r.h));
  return { w: Math.max(1, Math.round(r.w * scale)), h: Math.max(1, Math.round(r.h * scale)) };
}
