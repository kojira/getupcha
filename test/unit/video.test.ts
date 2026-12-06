import { describe, expect, it } from 'vitest';
import { parseSignal } from '../../src/signal';
import {
  FEED_VIDEO_MAX_BITRATE,
  FEED_VIDEO_MIN_BITRATE,
  cameraConstraints,
  feedVideoBitrate,
  feedVideoScale,
  isHostVideo,
  mirrorSelfView,
  parseCameraChoice,
} from '../../src/video';

const HOST = 'a'.repeat(64);

describe('feedVideoBitrate', () => {
  it('splits 4 Mbps between the listeners, clamped to 120–400 kbps', () => {
    expect(feedVideoBitrate(0)).toBe(FEED_VIDEO_MAX_BITRATE);
    expect(feedVideoBitrate(1)).toBe(FEED_VIDEO_MAX_BITRATE);
    expect(feedVideoBitrate(10)).toBe(400_000);
    expect(feedVideoBitrate(20)).toBe(200_000);
    expect(feedVideoBitrate(30)).toBe(133_333);
    expect(feedVideoBitrate(100)).toBe(FEED_VIDEO_MIN_BITRATE);
  });
});

describe('feedVideoScale', () => {
  it('scales down to at most 540×960, never up', () => {
    expect(feedVideoScale(720, 1280)).toBeCloseTo(1280 / 960);
    expect(feedVideoScale(1280, 720)).toBeCloseTo(1280 / 960);
    expect(feedVideoScale(1080, 1920)).toBe(2);
    expect(feedVideoScale(480, 640)).toBe(1);
    expect(feedVideoScale(undefined, undefined)).toBe(1);
  });
});

describe('cameraConstraints', () => {
  it('asks for portrait on a portrait screen, landscape otherwise, front camera by default', () => {
    const p = cameraConstraints({}, true);
    expect(p.width).toEqual({ ideal: 720 });
    expect(p.height).toEqual({ ideal: 1280 });
    expect(p.facingMode).toEqual({ ideal: 'user' });
    expect(p.deviceId).toBeUndefined();
    const l = cameraConstraints({ facing: 'environment' }, false);
    expect(l.width).toEqual({ ideal: 1280 });
    expect(l.facingMode).toEqual({ ideal: 'environment' });
  });
  it('a picked device wins over the facing', () => {
    const c = cameraConstraints({ deviceId: 'cam-2', facing: 'user' }, true);
    expect(c.deviceId).toEqual({ exact: 'cam-2' });
    expect(c.facingMode).toBeUndefined();
  });
});

describe('parseCameraChoice', () => {
  it('reads a saved choice and ignores junk', () => {
    expect(parseCameraChoice(JSON.stringify({ deviceId: 'x', facing: 'environment' }))).toEqual({ deviceId: 'x', facing: 'environment' });
    expect(parseCameraChoice(JSON.stringify({ facing: 'sideways', deviceId: 3 }))).toEqual({});
    expect(parseCameraChoice('not json')).toEqual({});
    expect(parseCameraChoice(null)).toEqual({});
  });
});

describe('mirrorSelfView', () => {
  it('mirrors the front or an unknown camera, not the back one', () => {
    expect(mirrorSelfView('user')).toBe(true);
    expect(mirrorSelfView(undefined)).toBe(true);
    expect(mirrorSelfView('environment')).toBe(false);
  });
});

describe('host hello video', () => {
  const hello = (video: unknown, type = 'hello') => parseSignal(JSON.stringify({ v: 1, type, from: HOST, role: 'host', ts: 1, video }), HOST);
  it('keeps a known layout and drops an unknown one without dropping the hello', () => {
    expect(isHostVideo('full')).toBe(true);
    expect(hello('full')?.video).toBe('full');
    expect(hello('tiles')?.video).toBe('tiles');
    expect(hello('off')?.video).toBe('off');
    const odd = hello('cinema');
    expect(odd).not.toBeNull();
    expect(odd?.video).toBeUndefined();
    expect(hello('full', 'bye')?.video).toBeUndefined();
  });
});
