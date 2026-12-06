// Camera capture and the host's video on the listener feeds: pure helpers (constraints, the saved camera choice, bitrate and scale).

/** What the host's hello says about its video: no camera, a normal stage tile, or the full-screen live-stream layout. */
export type HostVideo = 'off' | 'tiles' | 'full';

export function isHostVideo(x: unknown): x is HostVideo {
  return x === 'off' || x === 'tiles' || x === 'full';
}

/** Total video upload the host spends on listener feeds, split between them (bps). */
export const FEED_VIDEO_BUDGET = 4_000_000;
export const FEED_VIDEO_MIN_BITRATE = 120_000;
export const FEED_VIDEO_MAX_BITRATE = 400_000;
/** The feed video is encoded at most this size (portrait 540×960 or landscape 960×540). */
export const FEED_VIDEO_LONG = 960;
export const FEED_VIDEO_SHORT = 540;

/** maxBitrate for each listener's video: the budget split between `listeners`, clamped to 120–400 kbps. */
export function feedVideoBitrate(listeners: number): number {
  const share = FEED_VIDEO_BUDGET / Math.max(1, listeners);
  return Math.round(Math.min(FEED_VIDEO_MAX_BITRATE, Math.max(FEED_VIDEO_MIN_BITRATE, share)));
}

/** scaleResolutionDownBy so a `width`×`height` camera is sent at most 540×960 (1 = as is, or size unknown). */
export function feedVideoScale(width: number | undefined, height: number | undefined): number {
  if (!width || !height) return 1;
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  return Math.max(1, long / FEED_VIDEO_LONG, short / FEED_VIDEO_SHORT);
}

export type CameraFacing = 'user' | 'environment';

/** The camera the broadcaster picked last (saved on this device): a device, or front/back. Empty = the default (front). */
export interface CameraChoice {
  deviceId?: string;
  facing?: CameraFacing;
}

export const CAMERA_KEY = 'nostr-call:camera';

export function parseCameraChoice(raw: string | null): CameraChoice {
  try {
    const x = JSON.parse(raw ?? '');
    if (!x || typeof x !== 'object') return {};
    const out: CameraChoice = {};
    if (typeof x.deviceId === 'string' && x.deviceId && x.deviceId.length <= 256) out.deviceId = x.deviceId;
    if (x.facing === 'user' || x.facing === 'environment') out.facing = x.facing;
    return out;
  } catch {
    return {};
  }
}

/**
 * getUserMedia video constraints: portrait 720×1280 when the screen is
 * portrait (phones), else 1280×720; the picked device, or the picked
 * facing (front by default).
 */
export function cameraConstraints(choice: CameraChoice, portrait: boolean): MediaTrackConstraints {
  const [width, height] = portrait ? [720, 1280] : [1280, 720];
  const c: MediaTrackConstraints = { width: { ideal: width }, height: { ideal: height }, aspectRatio: { ideal: width / height } };
  if (choice.deviceId) c.deviceId = { exact: choice.deviceId };
  else c.facingMode = { ideal: choice.facing ?? 'user' };
  return c;
}

/** The self view is mirrored for a front (or unknown, e.g. a desktop webcam) camera, not for a back one. */
export function mirrorSelfView(facing: string | undefined): boolean {
  return facing !== 'environment';
}
