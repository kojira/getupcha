import { describe, expect, it } from 'vitest';
import {
  MIN_CROP_SIDE,
  aspectCrop,
  clampCrop,
  cropAspectRatio,
  cropOutputSize,
  fullCrop,
  isFullCrop,
  moveCrop,
  resizeCrop,
  roundCrop,
  sameCrop,
} from '../../src/crop';
import { BG_MAX_SIDE } from '../../src/background';

const IW = 1000;
const IH = 600;

describe('crop rectangle', () => {
  it('reset is the whole image', () => {
    expect(fullCrop(IW, IH)).toEqual({ x: 0, y: 0, w: IW, h: IH });
    expect(isFullCrop(fullCrop(IW, IH), IW, IH)).toBe(true);
    expect(isFullCrop({ x: 0, y: 0, w: 500, h: 600 }, IW, IH)).toBe(false);
    expect(sameCrop({ x: 1, y: 2, w: 3, h: 4 }, { x: 1, y: 2, w: 3, h: 4 })).toBe(true);
  });

  it('clamps inside the image, keeps a minimum size, and never grows past the image', () => {
    expect(clampCrop({ x: -50, y: -10, w: 200, h: 100 }, IW, IH)).toEqual({ x: 0, y: 0, w: 200, h: 100 });
    expect(clampCrop({ x: 950, y: 580, w: 200, h: 100 }, IW, IH)).toEqual({ x: 800, y: 500, w: 200, h: 100 });
    expect(clampCrop({ x: 10, y: 10, w: 2, h: 0 }, IW, IH)).toEqual({ x: 10, y: 10, w: MIN_CROP_SIDE, h: MIN_CROP_SIDE });
    expect(clampCrop({ x: 10, y: 10, w: 5000, h: 5000 }, IW, IH)).toEqual(fullCrop(IW, IH));
    // A tiny image: the minimum is the image itself.
    expect(clampCrop({ x: 0, y: 0, w: 1, h: 1 }, 8, 8)).toEqual({ x: 0, y: 0, w: 8, h: 8 });
  });

  it('moving stops at the edges without changing the size', () => {
    const r = { x: 100, y: 100, w: 200, h: 200 };
    expect(moveCrop(r, 50, -20, IW, IH)).toEqual({ x: 150, y: 80, w: 200, h: 200 });
    expect(moveCrop(r, -500, 900, IW, IH)).toEqual({ x: 0, y: 400, w: 200, h: 200 });
  });

  it('resizing a corner keeps the opposite corner and stays inside the image', () => {
    const r = { x: 100, y: 100, w: 200, h: 200 };
    expect(resizeCrop(r, 'se', 50, 30, IW, IH, null)).toEqual({ x: 100, y: 100, w: 250, h: 230 });
    expect(resizeCrop(r, 'nw', 50, 30, IW, IH, null)).toEqual({ x: 150, y: 130, w: 150, h: 170 });
    // Dragged past the image edge: stops there.
    expect(resizeCrop(r, 'nw', -500, -500, IW, IH, null)).toEqual({ x: 0, y: 0, w: 300, h: 300 });
    expect(resizeCrop(r, 'se', 5000, 5000, IW, IH, null)).toEqual({ x: 100, y: 100, w: 900, h: 500 });
    // Dragged past the opposite corner: the minimum size, anchored.
    expect(resizeCrop(r, 'ne', -1000, 1000, IW, IH, null)).toEqual({ x: 100, y: 300 - MIN_CROP_SIDE, w: MIN_CROP_SIDE, h: MIN_CROP_SIDE });
  });

  it('resizing with a ratio keeps the ratio, even at the edges', () => {
    const r = { x: 100, y: 100, w: 160, h: 90 };
    const a = resizeCrop(r, 'se', 160, 0, IW, IH, 16 / 9);
    expect(a).toEqual({ x: 100, y: 100, w: 320, h: 180 });
    const b = resizeCrop(r, 'se', 5000, 5000, IW, IH, 16 / 9);
    expect(b.w / b.h).toBeCloseTo(16 / 9, 6);
    expect(b.x + b.w).toBeLessThanOrEqual(IW + 1e-9);
    expect(b.y + b.h).toBeLessThanOrEqual(IH + 1e-9);
    const c = resizeCrop({ x: 400, y: 200, w: 100, h: 100 }, 'nw', -1000, -50, IW, IH, 1);
    expect(c.w).toBeCloseTo(c.h, 9);
    expect(c.x).toBeGreaterThanOrEqual(0);
    expect(c.y).toBeGreaterThanOrEqual(0);
    expect(c.x + c.w).toBe(500);
    expect(c.y + c.h).toBe(300);
  });

  it('aspect presets: the largest rectangle with that ratio, centred on the current crop, inside the image', () => {
    const screen = { w: 390, h: 844 };
    expect(cropAspectRatio('free', screen)).toBeNull();
    expect(cropAspectRatio('screen', screen)).toBeCloseTo(390 / 844);
    expect(cropAspectRatio('1:1', screen)).toBe(1);
    expect(cropAspectRatio('16:9', screen)).toBeCloseTo(16 / 9);
    expect(cropAspectRatio('9:16', screen)).toBeCloseTo(9 / 16);
    const whole = fullCrop(IW, IH);
    expect(aspectCrop(whole, 1, IW, IH)).toEqual({ x: 200, y: 0, w: 600, h: 600 });
    expect(aspectCrop(whole, 16 / 9, IW, IH)).toEqual({ x: 0, y: (600 - 562.5) / 2, w: 1000, h: 562.5 });
    // Centred on a crop near the left edge, pushed back inside.
    expect(aspectCrop({ x: 0, y: 0, w: 100, h: 100 }, 1, IW, IH)).toEqual({ x: 0, y: 0, w: 600, h: 600 });
    const tall = aspectCrop(whole, 9 / 16, IW, IH);
    expect(tall.h).toBe(600);
    expect(tall.w / tall.h).toBeCloseTo(9 / 16);
  });

  it('rounds to whole pixels inside the image', () => {
    expect(roundCrop({ x: 0.4, y: 18.75, w: 999.9, h: 562.5 }, IW, IH)).toEqual({ x: 0, y: 19, w: 1000, h: 563 });
    expect(roundCrop({ x: 999.6, y: 0, w: 10, h: 10 }, IW, IH)).toEqual({ x: 999, y: 0, w: 1, h: 10 });
  });
});

describe('encoded size of a crop', () => {
  it('the top-left quadrant of a square stays square; a large crop is capped at 1280 on the long side, never upscaled', () => {
    expect(cropOutputSize({ w: 450, h: 450 }, BG_MAX_SIDE)).toEqual({ w: 450, h: 450 });
    expect(cropOutputSize({ w: 3000, h: 1500 }, BG_MAX_SIDE)).toEqual({ w: 1280, h: 640 });
    expect(cropOutputSize({ w: 900, h: 1600 }, BG_MAX_SIDE)).toEqual({ w: 720, h: 1280 });
    expect(cropOutputSize({ w: 3000, h: 1 }, BG_MAX_SIDE)).toEqual({ w: 1280, h: 1 });
  });
});
