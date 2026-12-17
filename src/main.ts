import '@fontsource-variable/noto-sans-jp/wght.css';
import './style.css';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { Call, type ChatMessage, type Hand, type PeerView, type SelfView, type TipLine } from './call';
import { parseConnectTimeouts } from './connect';
import { t } from './i18n';
import { DEFAULT_RELAYS, parseRelayList, type RelayStatus } from './relays';
import {
  MAX_ROOM_NAME_LENGTH,
  cleanRoomName,
  deriveRoomKeys,
  formatRoomFragment,
  hostFingerprint,
  isRoomMode,
  linkNamesHost,
  newRoomSecret,
  parseRoomFragment,
  roomFragmentFromText,
  type RoomKeys,
  type RoomLink,
  type RoomLinkV2,
  type RoomMode,
} from './room';
import { RoomPeek, type RoomPreview } from './peek';
import { LiveAnnouncer, LiveList, listingMatchesRoom, liveFilter, parseListing, type LiveRoom } from './live';
import { RelayPool } from './relays';
import type { Event } from 'nostr-tools/core';
import {
  MATCH_KIND,
  MatchCore,
  RANDOM_ROOM_KIND,
  RANDOM_TYPES,
  RandomRoomAnnouncer,
  WAITER_KIND,
  ROOM_CAP,
  bucketOf,
  hasVoice,
  isListedType,
  isNewer,
  isRandomType,
  matchEvent,
  matchFilters,
  openMatchEvent,
  openRoomsFor,
  parseRandomRoom,
  parseWaiter,
  peerCoordinator,
  planFor,
  sameKindWaiters,
  waiterFilter,
  waitingCounts,
  WaiterPresence,
  type MatchMessage,
  type RandomRoom,
  type RandomType,
  type Waiter,
} from './random';
import { MAX_CHAT_LENGTH, type Profile, type Role } from './signal';
import { BLUESKY_BINDING_COLLECTION, roomTagHash, type IdentityProof } from './identity';
import {
  blueskyAccount,
  cleanupExpiredBindings,
  finishBlueskyLogin,
  isOAuthCallback,
  joinAsAccount,
  loadLogin,
  loginBunker,
  loginLabel,
  loginNip07,
  logout,
  makeBlueskyProof,
  makeNostrProof,
  nip07,
  signWithNostrAccount,
  setJoinAsAccount,
  startBlueskyLogin,
  startNostrConnect,
  type StoredLogin,
} from './login';
import { SpeakingMeter } from './speaking';
import { icon, iconButton, setIcon, setLabel, type IconName } from './icons';
import { initTheme, nextThemePref, type ThemePref } from './theme';
import {
  BG_FITS,
  BG_POSITIONS,
  BG_SCRIMS,
  BG_TILES,
  DEFAULT_BG_VIEW,
  bgStyle,
  encodeBackground,
  loadBgSource,
  withBgView,
  type BgFit,
  type BgImage,
  type BgPos,
  type BgScrim,
  type BgSource,
  type BgTile,
  type BgView,
} from './background';
import {
  CROP_ASPECTS,
  CROP_CORNERS,
  aspectCrop,
  clampCrop,
  cropAspectRatio,
  fullCrop,
  moveCrop,
  resizeCrop,
  roundCrop,
  sameCrop,
  type CropAspect,
  type CropCorner,
  type CropRect,
} from './crop';
import { logoButton } from './logo';
import {
  TIP_PRESETS,
  MAX_TIP_COMMENT,
  MAX_TIP_SATS,
  TipError,
  cleanLightningAddress,
  fetchPayParams,
  prepareTip,
  profileLightning,
  validTipSats,
  type PreparedTip,
  type TipTarget,
} from './tips';
import { CAMERA_KEY, cameraConstraints, mirrorSelfView, parseCameraChoice, type CameraChoice } from './video';
import {
  ScreenWakeLock,
  applyUpdate,
  canInstall,
  dismissIosHint,
  iosHintDismissed,
  isIosSafari,
  isStandalone,
  onInstallAvailability,
  onLaunchUrl,
  promptInstall,
  registerServiceWorker,
  setInRoom,
} from './pwa';

// localStorage keys keep the first project name so saved names/settings survive the rename.
const NAME_KEY = 'nostr-call:name';
const RELAYS_KEY = 'nostr-call:relays';
const ICE_KEY = 'nostr-call:ice';
/** test/debug override of the connect timeouts (JSON, see `ConnectTimeouts`) */
const TIMEOUTS_KEY = 'nostr-call:timeouts';
/**
 * sessionStorage, so a reload of the host tab stays host: v1 links store the
 * host's per-call secret key (hex) under the host pubkey; v2 links store
 * `{ sk, mode, name }` (JSON) under the host-key fingerprint, since the link
 * no longer carries the mode or name.
 */
const HOST_KEY_PREFIX = 'nostr-call:host:';
/** localStorage: the Lightning address the host last typed for tips (tips themselves are off until turned on in each room) */
const TIP_ADDRESS_KEY = 'getupcha:tip-address';
const MAX_COMFORTABLE = 5;

const app = document.getElementById('app')!;
document.documentElement.lang = navigator.language.toLowerCase().startsWith('ja') ? 'ja' : 'en';

const THEME_ICONS: Record<ThemePref, IconName> = { system: 'brightness_auto', light: 'light_mode', dark: 'dark_mode' };
const themeLabel = (p: ThemePref) => (p === 'system' ? t.themeSystem : p === 'light' ? t.themeLight : t.themeDark);
const theme = initTheme((pref) => {
  for (const b of document.querySelectorAll<HTMLButtonElement>('.theme-toggle')) syncThemeButton(b, pref);
});
function syncThemeButton(b: HTMLButtonElement, pref: ThemePref) {
  setIcon(b, THEME_ICONS[pref]);
  setLabel(b, themeLabel(pref));
  b.dataset.pref = pref;
}
/** Top-bar icon button: system → light → dark (remembered on this device). */
function themeButton(): HTMLButtonElement {
  const b = iconButton(THEME_ICONS[theme.pref()], themeLabel(theme.pref()), { id: 'theme-button', className: 'theme-toggle' });
  syncThemeButton(b, theme.pref());
  b.onclick = () => theme.set(nextThemePref(theme.pref()));
  return b;
}

/** The top screen, and no room in the address bar. */
function goTop() {
  history.replaceState(null, '', location.pathname + location.search);
  showTop();
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  Object.assign(e, props);
  for (const c of children) e.append(c);
  return e;
}

/** Optional ICE server override (JSON array) for tests/debugging; default is public STUN. */
function loadIceServers(): RTCIceServer[] | undefined {
  try {
    const v = JSON.parse(localStorage.getItem(ICE_KEY) ?? 'null');
    return Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

function loadRelays(): string[] {
  const saved = parseRelayList(localStorage.getItem(RELAYS_KEY) ?? '');
  return saved.length ? saved : DEFAULT_RELAYS;
}

function toHex(b: Uint8Array) {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
function fromHex(s: string): Uint8Array | null {
  if (!/^[0-9a-f]{64}$/.test(s)) return null;
  return new Uint8Array(s.match(/../g)!.map((h) => parseInt(h, 16)));
}

function settingsBody(): HTMLElement {
  const area = el('textarea', { id: 'relay-list', value: loadRelays().join('\n') });
  const save = el('button', { className: 'btn tonal', type: 'button', textContent: t.save });
  const reset = el('button', { className: 'btn text', type: 'button', textContent: t.reset });
  save.onclick = () => {
    const list = parseRelayList(area.value);
    if (list.length) localStorage.setItem(RELAYS_KEY, list.join('\n'));
    area.value = loadRelays().join('\n');
  };
  reset.onclick = () => {
    localStorage.removeItem(RELAYS_KEY);
    area.value = DEFAULT_RELAYS.join('\n');
  };
  return el('div', {}, el('label', { htmlFor: 'relay-list', textContent: t.relays }), area, el('div', { className: 'row' }, save, reset));
}

/** Object URL for an image's verified bytes. */
function bgUrl(img: BgImage): string {
  return URL.createObjectURL(new Blob([img.bytes as Uint8Array<ArrayBuffer>], { type: img.announce.mime }));
}

const FIT_LABELS: Record<BgFit, [IconName, string]> = {
  contain: ['fit_screen', t.fitContain],
  cover: ['fullscreen', t.fitCover],
  stretch: ['open_in_full', t.fitStretch],
  tile: ['grid_view', t.fitTile],
};
/** Fit choices in the sheet: the two that keep the ratio first. */
const FIT_ORDER: readonly BgFit[] = ['contain', 'cover', 'stretch', 'tile'];
const POS_LABELS: Record<BgPos, string> = { top: t.posTop, center: t.posCenter, bottom: t.posBottom };
const SCRIM_LABELS: Record<BgScrim, string> = { light: t.scrimLight, medium: t.scrimMedium, strong: t.scrimStrong };
const TILE_LABELS: Record<BgTile, string> = { small: t.tileSmall, medium: t.tileMedium, large: t.tileLarge };
const ASPECT_LABELS: Record<CropAspect, string> = { free: t.aspectFree, screen: t.aspectScreen, '1:1': '1:1', '16:9': '16:9', '9:16': '9:16' };

/** An M3 segmented button (single select) built from radio inputs: `name` is the group, ids are `${name}-${value}`. */
function segmented<T extends string>(name: string, legend: string, values: readonly T[], label: (v: T) => [IconName | null, string], onChange: (v: T) => void) {
  const root = el('fieldset', { className: 'segmented', id: name }, el('legend', { textContent: legend }));
  const inner = el('div', { className: 'segments' });
  for (const v of values) {
    const [ic, text] = label(v);
    const input = el('input', { type: 'radio', name, value: v, id: `${name}-${v}` });
    input.onchange = () => input.checked && onChange(v);
    inner.append(el('label', { className: 'segment', htmlFor: input.id }, input, ...(ic ? [icon(ic)] : []), el('span', { textContent: text })));
  }
  root.append(inner);
  return {
    root,
    set(v: T) {
      for (const i of root.querySelectorAll<HTMLInputElement>('input')) i.checked = i.value === v;
    },
  };
}

/**
 * Host only, in memory: the picked original (never sent; kept so the host can
 * crop again without picking again), the last crop and aspect preset, and the
 * encoded (cropped) image that everyone gets.
 */
interface HostBackground {
  image: BgImage | null;
  source: BgSource | null;
  crop: CropRect | null;
  aspect: CropAspect;
}
const noHostBackground = (): HostBackground => ({ image: null, source: null, crop: null, aspect: 'free' });

/**
 * The crop editor (full-screen dialog): the original image with a crop frame
 * the host moves and resizes (mouse, touch, or arrow keys; Shift+arrows
 * resize), aspect presets and Reset. Resolves with the crop in original
 * pixels, or null if cancelled.
 */
function cropEditor(source: BgSource, initial: CropRect | null, initialAspect: CropAspect): Promise<{ crop: CropRect; aspect: CropAspect } | null> {
  return new Promise((resolve) => {
    const { w: iw, h: ih } = source;
    const opener = document.activeElement as HTMLElement | null;
    const url = URL.createObjectURL(source.blob);
    const image = el('img', { className: 'crop-image', id: 'crop-image', src: url, alt: '', draggable: false });
    const hole = el('div', { className: 'crop-hole' });
    const box = el('div', { className: 'crop-box', id: 'crop-box', tabIndex: 0 });
    box.setAttribute('role', 'slider');
    box.setAttribute('aria-label', t.cropTitle);
    for (const c of CROP_CORNERS) box.append(el('span', { className: `crop-handle ${c}`, id: `crop-handle-${c}` }));
    for (const h of box.querySelectorAll<HTMLElement>('.crop-handle')) h.dataset.corner = h.id.slice('crop-handle-'.length);
    const frame = el('div', { className: 'crop-frame', id: 'crop-frame' }, image, el('div', { className: 'crop-shade' }, hole), box);
    let crop = initial ? clampCrop(initial, iw, ih) : fullCrop(iw, ih);
    let aspect = initialAspect;
    const ratio = () => cropAspectRatio(aspect, { w: innerWidth, h: innerHeight });
    const render = () => {
      const s = image.clientWidth / iw;
      for (const e of [hole, box]) Object.assign(e.style, { left: `${crop.x * s}px`, top: `${crop.y * s}px`, width: `${crop.w * s}px`, height: `${crop.h * s}px` });
      const r = roundCrop(crop, iw, ih);
      box.dataset.crop = `${r.x},${r.y},${r.w},${r.h}`;
      box.setAttribute('aria-valuetext', `${r.w}×${r.h}`);
    };
    const setAspect = (a: CropAspect) => {
      aspect = a;
      const q = ratio();
      if (q) crop = aspectCrop(crop, q, iw, ih);
      render();
    };
    const aspects = segmented('crop-aspect', t.cropAspect, CROP_ASPECTS, (a) => [null, ASPECT_LABELS[a]], setAspect);
    aspects.set(aspect);
    const reset = el('button', { className: 'btn text', id: 'crop-reset', type: 'button' }, icon('fit_screen'), t.cropReset);
    reset.onclick = () => {
      crop = fullCrop(iw, ih);
      aspect = 'free';
      aspects.set(aspect);
      render();
    };

    // Drag the frame to move it, a corner to resize it (in original pixels, whatever the display scale).
    let drag: { id: number; mode: CropCorner | 'move'; x: number; y: number; from: CropRect } | null = null;
    box.onpointerdown = (e) => {
      if (drag) return;
      e.preventDefault();
      const corner = (e.target as HTMLElement).dataset.corner as CropCorner | undefined;
      drag = { id: e.pointerId, mode: corner ?? 'move', x: e.clientX, y: e.clientY, from: crop };
      box.setPointerCapture(e.pointerId);
      box.focus({ preventScroll: true });
    };
    box.onpointermove = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const s = image.clientWidth / iw || 1;
      const dx = (e.clientX - drag.x) / s;
      const dy = (e.clientY - drag.y) / s;
      crop = drag.mode === 'move' ? moveCrop(drag.from, dx, dy, iw, ih) : resizeCrop(drag.from, drag.mode, dx, dy, iw, ih, ratio());
      render();
    };
    box.onpointerup = box.onpointercancel = (e) => {
      if (drag?.id === e.pointerId) drag = null;
    };
    box.onkeydown = (e) => {
      const step = Math.max(1, Math.round(Math.max(iw, ih) / 50));
      const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (!d) return;
      e.preventDefault();
      crop = e.shiftKey ? resizeCrop(crop, 'se', d[0], d[1], iw, ih, ratio()) : moveCrop(crop, d[0], d[1], iw, ih);
      render();
    };

    const cancel = iconButton('close', t.cancel, { id: 'crop-cancel' });
    const apply = el('button', { className: 'btn filled', id: 'crop-apply', type: 'button', textContent: t.cropApply });
    const heading = el('h2', { className: 'crop-title', id: 'crop-title', textContent: t.cropTitle });
    const panel = el(
      'div',
      { className: 'crop-dialog', id: 'crop-dialog', tabIndex: -1 },
      el('header', { className: 'crop-header' }, cancel, heading, apply),
      el('p', { className: 'body-small muted crop-hint', textContent: t.cropHint }),
      el('div', { className: 'crop-area' }, frame),
      el('div', { className: 'crop-tools' }, aspects.root, reset),
    );
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', heading.id);
    const observer = new ResizeObserver(render);
    observer.observe(image);
    image.onload = render;
    const done = (result: { crop: CropRect; aspect: CropAspect } | null) => {
      observer.disconnect();
      panel.remove();
      URL.revokeObjectURL(url);
      opener?.focus?.({ preventScroll: true });
      resolve(result);
    };
    cancel.onclick = () => done(null);
    apply.onclick = () => done({ crop: roundCrop(crop, iw, ih), aspect });
    panel.onkeydown = (e) => {
      if (e.key === 'Escape') done(null);
    };
    document.body.append(panel);
    panel.focus({ preventScroll: true });
    render();
  });
}

/**
 * Paints a background layer (the room's, or the small preview frame's) from
 * verified bytes only, as a blob URL, the way the announce says (fit, focal
 * point, tile size, letterbox fill, scrim strength). `unit` sizes the tiles.
 */
function paintBackground(layer: HTMLElement, img: BgImage | null, unit: 'vw' | '%') {
  const a = img?.announce;
  if (layer.dataset.hash !== a?.hash) {
    const old = layer.dataset.url;
    if (old) URL.revokeObjectURL(old);
    if (img) {
      const url = bgUrl(img);
      layer.dataset.url = url;
      layer.dataset.hash = img.announce.hash;
      layer.style.backgroundImage = `url("${url}")`;
    } else {
      delete layer.dataset.url;
      delete layer.dataset.hash;
      layer.style.backgroundImage = '';
    }
  }
  Object.assign(layer.style, a ? bgStyle(a, unit) : { backgroundSize: '', backgroundPosition: '', backgroundRepeat: '', backgroundColor: '' });
  if (a) {
    layer.dataset.fit = a.fit;
    layer.dataset.scrim = a.scrim;
  } else {
    delete layer.dataset.fit;
    delete layer.dataset.scrim;
  }
  layer.hidden = !img;
}

/** Shows (or clears) the room background behind the room view. */
function setRoomBackground(layer: HTMLElement, img: BgImage | null) {
  paintBackground(layer, img, 'vw');
  app.classList.toggle('has-bg', !!img);
}

/** A small phone-shaped preview of the room look before the broadcast: the background with its scrim, a fake stage and chat. */
function roomLook(): { root: HTMLElement; show(img: BgImage | null): void } {
  const layer = el('div', { className: 'room-bg bg-look-layer', hidden: true });
  const stage = el('div', { className: 'bg-look-stage' }, el('span', { className: 'bg-look-avatar host' }), el('span', { className: 'bg-look-avatar' }), el('span', { className: 'bg-look-avatar' }));
  const chat = el('div', { className: 'bg-look-chat' }, el('span', { className: 'bg-look-line' }), el('span', { className: 'bg-look-line short' }), el('span', { className: 'bg-look-line' }));
  const root = el('div', { className: 'bg-look', id: 'bg-look' }, layer, stage, chat);
  root.setAttribute('role', 'img');
  root.setAttribute('aria-label', t.bgLook);
  return {
    root,
    show(img) {
      paintBackground(layer, img, '%');
      root.classList.toggle('has-bg', !!img);
    },
  };
}

/**
 * Host: the background sheet, one implementation for the create screen and
 * the room: thumbnail, Choose, Crop, Remove, fit, focal point, tile size and
 * scrim. A picked file opens the crop editor; the crop is applied here when
 * encoding (scaled, metadata dropped), so only the cropped image is ever
 * sent. Changing the crop re-encodes (a new hash, a new transfer); changing
 * the view keeps the bytes. `onChange` gets the image to announce (null =
 * removed). `withLook` adds the small room preview (the create screen; in the
 * room the real room behind the sheet is the preview).
 */
function backgroundSheet(bg: HostBackground, onChange: (img: BgImage | null) => void, onError: (msg: string) => void, withLook: boolean): Sheet & { sync(): void } {
  const input = el('input', { type: 'file', accept: 'image/*', id: 'bg-file', hidden: true });
  const preview = el('div', { className: 'bg-preview', id: 'bg-preview' });
  preview.setAttribute('role', 'img');
  const choose = el('button', { className: 'btn tonal', id: 'bg-choose', type: 'button' }, icon('image'), t.chooseBackground);
  const cropButton = el('button', { className: 'btn tonal', id: 'bg-crop', type: 'button' }, icon('crop'), t.cropBackground);
  const remove = el('button', { className: 'btn text', id: 'bg-remove', type: 'button' }, icon('hide_image'), t.removeBackground);
  /** what the next encoded image starts with: the current one's view, else the defaults */
  let view: BgView = { ...DEFAULT_BG_VIEW };
  const setImage = (img: BgImage | null) => {
    bg.image = img;
    onChange(img);
    sync();
  };
  const setView = (v: Partial<BgView>) => {
    view = { ...view, ...v };
    if (bg.image) setImage(withBgView(bg.image, view));
    else sync();
  };
  const fit = segmented('bg-fit', t.bgFit, FIT_ORDER, (v) => FIT_LABELS[v], (v) => setView({ fit: v }));
  fit.root.classList.add('grid');
  const pos = segmented('bg-pos', t.bgPos, BG_POSITIONS, (v) => [null, POS_LABELS[v]], (v) => setView({ pos: v }));
  const tile = segmented('bg-tile', t.bgTile, BG_TILES, (v) => [null, TILE_LABELS[v]], (v) => setView({ tile: v }));
  const scrim = segmented('bg-scrim', t.bgScrim, BG_SCRIMS, (v) => [null, SCRIM_LABELS[v]], (v) => setView({ scrim: v }));
  const look = withLook ? roomLook() : null;
  let url: string | null = null;
  let busy = false;
  const sync = () => {
    const img = bg.image;
    if (img) view = { fit: img.announce.fit, pos: img.announce.pos, scrim: img.announce.scrim, tile: img.announce.tile };
    if (url) URL.revokeObjectURL(url);
    url = img ? bgUrl(img) : null;
    preview.style.backgroundImage = url ? `url("${url}")` : '';
    preview.classList.toggle('empty', !img);
    preview.setAttribute('aria-label', img ? t.roomBackground : t.bgNone);
    preview.dataset.hash = img?.announce.hash ?? '';
    remove.hidden = !img;
    cropButton.hidden = !bg.source || !img;
    choose.disabled = cropButton.disabled = remove.disabled = busy;
    fit.set(view.fit);
    pos.set(view.pos);
    tile.set(view.tile);
    scrim.set(view.scrim);
    pos.root.hidden = view.fit !== 'cover';
    tile.root.hidden = view.fit !== 'tile';
    for (const f of [fit, pos, tile, scrim]) f.root.toggleAttribute('disabled', !img);
    look?.show(img);
  };
  /** Encodes the crop of `source` (only that region is drawn and sent) and announces it. */
  const encode = async (source: BgSource, crop: CropRect) => {
    busy = true;
    sync();
    try {
      const img = await encodeBackground(source.blob, view, crop);
      bg.source = source;
      bg.crop = crop;
      busy = false;
      setImage(img);
    } catch (e) {
      onError((e as Error).message === 'too-big' ? t.backgroundTooBig : t.backgroundError);
    } finally {
      busy = false;
      sync();
    }
  };
  /** Opens the crop editor; a new picture starts from the whole image, and Cancel then keeps it whole. */
  const editCrop = async (source: BgSource, fresh: boolean) => {
    const result = await cropEditor(source, fresh ? null : bg.crop, fresh ? 'free' : bg.aspect);
    if (result) bg.aspect = result.aspect;
    else if (!fresh) return;
    const crop = result?.crop ?? fullCrop(source.w, source.h);
    // The same crop of the same picture: same bytes, nothing to send.
    if (!fresh && bg.crop && sameCrop(crop, bg.crop)) return;
    await encode(source, crop);
  };
  choose.onclick = () => input.click();
  cropButton.onclick = () => bg.source && void editCrop(bg.source, false);
  remove.onclick = () => {
    bg.source = bg.crop = null;
    bg.aspect = 'free';
    setImage(null);
  };
  input.onchange = async () => {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    let source: BgSource;
    try {
      source = await loadBgSource(file);
    } catch {
      onError(t.backgroundError);
      return;
    }
    await editCrop(source, true);
  };
  const root = el(
    'div',
    { className: 'bg-picker', id: 'bg-picker' },
    el('div', { className: 'bg-row' }, ...(look ? [look.root] : []), el('div', { className: 'bg-actions' }, preview, choose, cropButton, remove)),
    fit.root,
    pos.root,
    tile.root,
    scrim.root,
    el('p', { className: 'body-small muted', id: 'bg-note', textContent: t.roomBackgroundNote }),
    input,
  );
  const sheet = makeSheet('bg-sheet', t.bgTitle, root);
  sheet.onToggle = (open) => open && sync();
  sync();
  return Object.assign(sheet, { sync });
}

function nameField(): HTMLInputElement {
  return el('input', {
    id: 'name',
    value: localStorage.getItem(NAME_KEY) ?? '',
    placeholder: t.defaultGuestName,
    maxLength: 40,
    autocomplete: 'nickname' as AutoFill,
  });
}

/** The typed name (remembered), or ななしさん when the field is left empty (not remembered, so it follows the language). */
function guestName(field: HTMLInputElement): string {
  const typed = field.value.trim();
  if (typed) localStorage.setItem(NAME_KEY, typed);
  else localStorage.removeItem(NAME_KEY);
  return typed || t.defaultGuestName;
}

/** The page heading (if any) and document.title: the room name if there is one, else the app title. Text only. */
function setRoomTitle(h1: HTMLElement | null, roomName: string | undefined) {
  const name = roomName ? cleanRoomName(roomName) : '';
  if (h1) {
    h1.textContent = name || t.title;
    h1.title = name || t.title;
    h1.dataset.roomName = name ?? '';
  }
  document.title = name ? `${name} · ${t.title}` : t.title;
}

function modeBadge(mode: RoomMode): string {
  return mode === 'anonymous' ? t.modeBadgeAnonymous : mode === 'named-everyone' ? t.modeBadgeNamedEveryone : t.modeBadgeNamedHost;
}

function modeNote(mode: RoomMode): string {
  return mode === 'anonymous' ? t.modeNoteAnonymous : mode === 'named-everyone' ? t.modeNoteNamedEveryone : t.modeNoteNamedHost;
}

function modeIcon(mode: RoomMode): IconName {
  return mode === 'anonymous' ? 'visibility_off' : mode === 'named-everyone' ? 'group' : 'person';
}

/** The room mode as a badge plus what it means for you. */
function modeInfo(mode: RoomMode): HTMLElement {
  const badge = el('span', { className: 'chip static', id: 'mode-badge' }, icon(modeIcon(mode)), modeBadge(mode));
  const box = el('div', { className: 'mode-info', id: 'mode-info' }, badge, el('span', { className: 'body-small', id: 'mode-note', textContent: modeNote(mode) }));
  box.dataset.mode = mode;
  return box;
}

/** Host create screen: the room mode, fixed once the room starts. */
function modePicker(): { root: HTMLElement; value(): RoomMode } {
  const options: [RoomMode, string][] = [
    ['named-host', t.modeNamedHost],
    ['named-everyone', t.modeNamedEveryone],
    ['anonymous', t.modeAnonymous],
  ];
  const root = el('fieldset', { className: 'mode-picker', id: 'mode-picker' }, el('legend', { textContent: t.modeTitle }));
  for (const [mode, label] of options) {
    const input = el('input', { type: 'radio', name: 'mode', value: mode, checked: mode === 'named-host', id: `mode-${mode}` });
    root.append(el('label', { className: 'radio' }, input, icon(modeIcon(mode)), label));
  }
  return {
    root,
    value: () => ((root.querySelector('input[name=mode]:checked') as HTMLInputElement | null)?.value as RoomMode) ?? 'named-host',
  };
}

interface Sheet {
  root: HTMLElement;
  body: HTMLElement;
  isOpen(): boolean;
  open(): void;
  close(): void;
  /** called after open/close */
  onToggle?: (open: boolean) => void;
}

/**
 * An M3 modal bottom sheet: scrim, drag handle (drag down to close), title,
 * close button. Hidden (not just off screen) while closed.
 */
/**
 * An M3 basic dialog asking to confirm a destructive action: title, body,
 * Cancel (text) and the action (filled, error colour). Esc and a tap on the
 * scrim cancel. Resolves true only for the action button.
 */
function confirmDialog(title: string, body: string, action: string): Promise<boolean> {
  return new Promise((resolve) => {
    const opener = document.activeElement as HTMLElement | null;
    const cancel = el('button', { className: 'btn text', id: 'confirm-cancel', type: 'button', textContent: t.cancel });
    const ok = el('button', { className: 'btn filled danger', id: 'confirm-ok', type: 'button', textContent: action });
    const heading = el('h2', { className: 'dialog-title', id: 'confirm-title', textContent: title });
    const panel = el(
      'div',
      { className: 'dialog', id: 'confirm-dialog', tabIndex: -1 },
      heading,
      el('p', { className: 'body-medium muted', textContent: body }),
      el('div', { className: 'dialog-actions' }, cancel, ok),
    );
    panel.setAttribute('role', 'alertdialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', heading.id);
    const scrim = el('div', { className: 'scrim dialog-scrim', id: 'confirm-scrim' });
    const root = el('div', { className: 'dialog-host' }, scrim, panel);
    const done = (yes: boolean) => {
      root.remove();
      opener?.focus?.({ preventScroll: true });
      resolve(yes);
    };
    cancel.onclick = () => done(false);
    scrim.onclick = () => done(false);
    ok.onclick = () => done(true);
    panel.onkeydown = (e) => {
      if (e.key === 'Escape') done(false);
    };
    document.body.append(root);
    cancel.focus({ preventScroll: true });
  });
}

/** A small link to the source code (the settings sheet; the room's info sheet). */
const SOURCE_URL = 'https://github.com/kojira/getupcha';
function sourceLink(): HTMLElement {
  const a = el('a', { href: SOURCE_URL, target: '_blank', rel: 'noopener noreferrer', className: 'source-link', id: 'source-link' }, icon('code'), t.sourceCode);
  return el('footer', { className: 'app-footer', id: 'app-footer' }, a);
}

function makeSheet(id: string, title: string, ...content: (Node | string)[]): Sheet {
  const body = el('div', { className: 'sheet-body' }, ...content);
  const closeBtn = iconButton('close', t.close, { id: `${id}-close` });
  const heading = el('h2', { className: 'sheet-title', id: `${id}-title`, textContent: title });
  const handle = el('div', { className: 'sheet-handle' });
  const panel = el('section', { className: 'sheet', id, hidden: true, tabIndex: -1 }, handle, el('header', { className: 'sheet-header' }, heading, closeBtn), body);
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-labelledby', heading.id);
  const scrim = el('div', { className: 'scrim', id: `${id}-scrim`, hidden: true });
  const root = el('div', { className: 'sheet-host' }, scrim, panel);
  let opener: HTMLElement | null = null;
  const sheet: Sheet = {
    root,
    body,
    isOpen: () => !panel.hidden,
    open() {
      for (const other of openSheets) if (other !== sheet) other.close();
      opener = document.activeElement as HTMLElement | null;
      panel.hidden = scrim.hidden = false;
      panel.style.transform = '';
      openSheets.add(sheet);
      panel.focus({ preventScroll: true });
      sheet.onToggle?.(true);
    },
    close() {
      if (panel.hidden) return;
      panel.hidden = scrim.hidden = true;
      openSheets.delete(sheet);
      opener?.focus?.({ preventScroll: true });
      sheet.onToggle?.(false);
    },
  };
  closeBtn.onclick = () => sheet.close();
  scrim.onclick = () => sheet.close();
  panel.onkeydown = (e) => {
    if (e.key === 'Escape') sheet.close();
  };
  // Drag the handle down to close.
  let startY: number | null = null;
  handle.onpointerdown = (e) => {
    startY = e.clientY;
    handle.setPointerCapture(e.pointerId);
  };
  handle.onpointermove = (e) => {
    if (startY !== null) panel.style.transform = `translateY(${Math.max(0, e.clientY - startY)}px)`;
  };
  handle.onpointerup = (e) => {
    if (startY === null) return;
    const dy = e.clientY - startY;
    startY = null;
    panel.style.transform = '';
    if (dy > 80) sheet.close();
  };
  return sheet;
}
const openSheets = new Set<Sheet>();

function identityPanel(onChange: () => void): { root: HTMLElement; useAccount(): StoredLogin | null } {
  const root = el('fieldset', { className: 'identity', id: 'identity' });
  const status = el('div', { className: 'notice error', id: 'login-error', hidden: true });
  let connectAbort: AbortController | null = null;

  const fail = (e: unknown) => {
    console.warn('login failed', e);
    status.textContent = t.loginFailed;
    status.hidden = false;
  };

  function render() {
    connectAbort?.abort();
    connectAbort = null;
    root.replaceChildren(el('legend', { textContent: t.joinAs }));
    const login = loadLogin();
    const useAcct = !!login && joinAsAccount();
    const guest = el('input', { type: 'radio', name: 'join-as', value: 'guest', id: 'join-guest', checked: !useAcct });
    root.append(el('label', { className: 'radio' }, guest, t.joinAsGuest));
    guest.onchange = () => setJoinAsAccount(false);
    if (login) {
      const acct = el('input', { type: 'radio', name: 'join-as', value: 'account', id: 'join-account', checked: useAcct });
      acct.onchange = () => setJoinAsAccount(true);
      const out = el('button', { id: 'logout', className: 'small-btn', type: 'button', textContent: login.method === 'nip46' ? t.disconnect : t.logout });
      out.onclick = async () => {
        await logout();
        render();
        onChange();
      };
      root.append(el('label', { className: 'radio' }, acct, t.joinAsAccount(loginLabel(login))), el('div', { className: 'row' }, out));
    } else {
      // Nostr
      const nostrBox = el('div', { className: 'login-box' }, el('h3', { textContent: t.loginNostr }));
      const ext = el('button', { id: 'login-nostr', type: 'button', textContent: t.loginNostrExtension, hidden: !nip07() });
      ext.onclick = async () => {
        try {
          await loginNip07();
          render();
          onChange();
        } catch (e) {
          fail(e);
        }
      };
      // Extensions may inject window.nostr a moment after load.
      if (!nip07()) setTimeout(() => (ext.hidden = !nip07()), 800);
      const bunkerInput = el('input', { id: 'bunker-uri', placeholder: t.loginBunkerPlaceholder, autocomplete: 'off' });
      const bunkerBtn = el('button', { id: 'login-bunker', type: 'button', textContent: t.loginBunker });
      bunkerBtn.onclick = async () => {
        bunkerBtn.disabled = true;
        try {
          await loginBunker(bunkerInput.value);
          render();
          onChange();
        } catch (e) {
          fail(e);
        } finally {
          bunkerBtn.disabled = false;
        }
      };
      const qrBox = el('div', { className: 'qr', id: 'nostrconnect', hidden: true });
      const connectBtn = el('button', { id: 'login-nostrconnect', type: 'button', textContent: t.loginNostrConnect });
      connectBtn.onclick = async () => {
        connectAbort?.abort();
        const ac = new AbortController();
        connectAbort = ac;
        try {
          const { uri, wait } = await startNostrConnect(loadRelays(), ac.signal);
          const { default: qrcode } = await import('qrcode-generator');
          const qr = qrcode(0, 'L');
          qr.addData(uri);
          qr.make();
          const img = el('img', { src: qr.createDataURL(4, 2), alt: 'nostrconnect QR' });
          const linkA = el('a', { href: uri, textContent: uri, className: 'link' });
          const cancel = el('button', { type: 'button', textContent: t.cancel });
          cancel.onclick = () => {
            ac.abort();
            qrBox.hidden = true;
          };
          qrBox.replaceChildren(el('p', { className: 'muted small', textContent: t.nostrConnectHint }), img, linkA, cancel);
          qrBox.hidden = false;
          await wait;
          if (!ac.signal.aborted) {
            render();
            onChange();
          }
        } catch (e) {
          if (!ac.signal.aborted) fail(e);
        }
      };
      nostrBox.append(el('div', { className: 'row' }, ext), el('div', { className: 'row' }, bunkerInput, bunkerBtn), el('div', { className: 'row' }, connectBtn), qrBox);
      // Bluesky
      const handle = el('input', { id: 'bsky-handle', placeholder: t.blueskyHandlePlaceholder, autocomplete: 'username' as AutoFill });
      const bsky = el('button', { id: 'login-bluesky', type: 'button', textContent: t.loginBluesky });
      bsky.onclick = async () => {
        if (!handle.value.trim()) return handle.focus();
        bsky.disabled = true;
        try {
          await startBlueskyLogin(handle.value);
          // Normally we are on the Bluesky login page by now; a stubbed login (tests) returns here.
          render();
          onChange();
        } catch (e) {
          fail(e);
        } finally {
          bsky.disabled = false;
        }
      };
      const bskyBox = el(
        'div',
        { className: 'login-box' },
        el('h3', { textContent: t.loginBluesky }),
        el('div', { className: 'row' }, handle, bsky),
      );
      root.append(
        el(
          'details',
          { className: 'logins', id: 'logins' },
          el('summary', { textContent: `${t.loginNostr} / ${t.loginBluesky}` }),
          el('p', { className: 'muted small', textContent: t.loginOptional }),
          nostrBox,
          bskyBox,
        ),
      );
    }
    root.append(status);
  }
  render();
  return {
    root,
    useAccount: () => {
      const login = loadLogin();
      return login && (root.querySelector('#join-account') as HTMLInputElement | null)?.checked ? login : null;
    },
  };
}

/** The background set up on the create screen (with its original and crop), handed to the room. */
let startBackground: HostBackground = noHostBackground();

interface HostSession {
  secretKey: Uint8Array;
  mode?: RoomMode;
  roomName?: string;
  /** listed on the live list (v2 only); a reload of the host tab lists it again */
  listed?: boolean;
  /** unix seconds, for the listing */
  startedAt?: number;
}

/** Our saved host key for this link, if this tab created the room. */
function loadHostSession(link: RoomLink): HostSession | null {
  if (link.v === 1) {
    const sk = fromHex(sessionStorage.getItem(HOST_KEY_PREFIX + link.hostPubkey) ?? '');
    return sk && getPublicKey(sk) === link.hostPubkey ? { secretKey: sk, mode: link.mode, roomName: link.name } : null;
  }
  try {
    const x = JSON.parse(sessionStorage.getItem(HOST_KEY_PREFIX + link.hostFp) ?? 'null');
    const sk = fromHex(typeof x?.sk === 'string' ? x.sk : '');
    if (!sk || !linkNamesHost(link, getPublicKey(sk))) return null;
    return {
      secretKey: sk,
      mode: isRoomMode(x.mode) ? x.mode : 'anonymous',
      roomName: cleanRoomName(x.name) ?? '',
      listed: x.pub === true,
      startedAt: Number.isInteger(x.started) ? x.started : undefined,
    };
  } catch {
    return null;
  }
}

function saveHostSession(link: RoomLink, sk: Uint8Array, mode: RoomMode, roomName: string, listed = false, startedAt?: number) {
  if (link.v === 1) sessionStorage.setItem(HOST_KEY_PREFIX + link.hostPubkey, toHex(sk));
  else sessionStorage.setItem(HOST_KEY_PREFIX + link.hostFp, JSON.stringify({ sk: toHex(sk), mode, name: roomName, pub: listed, started: startedAt }));
}

/** The join screen's read-only look at the room; closed when the screen goes (or handed to the room as its result). */
let activePeek: RoomPeek | null = null;
/** Leaves the waiting room (presence gone, subscription closed); set while it is shown. */
let stopRandom: (() => void) | null = null;
/** Closes the live list's subscription and its clock; set while the list is shown. */
let stopLiveList: (() => void) | null = null;
let peekEndedTimer: ReturnType<typeof setTimeout> | null = null;
function stopPeek() {
  stopLiveList?.();
  stopLiveList = null;
  stopRandom?.();
  stopRandom = null;
  activePeek?.close();
  activePeek = null;
  if (peekEndedTimer) clearTimeout(peekEndedTimer);
  peekEndedTimer = null;
}

/** The pre-room screens' shell (design .app-shell): the top bar (brand = Home, settings) and the column. */
function pageShell(settings: Sheet): { bar: HTMLElement; col: HTMLElement } {
  const settingsBtn = iconButton('settings', t.settings, { id: 'settings-button' });
  settingsBtn.onclick = () => settings.open();
  const bar = el('header', { className: 'top-bar' }, logoButton(t.home, goTop, t.title), el('div', { className: 'top-actions' }, settingsBtn));
  const col = el('main', { className: 'main-col' });
  return { bar, col };
}

/** The quiet domain footer (design .legal-row). */
function domainFooter(): HTMLElement {
  return el('footer', { className: 'legal-row' }, el('span', { className: 'legal-domain', textContent: 'getupchat.app' }));
}

/**
 * The settings sheet of the pre-room screens: theme, install (when the browser
 * offers it), what the app is and what others can see, relays, and the source code.
 * `notes` are screen-specific info lines (the join screen's peek note).
 */
function settingsSheet(notes: HTMLElement[] = []): Sheet {
  const installButton = el('button', { className: 'btn tonal', id: 'install-button', type: 'button', hidden: !canInstall() }, icon('install_mobile'), t.install);
  installButton.setAttribute('aria-label', t.install);
  installButton.onclick = () => void promptInstall();
  const stop = onInstallAvailability((available) => {
    if (!installButton.isConnected) return stop();
    installButton.hidden = !available;
  });
  return makeSheet(
    'settings-sheet',
    t.settings,
    el('div', { className: 'settings-row' }, el('span', { textContent: t.theme }), themeButton()),
    installButton,
    el('p', { className: 'body-medium', textContent: t.tagline }),
    ...notes,
    settingsBody(),
    sourceLink(),
  );
}

/** The iOS Safari Add-to-Home-Screen hint: a small dismissible pill (#14). */
function iosInstallHint(): HTMLElement | null {
  if (!isIosSafari() || isStandalone() || iosHintDismissed()) return null;
  const close = iconButton('close', t.iosInstallDismiss, { id: 'ios-hint-close' });
  const hint = el('aside', { className: 'install-hint', id: 'ios-install-hint' }, icon('ios_share'), el('span', { textContent: t.iosInstallHint }), close);
  hint.setAttribute('role', 'note');
  close.onclick = () => {
    dismissIosHint();
    hint.remove();
  };
  return hint;
}

/** A design image from public/sample/ (the top screen's sample broadcast). */
function sampleImg(file: string, className: string, alt: string): HTMLImageElement {
  return el('img', { src: `/sample/${file}`, className, alt, decoding: 'async' });
}

/** The top screen's sample of a broadcast (17LIVE-like), from the design: a picture, not a control. */
function samplePreview(): HTMLElement {
  const sub = el(
    'span',
    { className: 'pill-room-sub' },
    el('span', { className: 'mini-live-dot' }),
    el('span', { textContent: t.live }),
    el('span', { textContent: '·' }),
    icon('group'),
    el('span', { textContent: '18' }),
  );
  sub.children[0].setAttribute('aria-hidden', 'true');
  sub.children[2].setAttribute('aria-hidden', 'true');
  const hostPill = el(
    'div',
    { className: 'host-pill' },
    el('span', { className: 'host-avatar-wrap' }, sampleImg('host.jpg', 'host-avatar', t.sampleHostAlt)),
    el('div', { className: 'host-meta' }, el('span', { className: 'pill-room-name', textContent: t.sampleRoom }), sub),
  );
  const viewers = el(
    'div',
    { className: 'viewer-cluster' },
    el(
      'div',
      { className: 'viewer-stack' },
      sampleImg('viewer-1.jpg', 'viewer-avatar', t.sampleViewer(t.sampleViewerNames[0])),
      sampleImg('viewer-2.jpg', 'viewer-avatar', t.sampleViewer(t.sampleViewerNames[1])),
    ),
    el('span', { className: 'viewer-more', textContent: '+16' }),
  );
  viewers.setAttribute('aria-label', t.sampleViewers);
  const feed = el(
    'div',
    { className: 'chat-feed' },
    el('div', { className: 'zap-badge' }, icon('bolt'), el('span', { textContent: t.sampleZap })),
    ...t.sampleChat.map(([who, text]) => el('p', { className: 'chat-line' }, el('span', { className: 'chat-user', textContent: who }), text)),
  );
  const actions = el(
    'div',
    { className: 'stage-actions' },
    el('span', { className: 'stage-icon' }, icon('chat')),
    el('span', { className: 'stage-icon' }, icon('back_hand')),
    el('span', { className: 'stage-icon stage-icon--zap' }, icon('bolt')),
  );
  actions.setAttribute('aria-hidden', 'true');
  const top = el('div', { className: 'screen-scrim-top' });
  const bottom = el('div', { className: 'screen-scrim-bottom' });
  top.setAttribute('aria-hidden', 'true');
  bottom.setAttribute('aria-hidden', 'true');
  const section = el(
    'section',
    { className: 'preview-stage' },
    el(
      'div',
      { className: 'phone-screen' },
      sampleImg('host.jpg', 'broadcast-video', t.sampleVideoAlt),
      top,
      bottom,
      el('div', { className: 'screen-bar' }, hostPill, viewers),
      el('div', { className: 'broadcast-bottom' }, feed, actions),
    ),
  );
  section.setAttribute('aria-label', t.samplePreview);
  return section;
}

/**
 * The paste-a-room-link sheet (#14; design: "リンクで参加"): an installed app
 * has no address bar. Only the fragment is used; the secret stays in it.
 */
function pasteSheet(): Sheet {
  const input = el('input', { id: 'paste-link', type: 'url', placeholder: t.pastePlaceholder, autocomplete: 'off', spellcheck: false });
  input.setAttribute('aria-label', t.pasteLink);
  input.setAttribute('enterkeyhint', 'go');
  const error = el('p', { className: 'body-small paste-error', id: 'paste-error', role: 'alert', hidden: true, textContent: t.badLink });
  const go = el('button', { className: 'sheet-btn', id: 'paste-go', type: 'button', textContent: t.joinGo });
  go.setAttribute('aria-label', t.joinPasted);
  const submit = (text: string) => {
    const fragment = roomFragmentFromText(text);
    if (!fragment) {
      error.hidden = false;
      input.setAttribute('aria-invalid', 'true');
      input.focus();
      return;
    }
    input.value = '';
    sheet.close();
    openRoomFragment(fragment);
  };
  go.onclick = () => submit(input.value);
  input.onkeydown = (e) => {
    if (e.key === 'Enter') submit(input.value);
  };
  input.oninput = () => {
    error.hidden = true;
    input.removeAttribute('aria-invalid');
  };
  const buttons: HTMLElement[] = [];
  if (navigator.clipboard && 'readText' in navigator.clipboard) {
    const paste = iconButton('content_paste', t.pasteFromClipboard, { id: 'paste-clipboard' });
    paste.onclick = async () => {
      try {
        const text = await navigator.clipboard.readText();
        input.value = text;
        submit(text);
      } catch {
        input.focus();
      }
    };
    buttons.push(paste);
  }
  const sheet = makeSheet('paste-sheet', t.joinByLink, el('section', { className: 'paste-link', id: 'paste-link-row' }, el('div', { className: 'paste-row' }, input, ...buttons, go), error));
  sheet.onToggle = (open) => {
    if (open) setTimeout(() => input.focus({ preventScroll: true }), 200);
  };
  return sheet;
}

/**
 * The top screen (no room link): exactly the design (#15). One primary action
 * (配信をはじめる → the start step), a quiet secondary (リンクで参加 → paste sheet).
 */
function showTop(error?: string) {
  stopPeek();
  startBackground = noHostBackground();
  app.replaceChildren();
  app.className = 'page-view top-view';
  setRoomTitle(null, undefined);
  const settings = settingsSheet();
  const paste = pasteSheet();
  const { bar, col } = pageShell(settings);
  const eyebrowDot = el('span', { className: 'live-pulse' });
  eyebrowDot.setAttribute('aria-hidden', 'true');
  const hero = el(
    'section',
    { className: 'hero-copy' },
    el('div', { className: 'eyebrow' }, eyebrowDot, el('span', { textContent: t.heroEyebrow })),
    el(
      'h1',
      { className: 'hero-title' },
      el('span', { className: 'hero-title-line' }, el('span', { textContent: t.heroLine1 })),
      el('span', { className: 'hero-title-line' }, el('span', { textContent: t.heroLine2 })),
    ),
    el('p', { className: 'hero-sub', textContent: t.heroSub }),
  );
  hero.setAttribute('aria-label', t.heroAbout);
  const caps = el(
    'div',
    { className: 'capability-strip' },
    el('span', { className: 'cap-chip' }, icon('chat'), el('span', { textContent: t.capChat })),
    el('span', { className: 'cap-chip' }, icon('back_hand'), el('span', { textContent: t.capHand })),
    el('span', { className: 'cap-chip' }, icon('bolt'), el('span', { textContent: t.capTips })),
  );
  caps.querySelector('[data-icon="bolt"]')?.classList.remove('filled');
  caps.setAttribute('aria-label', t.capabilities);
  const start = el('button', { className: 'start-pill', id: 'start-cta', type: 'button' }, el('span', { textContent: t.startBroadcast }), icon('arrow_forward'));
  start.onclick = () => showCreate();
  const join = el('button', { className: 'secondary-join', id: 'join-link-button', type: 'button' }, icon('link'), el('span', { textContent: t.joinByLink }));
  join.onclick = () => paste.open();
  const browse = el('button', { className: 'secondary-join', id: 'browse-live-button', type: 'button' }, icon('radio'), el('span', { textContent: t.browseLive }));
  browse.onclick = openLiveList;
  // ランダム: the second big entry, tonal under the start pill.
  const random = el('button', { className: 'random-pill', id: 'random-button', type: 'button' }, icon('shuffle'), el('span', { textContent: t.randomButton }));
  random.onclick = () => openRandom();
  const hint = iosInstallHint();
  const errorBox = error ? el('div', { className: 'notice error', role: 'alert', textContent: error }) : null;
  col.append(...(hint ? [hint] : []), ...(errorBox ? [errorBox] : []), hero, samplePreview(), caps, el('div', { className: 'cta-stack' }, start, random, el('div', { className: 'secondary-row' }, browse, join)), domainFooter());
  app.append(bar, col, paste.root, settings.root);
}

/** The live list's own address: a hash route, so the service worker's `/` navigation (#14) covers it offline too. Room fragments never start with '/'. */
const LIVE_ROUTE = '#/live';

function openLiveList() {
  history.pushState(null, '', location.pathname + location.search + LIVE_ROUTE);
  route();
}

/**
 * 配信を見る: public rooms that are live now, newest first. One subscription
 * (`liveFilter`: the listing kind, since now − 15 min, a limit) on the room
 * relays; new listings, refreshes and "ended" replacements arrive on it — no
 * polling. A local clock only updates the elapsed time and drops expired
 * entries. No login; nothing is published (AUTH uses a throwaway key).
 */
/**
 * 参加 on the live list, never with a login prompt. An anonymous-until-posting
 * room: straight into the room as a guest (the tap also starts audio playback
 * on iOS); no name goes out until the visitor chats or raises a hand. A room
 * whose mode needs a name: the normal join screen, where a guest types a name
 * (login stays optional, as for a link).
 */
async function joinFromList(room: LiveRoom, button: HTMLButtonElement) {
  button.disabled = true;
  history.pushState(null, '', location.pathname + location.search + room.fragment);
  if (room.mode !== 'anonymous') return route();
  const name = localStorage.getItem(NAME_KEY)?.trim() || t.defaultGuestName;
  try {
    await startCall(room.link, name, 'anonymous', '', null, null);
  } catch (e) {
    console.error(e);
    route();
  }
}

/** 配信中の部屋にランダムに入る picked `room` (the URL already names it): straight in, as the earlier random path did (saved name or ななしさん). */
async function joinLiveRoom(room: LiveRoom, fromRandomLive: boolean) {
  const name = localStorage.getItem(NAME_KEY)?.trim() || t.defaultGuestName;
  try {
    await startCall(room.link, name, 'anonymous', '', null, null, undefined, fromRandomLive);
  } catch (e) {
    console.error(e);
    route();
  }
}

function showLive() {
  stopPeek();
  app.replaceChildren();
  app.className = 'page-view live-view';
  setRoomTitle(null, undefined);
  const settings = settingsSheet();
  const { bar, col } = pageShell(settings);
  const list = el('ul', { className: 'live-list', id: 'live-list' });
  const status = el('p', { className: 'body-medium muted live-status', id: 'live-status', textContent: t.liveLoading });
  status.setAttribute('role', 'status');
  const rooms = new LiveList();
  let loading = true;

  function render() {
    const now = Math.floor(Date.now() / 1000);
    const live = rooms.rooms(now);
    list.replaceChildren(
      ...live.map((r) => {
        const name = r.roomName || t.liveUntitled;
        const title = el('span', { className: 'live-name', textContent: name });
        title.title = name;
        const dot = el('span', { className: 'mini-live-dot' });
        dot.setAttribute('aria-hidden', 'true');
        const elapsed = el('span', { className: 'live-elapsed body-small', textContent: t.liveElapsed(Math.max(0, Math.floor((now - r.startedAt) / 60))) });
        const badge = el('span', { className: 'chip static live-mode' }, icon(modeIcon(r.mode)), modeBadge(r.mode));
        badge.dataset.mode = r.mode;
        const join = el('button', { className: 'btn filled small live-join', type: 'button' }, el('span', { textContent: t.liveJoin }), icon('arrow_forward'));
        join.setAttribute('aria-label', t.liveJoinLabel(name));
        join.onclick = () => void joinFromList(r, join);
        const li = el('li', { className: 'live-item' }, el('div', { className: 'live-meta' }, title, el('span', { className: 'live-sub' }, dot, elapsed), badge), join);
        li.dataset.room = r.roomTag;
        return li;
      }),
    );
    status.hidden = live.length > 0;
    status.textContent = loading ? t.liveLoading : t.liveEmpty;
  }

  const authKey = generateSecretKey();
  const pool = new RelayPool(
    loadRelays(),
    liveFilter(),
    (ev) => {
      const room = parseListing(ev);
      if (!room) return;
      if (room.status === 'ended') {
        if (rooms.apply(room)) render();
        return;
      }
      void listingMatchesRoom(room).then((ok) => {
        if (ok && rooms.apply(room as LiveRoom) && list.isConnected) render();
      });
    },
    () => {},
    (tmpl) => finalizeEvent(tmpl, authKey),
  );
  const loadingTimer = setTimeout(() => {
    loading = false;
    render();
  }, 3000);
  const clock = setInterval(render, 30_000);
  stopLiveList = () => {
    clearTimeout(loadingTimer);
    clearInterval(clock);
    pool.close();
  };
  (window as any).__liveList = rooms; // for the E2E test
  render();
  const eyebrowDot = el('span', { className: 'live-pulse' });
  eyebrowDot.setAttribute('aria-hidden', 'true');
  col.append(
    el(
      'section',
      { className: 'screen-head' },
      el('div', { className: 'eyebrow' }, eyebrowDot, el('span', { textContent: t.live })),
      el('h1', { className: 'hero-title', id: 'screen-title', textContent: t.liveTitle }),
      el('p', { className: 'hero-sub', textContent: t.liveSub }),
    ),
    list,
    status,
    domainFooter(),
  );
  app.append(bar, col, settings.root);
}

/** ランダム: the chooser and its options, each on its own hash route like the live list. */
const RANDOM_ROUTE = '#/random';
const RANDOM_LIVE_ROUTE = '#/random/live';
const randomKindRoute = (kind: RandomType) => `${RANDOM_ROUTE}/${kind}`;
/** The waiting room plans only after it has listened this long (a first view of who is there). */
const RANDOM_SETTLE_MS = 2_500;
/** もう一度 / 次の人へ: the room just left is not picked again (this visit of the waiting room). */
let randomExclude: string | null = null;

function openRandom(to = RANDOM_ROUTE, exclude?: string) {
  randomExclude = exclude ?? null;
  if (location.hash === to) history.replaceState(null, '', location.pathname + location.search + to);
  else history.pushState(null, '', location.pathname + location.search + to);
  route();
}

/** Cancel on a waiting screen: back to the chooser in place (Back then does not reopen the waiting screen). */
function backToChooser() {
  history.replaceState(null, '', location.pathname + location.search + RANDOM_ROUTE);
  route();
}

/** sessionStorage: this tab is in a peer room (fragment → kind), so a reload goes back in rather than to the join screen. */
const PEER_ROOM_KEY_PREFIX = 'nostr-call:peer:';

const RANDOM_KIND_ICONS: Record<RandomType, IconName> = { voice: 'mic', text: 'chat', voice1: 'person', text1: 'person' };
const randomKindTitle = (kind: RandomType) => t.randomKindTitle[kind];
const randomKindLine = (kind: RandomType) => t.randomKindLine[kind](ROOM_CAP[kind]);
const randomVoiceGlyph = (kind: RandomType): IconName => (hasVoice(kind) ? 'mic' : 'chat');

/**
 * ランダム: the chooser. Five options (a live room at random, and the four
 * waiting rooms); each shows how many are there now, from one subscription
 * (waiter presences and the live list's filter in one REQ). Nothing is published.
 */
function showRandomChooser() {
  stopPeek();
  app.replaceChildren();
  app.className = 'page-view random-view';
  setRoomTitle(null, undefined);
  const settings = settingsSheet();
  const { bar, col } = pageShell(settings);
  const waiters = new Map<string, Waiter>();
  const liveRooms = new LiveList();
  const counts = new Map<string, HTMLElement>();

  function option(key: 'live' | RandomType, iconName: IconName, title: string, line: string, route: string, extra?: IconName): HTMLElement {
    const count = el('span', { className: 'random-option-count body-small' });
    counts.set(key, count);
    const glyph = el('span', { className: 'random-option-icon' }, icon(iconName));
    if (extra) glyph.append(el('span', { className: 'random-option-badge' }, icon(extra)));
    const b = el(
      'button',
      { className: 'random-option', id: `random-option-${key}`, type: 'button' },
      glyph,
      el('span', { className: 'random-option-text' }, el('span', { className: 'random-option-title', textContent: title }), el('span', { className: 'random-option-line', textContent: line })),
      count,
    );
    b.onclick = () => openRandom(route);
    return el('li', {}, b);
  }

  function render() {
    const now = Math.floor(Date.now() / 1000);
    const n = waitingCounts(waiters.values(), now);
    for (const kind of RANDOM_TYPES) {
      const c = counts.get(kind)!;
      c.textContent = n[kind] ? t.randomWaitingNow(n[kind]) : '';
      c.dataset.count = String(n[kind]);
    }
    const live = liveRooms.rooms(now).length;
    const c = counts.get('live')!;
    c.textContent = live ? t.randomLiveNow(live) : '';
    c.dataset.count = String(live);
  }

  const list = el(
    'ul',
    { className: 'random-options', id: 'random-options' },
    option('live', 'radio', t.randomLiveTitle, t.randomLiveLine, RANDOM_LIVE_ROUTE),
    ...RANDOM_TYPES.map((k) => option(k, RANDOM_KIND_ICONS[k], randomKindTitle(k), randomKindLine(k), randomKindRoute(k), ROOM_CAP[k] === 2 ? randomVoiceGlyph(k) : undefined)),
  );
  const authKey = generateSecretKey();
  const pool = new RelayPool(
    loadRelays(),
    [waiterFilter(), liveFilter()],
    (ev) => {
      const now = Math.floor(Date.now() / 1000);
      if (ev.kind === WAITER_KIND) {
        const w = parseWaiter(ev, now);
        if (w && isNewer(waiters.get(w.pubkey), w)) {
          waiters.set(w.pubkey, w);
          render();
        }
        return;
      }
      const room = parseListing(ev, now);
      if (!room) return;
      if (room.status === 'ended') {
        if (liveRooms.apply(room)) render();
      } else void listingMatchesRoom(room).then((ok) => ok && liveRooms.apply(room as LiveRoom) && list.isConnected && render());
    },
    () => {},
    (tmpl) => finalizeEvent(tmpl, authKey),
  );
  const clock = setInterval(render, 10_000);
  stopRandom = () => {
    clearInterval(clock);
    pool.close();
  };
  render();
  const eyebrowDot = el('span', { className: 'live-pulse' });
  eyebrowDot.setAttribute('aria-hidden', 'true');
  col.append(
    el(
      'section',
      { className: 'screen-head' },
      el('div', { className: 'eyebrow' }, eyebrowDot, el('span', { textContent: t.randomEyebrow })),
      el('h1', { className: 'hero-title', id: 'screen-title', textContent: t.randomChooseTitle }),
      el('p', { className: 'hero-sub', textContent: t.randomChooseSub }),
    ),
    list,
    domainFooter(),
  );
  app.append(bar, col, settings.root);
}

/**
 * 配信中の部屋にランダムに入る: one subscription to the live list's filter;
 * after a short first look, a live room at random (not the one just left).
 * None live: say so and wait on the same subscription, going in when one
 * appears. Nothing is published.
 */
function showRandomLive() {
  stopPeek();
  app.replaceChildren();
  app.className = 'page-view random-view';
  setRoomTitle(null, undefined);
  const settings = settingsSheet();
  const { bar, col } = pageShell(settings);
  const exclude = randomExclude;
  randomExclude = null;
  const rooms = new LiveList();
  let settled = false;
  let done = false;
  const title = el('h1', { className: 'hero-title', id: 'screen-title' }, el('span', { className: 'spinner', id: 'random-spinner' }), el('span', { textContent: t.randomLiveFinding }));
  const sub = el('p', { className: 'hero-sub', id: 'random-live-status' });
  sub.setAttribute('role', 'status');
  const cancel = el('button', { className: 'btn tonal', id: 'random-cancel', type: 'button' }, icon('close'), el('span', { textContent: t.cancel }));
  cancel.onclick = () => {
    stop();
    backToChooser();
  };

  function pick() {
    if (done || !settled) return;
    const live = rooms.rooms().filter((r) => r.roomTag !== exclude);
    if (!live.length) {
      title.lastElementChild!.textContent = t.randomNoLive;
      title.dataset.state = 'none';
      sub.textContent = t.randomNoLiveSub;
      return;
    }
    done = true;
    stop();
    title.lastElementChild!.textContent = t.randomJoining;
    const room = live[Math.floor(Math.random() * live.length)];
    history.replaceState(null, '', location.pathname + location.search + room.fragment);
    void joinLiveRoom(room, true);
  }

  const authKey = generateSecretKey();
  const pool = new RelayPool(
    loadRelays(),
    liveFilter(),
    (ev) => {
      const room = parseListing(ev);
      if (!room) return;
      if (room.status === 'ended') rooms.apply(room);
      else void listingMatchesRoom(room).then((ok) => ok && rooms.apply(room as LiveRoom) && pick());
    },
    () => {},
    (tmpl) => finalizeEvent(tmpl, authKey),
  );
  const settle = setTimeout(() => {
    settled = true;
    pick();
  }, RANDOM_SETTLE_MS);
  function stop() {
    clearTimeout(settle);
    pool.close();
    if (stopRandom === stop) stopRandom = null;
  }
  stopRandom = stop;
  const eyebrowDot = el('span', { className: 'live-pulse' });
  eyebrowDot.setAttribute('aria-hidden', 'true');
  col.append(
    el('section', { className: 'screen-head random-head' }, el('div', { className: 'eyebrow' }, eyebrowDot, el('span', { textContent: t.randomLiveTitle })), title, sub),
    el('div', { className: 'form-body random-body' }, cancel),
    domainFooter(),
  );
  app.append(bar, col, settings.root);
}

/**
 * A waiting room (one of the four kinds). One subscription (`matchFilters`:
 * recent waiters, peer-room listings, handshake messages to us) on the room
 * relays; our presence (`WaiterPresence`) is refreshed politely and gone +
 * deleted on leave. Every second the shared view of the same kind becomes a
 * plan (`planFor`): a peer room of this kind with space → go in; else a group
 * of waiters → its first member invites the others (`MatchCore`) and opens a
 * new peer room; else wait. The plan is local arithmetic; only the handshake
 * and presence go out.
 */
function showRandomWait(kind: RandomType) {
  stopPeek();
  app.replaceChildren();
  app.className = 'page-view random-view';
  app.dataset.kind = kind;
  setRoomTitle(null, undefined);
  const settings = settingsSheet();
  const { bar, col } = pageShell(settings);
  const exclude = randomExclude;
  randomExclude = null;

  const sk = generateSecretKey();
  const me = getPublicKey(sk);
  const waiters = new Map<string, Waiter>();
  const randomRooms = new Map<string, RandomRoom>();
  /** waiters who missed our invite, by the presence version they had then */
  const skip = new Map<string, number>();
  let presenceSince = 0;
  let leaving = false;

  const count = el('p', { className: 'body-medium random-count', id: 'random-count' });
  count.setAttribute('role', 'status');
  const title = el('h1', { className: 'hero-title', id: 'screen-title' }, el('span', { className: 'spinner', id: 'random-spinner' }), el('span', { textContent: t.randomSearching }));
  const kindCard = el(
    'div',
    { className: 'random-kind', id: 'random-kind' },
    el('span', { className: 'random-option-icon' }, icon(RANDOM_KIND_ICONS[kind])),
    el('span', { className: 'random-option-text' }, el('span', { className: 'random-option-title', textContent: randomKindTitle(kind) }), el('span', { className: 'random-option-line', textContent: randomKindLine(kind) })),
  );
  kindCard.dataset.kind = kind;
  const cancel = el('button', { className: 'btn tonal', id: 'random-cancel', type: 'button' }, icon('close'), el('span', { textContent: t.cancel }));
  cancel.onclick = () => {
    leave();
    backToChooser();
  };

  function renderCount() {
    const n = 1 + sameKindWaiters(me, kind, waiters.values()).length;
    count.textContent = t.randomWaiting(n);
    count.dataset.count = String(n);
  }

  const send = (to: string, msg: MatchMessage) => void pool.publish(matchEvent(msg, sk, to));
  const core = new MatchCore(me, kind, send);
  const presence = new WaiterPresence(kind, sk, (ev) => void pool.publish(ev));

  function go(fragment: string, roomTag: string) {
    if (leaving) return;
    const link = parseRoomFragment(fragment);
    if (!link || link.v !== 2) return;
    core.finish();
    leave(roomTag);
    title.lastElementChild!.textContent = t.randomJoining;
    history.replaceState(null, '', location.pathname + location.search + fragment);
    startPeerRoom(link, kind).catch((e) => {
      console.error(e);
      goTop();
    });
  }

  /** Opener: makes the new peer room and sends `go` to everyone who accepted. Its link names our waiter key (a `go` must). */
  async function open(accepted: string[], nonce: string) {
    const link: RoomLinkV2 = { v: 2, secret: newRoomSecret(), hostFp: hostFingerprint(me) };
    const fragment = '#' + formatRoomFragment(link);
    for (const p of accepted) send(p, { type: 'go', nonce, fragment });
    const keys = await deriveRoomKeys(link.secret);
    go(fragment, keys.tag);
  }

  function onResult(r: { go: string } | { host: string[] } | null, nonce: string) {
    if (!r) return;
    if ('host' in r) {
      for (const p of core.missed) skip.set(p, waiters.get(p)?.createdAt ?? 0);
      void open(r.host, nonce);
    } else {
      const fragment = r.go;
      const link = parseRoomFragment(fragment);
      if (link && link.v === 2) void deriveRoomKeys(link.secret).then((k) => go(fragment, k.tag));
    }
  }

  function tick() {
    if (leaving) return;
    const nowMs = Date.now();
    const now = Math.floor(nowMs / 1000);
    const before = core.state;
    const nonce = core.currentNonce;
    const r = core.tick(nowMs);
    if (before === 'inviting' && core.state === 'waiting') for (const p of core.missed) skip.set(p, waiters.get(p)?.createdAt ?? 0);
    if (r) return onResult(r, nonce);
    renderCount();
    if (core.state !== 'waiting' || !presence.started || nowMs - presenceSince < RANDOM_SETTLE_MS) return;
    const others = sameKindWaiters(me, kind, waiters.values(), now, skip);
    const plan = planFor(me, others, openRoomsFor(kind, randomRooms.values(), waiters.values(), exclude, now), ROOM_CAP[kind], bucketOf(nowMs));
    (window as any).__randomPlan = plan; // for the E2E test
    if (plan.kind === 'join') go(plan.fragment, plan.roomTag);
    else if (plan.kind === 'host') core.invite(plan.invite, nowMs);
  }

  function onEvent(ev: Event) {
    if (leaving || !ev || ev.pubkey === me) return;
    const now = Math.floor(Date.now() / 1000);
    if (ev.kind === WAITER_KIND) {
      const w = parseWaiter(ev, now);
      if (w && isNewer(waiters.get(w.pubkey), w)) {
        waiters.set(w.pubkey, w);
        renderCount();
      }
    } else if (ev.kind === RANDOM_ROOM_KIND) {
      const r = parseRandomRoom(ev, now);
      if (!r) return;
      const key = `${r.pubkey}:${r.roomTag}`;
      const keep = () => isNewer(randomRooms.get(key), r) && randomRooms.set(key, r);
      // An open listing must point at the room its d tag names (the signer knows the room).
      if (!r.link) keep();
      else void deriveRoomKeys(r.link.secret).then((k) => k.tag === r.roomTag && keep());
    } else if (ev.kind === MATCH_KIND) {
      const m = openMatchEvent(ev, sk, me, now);
      if (!m) return;
      // Invites only from someone we see waiting for the same kind.
      if (m.msg.type === 'invite') {
        const w = waiters.get(m.from);
        if (!w || !w.waiting || w.type !== kind) return;
      }
      const nonce = core.currentNonce;
      onResult(core.receive(m.from, m.msg, Date.now()), nonce);
    }
  }

  let relaysOpen = 0;
  const pool = new RelayPool(
    loadRelays(),
    matchFilters(me),
    onEvent,
    (list) => {
      const open = list.filter((r) => r.status === 'open').length;
      if (open > relaysOpen && !leaving) {
        if (presence.started) presence.resend();
        else {
          presence.start();
          presenceSince = Date.now();
        }
      }
      relaysOpen = open;
    },
    (tmpl) => finalizeEvent(tmpl, sk),
  );
  const timer = setInterval(tick, 1000);
  const onPageHide = () => leave();
  addEventListener('pagehide', onPageHide);

  /** Leaves the waiting room: presence gone (`room` = where we went), subscription closed. */
  function leave(room?: string) {
    if (leaving) return;
    leaving = true;
    core.reset();
    clearInterval(timer);
    removeEventListener('pagehide', onPageHide);
    presence.end(room);
    pool.close();
    cancel.disabled = true;
    delete app.dataset.kind;
    if (stopRandom === stopThis) stopRandom = null;
  }
  const stopThis = () => leave();
  stopRandom = stopThis;
  (window as any).__random = { pubkey: me, kind, state: () => core.state, waiters: () => [...waiters.values()] }; // for the E2E test
  renderCount();

  const eyebrowDot = el('span', { className: 'live-pulse' });
  eyebrowDot.setAttribute('aria-hidden', 'true');
  col.append(
    el(
      'section',
      { className: 'screen-head random-head' },
      el('div', { className: 'eyebrow' }, eyebrowDot, el('span', { textContent: t.randomEyebrow })),
      title,
      count,
      el('p', { className: 'hero-sub', textContent: t.randomSub }),
    ),
    el('div', { className: 'form-body random-body' }, kindCard, cancel),
    domainFooter(),
  );
  app.append(bar, col, settings.root);
}

/** The start step's tips option: on, with a typed Lightning address (checked when the room starts). */
interface StartTips {
  address: string;
}

/**
 * The start step (配信をはじめる): room name (optional) and your name, a big
 * 配信をはじめる; everything else under 詳細設定 with defaults: who sees names,
 * the background, login (guest by default), tips and the camera.
 */
function showCreate(error?: string) {
  stopPeek();
  app.replaceChildren();
  app.className = 'page-view start-view';
  setRoomTitle(null, undefined);
  const settings = settingsSheet([el('p', { className: 'body-small muted', textContent: t.modeFixed })]);
  const { bar, col } = pageShell(settings);
  const name = nameField();
  const roomNameInput = el('input', { id: 'room-name', placeholder: t.roomNamePlaceholder, maxLength: MAX_ROOM_NAME_LENGTH, autocomplete: 'off' });
  const picker = modePicker();
  // 公開 / 非公開: private (link only) by default; public lists the room. The room mode is the host's choice either way.
  let listed = false;
  const visibilityNote = el('p', { className: 'body-small muted', id: 'visibility-note', textContent: t.visibilityPrivateNote });
  const visibility = segmented('visibility', t.visibility, ['private', 'public'] as const, (v) => (v === 'public' ? ['public', t.visibilityPublic] : ['lock', t.visibilityPrivate]), (v) => {
    listed = v === 'public';
    visibilityNote.textContent = listed ? t.visibilityPublicNote : t.visibilityPrivateNote;
  });
  visibility.set('private');
  const identity = identityPanel(() => {});
  const go = el('button', { className: 'start-pill', id: 'go', type: 'button' }, el('span', { textContent: t.startBroadcast }), icon('arrow_forward'));
  const errorBox = el('div', { className: 'notice error', role: 'alert', hidden: !error, textContent: error ?? '' });

  // Background: a compact row (thumbnail + one button) opens the same sheet as in the room, with a preview of the room look.
  const bgSheet = backgroundSheet(
    startBackground,
    () => syncBgRow(),
    (msg) => {
      bgSheet.close();
      errorBox.textContent = msg;
      errorBox.hidden = false;
    },
    true,
  );
  const bgThumb = el('div', { className: 'bg-preview', id: 'bg-row-thumb' });
  bgThumb.setAttribute('aria-hidden', 'true');
  const bgOpen = el('button', { className: 'btn tonal', id: 'bg-open', type: 'button' }, icon('image'), t.bgOpen);
  bgOpen.onclick = () => bgSheet.open();
  const bgRow = el('section', { className: 'bg-start-row', id: 'bg-start-row' }, el('h2', { className: 'field-label', textContent: t.roomBackground }), el('div', { className: 'bg-row' }, bgThumb, bgOpen));
  let bgThumbUrl: string | null = null;
  function syncBgRow() {
    const img = startBackground.image;
    if (bgThumbUrl) URL.revokeObjectURL(bgThumbUrl);
    bgThumbUrl = img ? bgUrl(img) : null;
    bgThumb.style.backgroundImage = bgThumbUrl ? `url("${bgThumbUrl}")` : '';
    bgThumb.hidden = !img;
    bgThumb.dataset.hash = img?.announce.hash ?? '';
  }
  syncBgRow();

  // Tips: off by default; on = a typed Lightning address (the room's ⚡ sheet can switch to the Nostr profile's).
  const tipsOn = el('input', { type: 'checkbox', id: 'start-tips' });
  const tipsAddress = el('input', { id: 'start-tip-address', type: 'email', autocomplete: 'off', placeholder: t.tipAddressPlaceholder, value: localStorage.getItem(TIP_ADDRESS_KEY) ?? '', hidden: true });
  tipsAddress.setAttribute('aria-label', t.tipOtherAddress);
  tipsOn.onchange = () => (tipsAddress.hidden = !tipsOn.checked);
  const tipsRow = el(
    'section',
    { className: 'start-tips', id: 'start-tips-row' },
    el('label', { className: 'switch-row', htmlFor: 'start-tips' }, el('span', { textContent: t.startTips }), tipsOn),
    tipsAddress,
    el('p', { className: 'body-small muted', textContent: t.startTipsNote }),
  );
  const cameraOn = el('input', { type: 'checkbox', id: 'start-camera' });
  const cameraRow = el('label', { className: 'switch-row', htmlFor: 'start-camera' }, el('span', { textContent: t.startCamera }), cameraOn);

  const advanced = el(
    'details',
    { className: 'advanced', id: 'advanced' },
    el('summary', {}, el('span', { textContent: t.advanced }), icon('expand_more')),
    el(
      'div',
      { className: 'advanced-body' },
      el('div', { className: 'form-card' }, picker.root),
      el('div', { className: 'form-card' }, bgRow),
      el('div', { className: 'form-card' }, identity.root),
      el('div', { className: 'form-card' }, tipsRow, cameraRow),
    ),
  );

  go.onclick = async () => {
    const n = guestName(name);
    let tips: StartTips | null = null;
    if (tipsOn.checked) {
      const ln = cleanLightningAddress(tipsAddress.value);
      if (!ln) {
        advanced.open = true;
        errorBox.textContent = t.tipErrAddress;
        errorBox.hidden = false;
        tipsAddress.focus();
        return;
      }
      localStorage.setItem(TIP_ADDRESS_KEY, ln);
      tips = { address: ln };
    }
    go.disabled = true;
    try {
      await startCall(null, n, picker.value(), cleanRoomName(roomNameInput.value) ?? '', identity.useAccount(), null, { tips, camera: cameraOn.checked, listed });
    } catch (e) {
      console.error(e);
      errorBox.textContent = t.micError;
      errorBox.hidden = false;
      go.disabled = false;
    }
  };
  name.onkeydown = (e) => {
    if (e.key === 'Enter') go.click();
  };
  const heading = el('h1', { className: 'hero-title', id: 'screen-title', textContent: t.startTitle });
  col.append(
    el('section', { className: 'screen-head' }, heading, el('p', { className: 'hero-sub', textContent: t.startSub })),
    el(
      'div',
      { className: 'form-body' },
      el(
        'div',
        { className: 'form-card' },
        el('label', { htmlFor: 'room-name', textContent: t.roomName }),
        roomNameInput,
        el('label', { htmlFor: 'name', textContent: t.yourName }),
        name,
        el('div', { className: 'visibility-row' }, visibility.root, visibilityNote),
      ),
      errorBox,
      go,
      advanced,
    ),
    domainFooter(),
  );
  app.append(bar, col, settings.root, bgSheet.root);
}

/**
 * The join screen (an invite link): the room name and host (read before
 * joining, nothing is sent), your name, a big 参加する; login under 詳細設定;
 * the ended / keep-waiting states. A host tab reloading its own link sees the same.
 */
function showJoin(link: RoomLink) {
  stopPeek();
  app.replaceChildren();
  app.className = 'page-view join-view';
  const hostSession = loadHostSession(link);
  const settings = settingsSheet();
  const { bar, col } = pageShell(settings);
  const name = nameField();
  const heading = el('h1', { id: 'room-title', className: 'hero-title' });
  setRoomTitle(heading, hostSession?.roomName ?? (link.v === 1 ? link.name : undefined));
  const identity = identityPanel(() => {});
  const go = el('button', { className: 'start-pill', id: 'go', type: 'button' }, el('span', { textContent: t.joinRoom }), icon('arrow_forward'));
  const errorBox = el('div', { className: 'notice error', role: 'alert', hidden: true });

  // What the room is, read from the host's signed hello before joining (nothing is sent).
  let preview: RoomPreview | null = null;
  const knownMode = hostSession?.mode ?? (link.v === 1 ? link.mode : undefined);
  let modeBox: HTMLElement | null = knownMode ? modeInfo(knownMode) : null;
  const peekStatus = el('p', { className: 'body-small muted', id: 'room-peek-status', textContent: t.connecting });
  const hostLine = el('p', { className: 'body-medium', id: 'room-host', hidden: true });
  const peekBackToTop = el('button', { className: 'btn filled', id: 'back-to-top', type: 'button', textContent: t.backToTop });
  const peekKeepWaiting = el('button', { className: 'btn text', id: 'keep-waiting', type: 'button', textContent: t.keepWaiting });
  const peekEnded = el(
    'div',
    { className: 'host-ended', id: 'host-ended', hidden: true },
    el('p', { className: 'body-medium', id: 'host-ended-text', textContent: t.hostEnded }),
    el('div', { className: 'row' }, peekKeepWaiting, peekBackToTop),
  );
  peekEnded.setAttribute('role', 'status');
  const peekBox = el('section', { className: 'room-peek', id: 'room-peek' }, peekStatus, hostLine, ...(modeBox ? [modeBox] : []), peekEnded);
  peekBox.dataset.state = 'connecting';
  if (!hostSession) {
    const timeouts = parseConnectTimeouts(localStorage.getItem(TIMEOUTS_KEY));
    const armEnded = () => {
      if (peekEndedTimer) clearTimeout(peekEndedTimer);
      peekEndedTimer = setTimeout(() => {
        peekEndedTimer = null;
        if (preview) return;
        peekStatus.hidden = true;
        peekEnded.hidden = false;
        peekBox.dataset.state = 'ended';
      }, timeouts.hostGoneMs);
    };
    peekKeepWaiting.onclick = () => {
      peekEnded.hidden = true;
      peekStatus.hidden = false;
      peekBox.dataset.state = 'connecting';
      armEnded();
    };
    peekBackToTop.onclick = goTop;
    const onPreview = (p: RoomPreview) => {
      preview = p;
      if (peekEndedTimer) clearTimeout(peekEndedTimer);
      peekEndedTimer = null;
      peekStatus.hidden = true;
      peekEnded.hidden = true;
      peekBox.dataset.state = 'found';
      setRoomTitle(heading, p.roomName);
      hostLine.textContent = p.hostName ? t.roomHost(p.hostName) : '';
      hostLine.hidden = !p.hostName;
      if (modeBox?.dataset.mode !== p.mode) {
        const next = modeInfo(p.mode);
        if (modeBox) modeBox.replaceWith(next);
        else hostLine.after(next);
        modeBox = next;
      }
    };
    void deriveRoomKeys(link.secret).then((keys) => {
      // The screen may have changed while the keys were derived.
      if (!peekBox.isConnected) return;
      activePeek = new RoomPeek(link, keys, loadRelays(), onPreview);
      (window as any).__roomPeek = activePeek; // for the E2E test
      armEnded();
    });
  } else {
    peekStatus.hidden = true;
    peekBox.dataset.state = 'host';
  }

  go.onclick = async () => {
    const n = guestName(name);
    go.disabled = true;
    try {
      await startCall(link, n, 'named-host', '', identity.useAccount(), preview);
    } catch (e) {
      console.error(e);
      errorBox.textContent = t.micError;
      errorBox.hidden = false;
      go.disabled = false;
    }
  };
  name.onkeydown = (e) => {
    if (e.key === 'Enter') go.click();
  };
  const eyebrowDot = el('span', { className: 'live-pulse' });
  eyebrowDot.setAttribute('aria-hidden', 'true');
  col.append(
    el('section', { className: 'screen-head' }, el('div', { className: 'eyebrow' }, eyebrowDot, el('span', { textContent: t.joinEyebrow })), heading),
    peekBox,
    el(
      'div',
      { className: 'form-body' },
      el('div', { className: 'form-card' }, el('label', { htmlFor: 'name', textContent: t.yourName }), name),
      errorBox,
      go,
      el(
        'details',
        { className: 'advanced', id: 'advanced' },
        el('summary', {}, el('span', { textContent: t.advanced }), icon('expand_more')),
        el('div', { className: 'advanced-body' }, el('div', { className: 'form-card' }, identity.root)),
      ),
    ),
    domainFooter(),
  );
  app.append(bar, col, settings.root);
}

/** Opens a room link's fragment (pasted or launched) as the join screen; the secret stays in the fragment. */
function openRoomFragment(fragment: string) {
  history.pushState(null, '', location.pathname + location.search + fragment);
  route();
}

/** The app's snackbar with one action (update available, a link to another room); lives outside #app. */
function actionSnackbar(id: string): { show(text: string, action: string, onAction: () => void): void; hide(): void } {
  const text = el('span', { id: `${id}-text` });
  const action = el('button', { className: 'btn text', id: `${id}-action`, type: 'button' });
  const bar = el('div', { className: 'snackbar action-snackbar', id, role: 'status', hidden: true }, text, action);
  document.body.append(bar);
  return {
    show(msg, label, onAction) {
      text.textContent = msg;
      action.textContent = label;
      action.onclick = onAction;
      bar.classList.toggle('in-room', app.classList.contains('room-view'));
      bar.hidden = false;
    },
    hide() {
      bar.hidden = true;
    },
  };
}

const updateSnackbar = actionSnackbar('update-snackbar');
const launchSnackbar = actionSnackbar('launch-snackbar');
/** Set while a room is open: a room link launched into the installed app goes here instead of replacing the room. */
let roomLaunchHandler: ((fragment: string) => void) | null = null;

async function startCall(
  link: RoomLink | null,
  name: string,
  newMode: RoomMode,
  newRoomName: string,
  login: StoredLogin | null,
  preview: RoomPreview | null = null,
  hostStart: HostStart = { tips: null, camera: false, listed: false },
  /** came from 配信中の部屋にランダムに入る: leaving offers もう一度 */
  fromRandomLive = false,
) {
  // The join screen's look at the room ends here; what it learned goes to the room.
  stopPeek();
  // Audio playback must start from this tap (iOS Safari).
  const audioCtx = new AudioContext();
  void audioCtx.resume();

  let secretKey: Uint8Array;
  let role: 'host' | 'listener';
  let mode: RoomMode;
  let roomName: string;
  let hostPubkey: string | undefined;
  let listed = false;
  let startedAt = Math.floor(Date.now() / 1000);
  if (!link) {
    // A new room gets a short (v2) link: the secret and the host-key fingerprint only.
    secretKey = generateSecretKey();
    hostPubkey = getPublicKey(secretKey);
    link = { v: 2, secret: newRoomSecret(), hostFp: hostFingerprint(hostPubkey) };
    role = 'host';
    mode = newMode;
    roomName = newRoomName;
    listed = hostStart.listed;
  } else {
    const saved = loadHostSession(link);
    if (saved) {
      secretKey = saved.secretKey;
      hostPubkey = getPublicKey(secretKey);
      role = 'host';
      mode = saved.mode ?? 'named-host';
      roomName = saved.roomName ?? '';
      listed = link.v === 2 && saved.listed === true;
      startedAt = saved.startedAt ?? startedAt;
    } else {
      // Everyone but the host joins as a listener (v1 links too).
      secretKey = generateSecretKey();
      role = 'listener';
      hostPubkey = link.v === 1 ? link.hostPubkey : preview?.hostPubkey;
      // v2 before the host's hello: the strictest mode until the hello says otherwise.
      mode = preview?.mode ?? (link.v === 1 ? link.mode : 'anonymous');
      roomName = preview?.roomName ?? (link.v === 1 ? (link.name ?? '') : '');
    }
  }
  // The host starts muted on a silent placeholder track; the mic is asked for at the first unmute.
  const localStream = role === 'host' ? silentStream(audioCtx) : null;
  if (role === 'host') {
    history.replaceState(null, '', '#' + formatRoomFragment(link));
    saveHostSession(link, secretKey, mode, roomName, listed, startedAt);
  }

  const keys = await deriveRoomKeys(link.secret);
  showCall({
    link,
    hostPubkey,
    mode,
    roomName,
    name,
    role,
    secretKey,
    keys,
    localStream,
    audioCtx,
    login,
    hostStart: role === 'host' ? hostStart : null,
    listing: role === 'host' && listed ? { startedAt } : null,
    fromRandomLive,
  });
}

function getMic(): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: false,
  });
}

/** A disabled, silent audio track so the host's links and mix exist before the mic is on. */
function silentStream(ctx: AudioContext): MediaStream {
  const stream = ctx.createMediaStreamDestination().stream;
  for (const tr of stream.getAudioTracks()) tr.enabled = false;
  return new MediaStream(stream.getAudioTracks());
}

interface CallSetup {
  link: RoomLink;
  /** known host pubkey (v1 link, we are the host, or the join screen pinned it); else pinned from the first matching hello */
  hostPubkey: string | undefined;
  mode: RoomMode;
  roomName: string;
  name: string;
  role: 'host' | 'listener';
  secretKey: Uint8Array;
  keys: Awaited<ReturnType<typeof deriveRoomKeys>>;
  localStream: MediaStream | null;
  audioCtx: AudioContext;
  /** the account to attach to this room; null = guest */
  login: StoredLogin | null;
  /** host, from the start step: tips and the camera to turn on once the room is up */
  hostStart: HostStart | null;
  /** host of a public room: listed on the live list while live */
  listing: { startedAt: number } | null;
  /** came from 配信中の部屋にランダムに入る: leaving offers もう一度 */
  fromRandomLive: boolean;
}

/** The start step's 詳細設定 that act once the room is up (the host only). */
interface HostStart {
  tips: StartTips | null;
  camera: boolean;
  /** 公開: list the room on the live list */
  listed: boolean;
}

interface TileParts {
  root: HTMLElement;
  avatar: HTMLElement;
  video: HTMLVideoElement;
  audio: HTMLAudioElement | null;
  nameEl: HTMLElement;
  /** role chips, under the name */
  subEl: HTMLElement;
  stateEl: HTMLElement;
  micBadge: HTMLElement;
  actions: HTMLElement;
  retry: HTMLButtonElement;
  remove: HTMLButtonElement;
  meter: SpeakingMeter | null;
  stream: MediaStream | null;
}

/**
 * A stage member: the round avatar (speaking ring, status dot at its edge),
 * then below it the name, the role/verified chips and the connection state.
 * Nothing covers the avatar; only a video tile overlays its label, at the
 * bottom edge over a scrim. Tapping a video toggles in-page full screen.
 */
function makeTile(name: string, isLocal: boolean): TileParts {
  const avatar = el('div', { className: 'avatar' });
  const micBadge = el('span', { className: 'mic-badge', hidden: true }, icon('mic_off'));
  const avatarWrap = el('div', { className: 'avatar-wrap' }, avatar, el('span', { className: 'dot' }), micBadge);
  const video = el('video', { autoplay: true, muted: true, playsInline: true, hidden: true });
  video.setAttribute('playsinline', '');
  const nameEl = el('div', { className: 'name' });
  const subEl = el('span', { className: 'sub' });
  const stateEl = el('span', { className: 'state' });
  const retry = el('button', { className: 'btn tonal small retry', type: 'button', textContent: t.retry, hidden: true });
  const remove = iconButton('person_remove', t.remove, { className: 'remove', hidden: true });
  const actions = el('div', { className: 'tile-actions' }, retry, remove);
  const root = el('div', { className: 'tile' }, avatarWrap, video, el('div', { className: 'label' }, nameEl, el('div', { className: 'meta' }, subEl, stateEl)), actions);
  const syncRatio = () => {
    if (!video.videoWidth || !video.videoHeight) return;
    root.style.setProperty('--ar', `${video.videoWidth} / ${video.videoHeight}`);
    root.dataset.shape = video.videoWidth >= video.videoHeight ? 'landscape' : 'portrait';
  };
  video.onloadedmetadata = syncRatio;
  video.onresize = syncRatio;
  video.onclick = () => {
    if (!root.classList.contains('stage-video')) root.classList.toggle('fullscreen');
  };
  let audio: HTMLAudioElement | null = null;
  if (!isLocal) {
    audio = el('audio', { autoplay: true });
    audio.setAttribute('playsinline', '');
    root.append(audio);
  }
  const parts: TileParts = { root, avatar, video, audio, nameEl, subEl, stateEl, micBadge, actions, retry, remove, meter: null, stream: null };
  setTileName(parts, name, [], undefined);
  return parts;
}

function setTileVideo(p: TileParts, on: boolean) {
  p.video.hidden = !on;
  p.root.classList.toggle('has-video', on);
  if (!on) p.root.classList.remove('fullscreen');
}

/** Name on one line; role chips ("You", "Host", …) on the line below. */
function setTileName(p: TileParts, name: string, chips: string[], profile?: Profile) {
  p.nameEl.textContent = name;
  p.nameEl.title = name;
  delete p.nameEl.dataset.verified;
  p.subEl.replaceChildren(...chips.map((c) => el('span', { className: 'chip assist', textContent: c })));
  if (profile?.verified) markVerified(p.nameEl, profile);
  const iconUrl = profile?.verified ? profile.iconUrl : undefined;
  const current = p.avatar.querySelector('img')?.getAttribute('src') ?? undefined;
  if (iconUrl && iconUrl !== current) p.avatar.replaceChildren(avatarImg(iconUrl));
  else if (!iconUrl) p.avatar.textContent = (Array.from(name)[0] ?? '?').toUpperCase();
}

/**
 * Marks a name whose account proof we checked ourselves. Nothing extra is
 * shown (anyone can make an account in seconds, so a ✓ or an npub would tell
 * nothing); the account (full npub or Bluesky handle) is only in the tooltip.
 */
function markVerified(e: HTMLElement, p: Profile) {
  e.dataset.verified = p.source ?? '';
  e.title = t.verifiedTitle(p.source === 'bluesky' ? 'Bluesky' : 'Nostr', p.handle ?? '');
}

/**
 * An account icon: https only (checked when verifying), no referrer, size
 * fixed by CSS. Loading it shows our IP to the image host (documented).
 */
function avatarImg(url: string): HTMLImageElement {
  const img = el('img', { src: url, alt: '', className: 'avatar-img', referrerPolicy: 'no-referrer', loading: 'lazy', decoding: 'async' });
  img.setAttribute('referrerpolicy', 'no-referrer');
  img.onerror = () => img.remove();
  return img;
}

function roleLabel(role: Role): string {
  return role === 'host' ? t.host : role === 'speaker' ? t.speaker : '';
}

/** A small count badge on an icon button (raised hands). */
function setBadge(button: HTMLElement, n: number) {
  let b = button.querySelector<HTMLElement>('.count-badge');
  if (!b) {
    b = el('span', { className: 'count-badge' });
    b.setAttribute('aria-hidden', 'true');
    button.append(b);
  }
  b.hidden = n === 0;
  b.textContent = n > 99 ? '99+' : String(n);
}

/**
 * The room is exactly the visible area: on iOS the keyboard shrinks the
 * visual viewport but not `100dvh`, so follow `visualViewport` (height and
 * the offset iOS scrolls the page by) to keep the chat input above the keyboard.
 */
let viewportHooked = false;
function fitVisualViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const fit = () => {
    if (!app.classList.contains('room-view')) {
      app.style.removeProperty('--room-h');
      return;
    }
    app.style.setProperty('--room-h', `${Math.round(vv.height)}px`);
    if (vv.offsetTop > 0 || scrollY > 0) scrollTo(0, 0);
  };
  if (!viewportHooked) {
    viewportHooked = true;
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
  }
  fit();
}

/**
 * A peer room (from a waiting room): everyone is equal. Voice rooms are a full
 * WebRTC mesh (everyone may talk), text rooms are chat only. There is no
 * host, stage, raised hand, host control or tip. The hidden coordinator (the
 * lowest call pubkey among the members, `peerCoordinator`) lists group rooms
 * for the waiting room with the member count; when it leaves, the next lowest
 * takes over, so the room lasts until the last person leaves.
 */
async function startPeerRoom(link: RoomLinkV2, kind: RandomType) {
  stopPeek();
  // Audio playback starts from the waiting room's tap where it can; else "Tap to listen".
  const audioCtx = new AudioContext();
  void audioCtx.resume();
  const keys = await deriveRoomKeys(link.secret);
  showPeerRoom(link, kind, keys, audioCtx);
}

interface PeerTile {
  root: HTMLElement;
  avatar: HTMLElement;
  nameEl: HTMLElement;
  stateEl: HTMLElement;
  micBadge: HTMLElement;
  audio: HTMLAudioElement | null;
  meter: SpeakingMeter | null;
  stream: MediaStream | null;
}

/** A member: the round avatar (speaking ring, mic-off badge), the name, and (voice) the connection state. */
function makePeerTile(isLocal: boolean): PeerTile {
  const avatar = el('div', { className: 'avatar' });
  const micBadge = el('span', { className: 'mic-badge', hidden: true }, icon('mic_off'));
  const nameEl = el('div', { className: 'name' });
  const stateEl = el('span', { className: 'state' });
  const root = el('div', { className: 'peer-tile' }, el('div', { className: 'avatar-wrap' }, avatar, micBadge), el('div', { className: 'label' }, nameEl, stateEl));
  let audio: HTMLAudioElement | null = null;
  if (!isLocal) {
    audio = el('audio', { autoplay: true });
    audio.setAttribute('playsinline', '');
    root.append(audio);
  }
  return { root, avatar, nameEl, stateEl, micBadge, audio, meter: null, stream: null };
}

function setPeerTileName(p: PeerTile, name: string, profile?: Profile) {
  p.nameEl.textContent = name;
  p.nameEl.title = name;
  const iconUrl = profile?.verified ? profile.iconUrl : undefined;
  const current = p.avatar.querySelector('img')?.getAttribute('src') ?? undefined;
  if (iconUrl && iconUrl !== current) p.avatar.replaceChildren(avatarImg(iconUrl));
  else if (!iconUrl) p.avatar.textContent = (Array.from(name)[0] ?? '?').toUpperCase();
}

/** After leaving a random room: again (`again` route, not the room just left) or トップへ. */
function randomLeftBody(route: string, exclude: string, title: string, againLabel = t.randomAgain): HTMLElement {
  const again = el('button', { className: 'start-pill', id: 'random-again', type: 'button' }, icon('shuffle'), el('span', { textContent: againLabel }));
  again.onclick = () => openRandom(route, exclude);
  const top = el('button', { className: 'secondary-join', id: 'random-top', type: 'button' }, el('span', { textContent: t.randomToTop }));
  top.onclick = goTop;
  return el('section', { className: 'leave-body' }, el('h1', { className: 'hero-title', textContent: title }), el('div', { className: 'cta-stack' }, again, top));
}

function showPeerRoom(link: RoomLinkV2, kind: RandomType, keys: RoomKeys, audioCtx: AudioContext) {
  app.replaceChildren();
  app.className = 'room-view peer-room';
  app.dataset.kind = kind;
  const voice = hasVoice(kind);
  const oneOnOne = ROOM_CAP[kind] === 2;
  setInRoom(true);
  updateSnackbar.hide();
  const wakeLock = new ScreenWakeLock();
  wakeLock.acquire();
  const name = localStorage.getItem(NAME_KEY)?.trim() || t.defaultGuestName;
  const roomFragment = '#' + formatRoomFragment(link);
  roomLaunchHandler = (fragment) => {
    if (fragment === roomFragment) return;
    launchSnackbar.show(t.otherRoomLink, t.otherRoomJoin, async () => {
      launchSnackbar.hide();
      if (await confirmDialog(t.leaveHomeTitle, t.leaveHomeBody, t.leave)) {
        exitRoom();
        openRoomFragment(fragment);
      }
    });
  };

  const heading = el('h1', { id: 'room-title', textContent: randomKindTitle(kind) });
  document.title = `${randomKindTitle(kind)} · ${t.title}`;
  const countLine = el('span', { className: 'pill-room-sub', id: 'peer-count' });
  const toast = el('div', { className: 'snackbar', id: 'toast', role: 'status', hidden: true });
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  function showToast(text: string, error = false) {
    toast.textContent = text;
    toast.classList.toggle('error', error);
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast.hidden = true), 3000);
  }

  // Members: tiles (voice) or a strip (text); 1on1 shows the two big.
  const members = el('div', { className: voice ? 'peer-grid' : 'peer-strip', id: 'peer-members' });
  if (oneOnOne) members.dataset.one = 'true';
  const alone = el('p', { className: 'body-medium peer-alone', id: 'peer-alone', textContent: t.randomAlone, hidden: true });
  alone.setAttribute('role', 'status');
  const tapListen = el('button', { className: 'btn filled', id: 'tap-listen', type: 'button', textContent: t.tapListen, hidden: true });

  // Chat (the same ids as a broadcast room: #chat-log, #chat-input, #chat-send).
  const chatLog = el('ol', { className: 'chat-log', id: 'chat-log' });
  chatLog.dataset.empty = voice ? t.chatNote : t.randomTextChatNote;
  chatLog.setAttribute('aria-live', 'polite');
  const chatInput = el('input', { id: 'chat-input', placeholder: t.chatPlaceholder, maxLength: MAX_CHAT_LENGTH, autocomplete: 'off' });
  chatInput.setAttribute('aria-label', t.chatPlaceholder);
  const chatSend = iconButton('send', t.send, { id: 'chat-send', className: 'filled' });
  chatSend.type = 'submit';
  const chatHint = el('p', { className: 'body-small muted', id: 'chat-hint', hidden: true });
  const chatForm = el('form', { className: 'chat-form' }, chatInput, chatSend);
  const chatSection = el('section', { className: 'chat', id: 'chat' }, el('div', { className: 'chat-log-wrap' }, chatLog), chatHint, chatForm);
  chatSection.setAttribute('aria-label', t.chat);
  const scrollChat = () => requestAnimationFrame(() => (chatLog.scrollTop = chatLog.scrollHeight));
  function appendChatLine(li: HTMLLIElement) {
    chatLog.append(li);
    while (chatLog.children.length > 200) chatLog.firstElementChild!.remove();
    scrollChat();
  }
  function addChat(m: ChatMessage) {
    const who = el('span', { className: 'chat-name', textContent: m.mine ? `${m.name} (${t.you})` : m.name });
    const li = el('li', {}, who, el('span', { className: 'chat-text', textContent: m.text }));
    li.dataset.from = m.from;
    if (m.mine) li.className = 'mine';
    appendChatLine(li);
  }
  const addSystemLine = (text: string) => appendChatLine(el('li', { className: 'system', textContent: text }));

  // Controls: mic (voice), 次の人へ, 退出. No hand, no camera, no tips.
  const mute = iconButton('mic_off', t.micOn, { id: 'mute', className: 'fab muted', hidden: !voice });
  const next = el('button', { className: 'btn tonal peer-next', id: 'peer-next', type: 'button' }, icon('shuffle'), el('span', { textContent: t.randomNext }));
  const leave = iconButton('call_end', t.leave, { id: 'leave', className: 'danger' });

  app.append(
    el(
      'header',
      { className: 'room-bar' },
      el(
        'div',
        { className: 'host-pill' },
        logoButton(t.home, async () => {
          if (await confirmDialog(t.leaveHomeTitle, t.leaveHomeBody, t.leave)) {
            exitRoom();
            goTop();
          }
        }),
        el('div', { className: 'host-meta' }, heading, countLine),
      ),
    ),
    el('section', { className: 'stage peer-stage', id: 'stage' }, el('div', { className: 'stage-top' }, tapListen, alone), members),
    chatSection,
    el('nav', { className: 'controls', id: 'controls' }, mute, next, leave),
    toast,
  );
  fitVisualViewport();

  // Voice: we start muted on a silent track (already on every mesh link); the mic is asked for at the first unmute.
  let localStream: MediaStream | null = voice ? silentStream(audioCtx) : null;
  let micReady = false;
  let muted = true;
  const local = makePeerTile(true);
  local.root.id = 'local-tile';
  local.root.dataset.local = 'true';
  setPeerTileName(local, `${name} (${t.you})`);
  members.append(local.root);
  const remote = new Map<string, PeerTile>();
  const names = new Map<string, string>();
  /** those already here when we arrive are not announced as joining */
  const enteredAt = Date.now();
  sessionStorage.setItem(PEER_ROOM_KEY_PREFIX + roomFragment, kind);

  // Listing (group rooms): published by us while we are the coordinator.
  let announcer: RandomRoomAnnouncer | null = null;
  let relaysOpen = 0;
  let leftRoom = false;
  /** We decide about the listing only after the members' hellos had time to arrive (else every newcomer would think it is alone, hence the coordinator). */
  const PEER_SETTLE_MS = 3_000;
  function coordinate(memberKeys: string[]) {
    if (leftRoom || !isListedType(kind) || Date.now() - enteredAt < PEER_SETTLE_MS) return;
    const coordinator = peerCoordinator(memberKeys);
    app.dataset.coordinator = String(coordinator === call.pubkey);
    if (coordinator === call.pubkey) {
      announcer ??= new RandomRoomAnnouncer({ roomTag: keys.tag, type: kind, count: memberKeys.length, url: location.origin + '/' + roomFragment }, secretKey, (ev) => void call.publishEvent(ev));
      announcer.setCount(memberKeys.length);
      if (relaysOpen > 0 && !announcer.started) announcer.start();
    } else if (announcer) {
      // Someone lower is here now: they list the room; our version goes.
      announcer.end();
      announcer = null;
    }
  }

  function render(peers: PeerView[]) {
    if (leftRoom) return;
    const seen = new Set<string>();
    for (const p of peers) {
      if (p.placeholder) continue;
      seen.add(p.pubkey);
      let tile = remote.get(p.pubkey);
      if (!tile) {
        tile = makePeerTile(false);
        tile.root.dataset.pubkey = p.pubkey;
        remote.set(p.pubkey, tile);
        members.append(tile.root);
      }
      const shown = p.profile.name;
      if (!names.has(p.pubkey) && Date.now() - enteredAt > 5_000) addSystemLine(t.joined(shown));
      names.set(p.pubkey, shown);
      setPeerTileName(tile, shown, p.profile);
      tile.micBadge.hidden = !voice || p.muted !== true;
      tile.root.dataset.muted = String(voice && p.muted === true);
      tile.root.dataset.state = voice ? p.state : 'connected';
      tile.stateEl.textContent = !voice || p.state === 'connected' ? '' : p.state === 'failed' ? t.noPath(shown) : t.connecting;
      const stream = voice && p.link === 'mesh' ? p.stream : null;
      if (stream !== tile.stream) {
        tile.stream = stream;
        tile.meter?.stop();
        tile.meter = stream ? new SpeakingMeter(audioCtx, stream) : null;
        if (tile.audio) {
          tile.audio.srcObject = stream;
          if (stream) tile.audio.play().catch(() => (tapListen.hidden = false));
        }
      }
      if (tile.meter && stream) tile.meter.refresh();
    }
    for (const [pk, tile] of remote) {
      if (seen.has(pk)) continue;
      tile.meter?.stop();
      tile.root.remove();
      remote.delete(pk);
      addSystemLine(t.peerLeft(names.get(pk) ?? t.defaultGuestName));
      names.delete(pk);
    }
    const n = 1 + remote.size;
    members.dataset.count = String(n);
    countLine.textContent = t.randomPeopleCount(n);
    countLine.dataset.count = String(n);
    alone.hidden = remote.size > 0;
    next.classList.toggle('filled', remote.size === 0);
    next.classList.toggle('tonal', remote.size > 0);
    coordinate([call.pubkey, ...seen]);
  }

  const secretKey = generateSecretKey();
  const call = new Call(
    {
      keys,
      link,
      secretKey,
      profile: { name },
      role: 'listener',
      mode: 'named-everyone',
      roomName: '',
      relays: loadRelays(),
      localStream,
      audioCtx,
      iceServers: loadIceServers(),
      connectTimeouts: parseConnectTimeouts(localStorage.getItem(TIMEOUTS_KEY)),
      media: voice,
      peer: true,
    },
    {
      onPeersChanged: render,
      onRelayStatus: (list) => {
        const open = list.filter((r) => r.status === 'open').length;
        if (open > relaysOpen && announcer) {
          if (announcer.started) announcer.resend();
          else announcer.start();
        }
        relaysOpen = open;
      },
      onChat: addChat,
    },
  );
  (window as any).__nostrCall = call; // for the E2E test and debugging

  function renderMute() {
    setIcon(mute, muted ? 'mic_off' : 'mic');
    setLabel(mute, muted ? t.micOn : t.micOff);
    mute.classList.toggle('muted', muted);
    mute.dataset.muted = String(muted);
    local.micBadge.hidden = !voice || !muted;
    local.root.dataset.muted = String(voice && muted);
  }
  renderMute();
  mute.onclick = async () => {
    if (muted && !micReady) {
      mute.disabled = true;
      try {
        void audioCtx.resume();
        const mic = (await getMic()).getAudioTracks()[0];
        call.setMicTrack(mic);
        local.meter?.stop();
        local.meter = localStream ? new SpeakingMeter(audioCtx, localStream) : null;
        micReady = true;
      } catch {
        showToast(t.micError, true);
        return;
      } finally {
        mute.disabled = false;
      }
    }
    muted = !muted;
    call.setMuted(muted);
    renderMute();
  };
  tapListen.onclick = () => {
    void audioCtx.resume();
    for (const tile of remote.values()) tile.audio?.play().catch(() => {});
    tapListen.hidden = true;
  };
  chatForm.onsubmit = (e) => {
    e.preventDefault();
    if (!chatInput.value.trim()) return;
    if (call.sendChat(chatInput.value)) {
      chatInput.value = '';
      chatHint.hidden = true;
    } else {
      chatHint.textContent = t.chatTooFast;
      chatHint.hidden = false;
    }
  };

  const speakingLoop = setInterval(() => {
    local.root.classList.toggle('speaking', !!local.meter?.isSpeaking() && !muted);
    for (const tile of remote.values()) tile.root.classList.toggle('speaking', !!tile.meter?.isSpeaking());
  }, 100);

  function doLeave() {
    if (leftRoom) return;
    leftRoom = true;
    announcer?.end();
    announcer = null;
    wakeLock.release();
    call.leave();
    clearInterval(speakingLoop);
    if (toastTimer) clearTimeout(toastTimer);
    local.meter?.stop();
    for (const tile of remote.values()) tile.meter?.stop();
    for (const tr of localStream?.getTracks() ?? []) tr.stop();
    localStream = null;
    void audioCtx.close();
  }
  function exitRoom() {
    doLeave();
    removeEventListener('pagehide', doLeave);
    sessionStorage.removeItem(PEER_ROOM_KEY_PREFIX + roomFragment);
    history.replaceState(null, '', location.pathname + location.search);
    document.title = t.title;
    delete app.dataset.kind;
    delete app.dataset.coordinator;
    roomLaunchHandler = null;
    launchSnackbar.hide();
    setInRoom(false);
  }
  next.onclick = () => {
    exitRoom();
    openRandom(randomKindRoute(kind), keys.tag);
  };
  leave.onclick = () => {
    exitRoom();
    app.className = 'page-view left-view';
    const settings = settingsSheet();
    const { bar, col } = pageShell(settings);
    col.append(randomLeftBody(randomKindRoute(kind), keys.tag, t.randomLeft, t.randomNext), domainFooter());
    app.replaceChildren(bar, col, settings.root);
  };
  addEventListener('pagehide', doLeave);
  render([]);
  setTimeout(() => render(call.peerViews()), PEER_SETTLE_MS + 50);
}

function showCall(s: CallSetup) {
  app.replaceChildren();
  app.className = 'room-view';
  // No update prompt or reload while in the room; the screen stays on.
  setInRoom(true);
  updateSnackbar.hide();
  const wakeLock = new ScreenWakeLock();
  wakeLock.acquire();
  roomLaunchHandler = (fragment) => {
    if (fragment === '#' + formatRoomFragment(s.link)) return;
    launchSnackbar.show(t.otherRoomLink, t.otherRoomJoin, async () => {
      launchSnackbar.hide();
      if (await confirmDialog(t.leaveHomeTitle, t.leaveHomeBody, t.leave)) {
        exitRoom();
        openRoomFragment(fragment);
      }
    });
  };
  const isHost = s.role === 'host';
  const heading = el('h1', { id: 'room-title' });
  let roomName = s.roomName;
  setRoomTitle(heading, roomName);
  const tiles = el('div', { className: 'tiles', id: 'tiles' });
  /** persistent warnings (weak uplink, too many on stage, no path) as small chips */
  const notices = el('div', { className: 'notices', id: 'notices' });
  const toast = el('div', { className: 'snackbar', id: 'toast', role: 'status', hidden: true });
  const relayLine = el('p', { className: 'body-small muted', id: 'relays' });
  const status = el('span', { className: 'chip static status', id: 'status', textContent: isHost ? '' : t.hostAway, hidden: isHost });
  const listenerCount = el('button', { className: 'chip count', id: 'listener-count', type: 'button' }, icon('group'), el('span', { textContent: '0' }));
  const liveDot = el('span', { className: 'mini-live-dot' });
  liveDot.setAttribute('aria-hidden', 'true');
  const liveLine = el('span', { className: 'pill-room-sub', id: 'room-live' }, liveDot, el('span', { textContent: t.live }));
  const setListenerCount = (n: number) => {
    listenerCount.lastElementChild!.textContent = String(n);
    setLabel(listenerCount, t.listening(n));
  };
  setListenerCount(0);
  const setStatus = (text: string) => {
    status.textContent = text;
    status.hidden = !text;
  };
  /** who is listening, as far as the room mode lets us know */
  const audienceLine = el('p', { className: 'body-small', id: 'audience', hidden: true });
  let roomMode = s.mode;
  let modeBox = modeInfo(roomMode);
  const modeButton = iconButton(modeIcon(roomMode), t.modeDetails(modeBadge(roomMode)), { id: 'mode-button' });
  const uploadLine = el('p', { className: 'body-small muted', id: 'upload', hidden: true });
  const identityLine = el('p', { className: 'body-small', id: 'identity-line', hidden: !s.login });
  const inviteUrl = location.href;
  const copy = iconButton('share', t.copyLink, { id: 'copy', hidden: !isHost });
  const copyText = el('button', { className: 'btn tonal', id: 'copy-text', type: 'button', hidden: !isHost }, icon('share'), t.copyLink);
  const share = async () => {
    try {
      if (navigator.share && /Mobi|Android|iPhone|iPad/.test(navigator.userAgent)) {
        await navigator.share({ title: t.title, url: inviteUrl });
      } else {
        await navigator.clipboard.writeText(inviteUrl);
        showToast(t.copied);
      }
    } catch {
      /* user cancelled */
    }
  };
  copy.onclick = share;
  copyText.onclick = share;
  const tapListen = el('button', { className: 'btn filled', id: 'tap-listen', type: 'button', textContent: t.tapListen, hidden: true });
  // Not the host: no host hello for a while, or the host left → "ended or not started yet".
  const backToTop = el('button', { className: 'btn filled', id: 'back-to-top', type: 'button', textContent: t.backToTop });
  const keepWaiting = el('button', { className: 'btn text', id: 'keep-waiting', type: 'button', textContent: t.keepWaiting });
  const hostEnded = el(
    'div',
    { className: 'host-ended', id: 'host-ended', hidden: true },
    el('p', { className: 'body-medium', id: 'host-ended-text', textContent: t.hostEnded }),
    el('div', { className: 'row' }, keepWaiting, backToTop),
  );
  hostEnded.setAttribute('role', 'status');

  // The host's mixed feed (listeners only).
  const feedAudio = el('audio', { id: 'feed-audio', autoplay: true });
  feedAudio.setAttribute('playsinline', '');

  // The room background (from the host; verified before it is shown).
  const bgLayer = el('div', { className: 'room-bg', id: 'room-bg', hidden: true });
  bgLayer.setAttribute('aria-hidden', 'true');
  const hostBackground: HostBackground = isHost ? startBackground : noHostBackground();
  startBackground = noHostBackground();

  // Public room (host): listed while live; 非公開にする takes it off the list (ended + deletion) and keeps the room going.
  let announcer: LiveAnnouncer | null = null;
  const visibilityLine = el('p', { className: 'body-small', id: 'room-visibility', hidden: !isHost });
  const makePrivate = el('button', { className: 'btn tonal', id: 'make-private', type: 'button', hidden: true }, icon('lock'), t.makePrivate);
  const renderVisibility = () => {
    const listed = announcer !== null;
    visibilityLine.textContent = listed ? t.roomPublic : t.roomPrivate;
    visibilityLine.dataset.visibility = listed ? 'public' : 'private';
    makePrivate.hidden = !listed;
  };
  makePrivate.onclick = async () => {
    if (!announcer || !(await confirmDialog(t.makePrivateTitle, t.makePrivateBody, t.makePrivate))) return;
    announcer.end();
    announcer = null;
    saveHostSession(s.link, s.secretKey, s.mode, roomName, false);
    renderVisibility();
  };

  // Info sheet: everything long lives here.
  const infoSheet = makeSheet(
    'info-sheet',
    t.info,
    el('p', { className: 'body-medium', textContent: t.shareHint, hidden: !isHost }),
    copyText,
    visibilityLine,
    makePrivate,
    modeBox,
    identityLine,
    audienceLine,
    uploadLine,
    el('p', { className: 'body-small muted', id: 'chat-note', textContent: t.chatNote }),
    relayLine,
    el('div', { className: 'settings-row' }, el('span', { textContent: t.theme }), themeButton()),
    sourceLink(),
  );
  const infoBtn = iconButton('info', t.info, { id: 'info-button' });
  infoBtn.onclick = () => infoSheet.open();
  // Background (host only): an image button in the controls opens a sheet; changes show behind it at once and go out in the next hello.
  const bgSheet = isHost ? backgroundSheet(hostBackground, (img) => call.setBackground(img), (msg) => showToast(msg, true), false) : null;
  const bgButton = iconButton('image', t.bgButton, { id: 'bg-button', hidden: !isHost });
  bgButton.onclick = () => bgSheet?.open();
  modeButton.onclick = () => infoSheet.open();
  listenerCount.onclick = () => infoSheet.open();

  // Raised hands (host only): a hand icon with a count, opening a sheet.
  const handsList = el('ul', { className: 'hands', id: 'hands' });
  const handsSheet = makeSheet('hands-sheet', t.hands, handsList);
  const handsButton = iconButton('back_hand', t.hands, { id: 'hands-button', hidden: !isHost });
  handsButton.onclick = () => handsSheet.open();

  // Chat: inline under the stage, always visible; the log scrolls by itself (the page never does).
  const chatLog = el('ol', { className: 'chat-log', id: 'chat-log' });
  chatLog.dataset.empty = t.chatNote;
  chatLog.setAttribute('aria-live', 'polite');
  const newMessages = el('button', { className: 'btn tonal small new-messages', id: 'new-messages', type: 'button', textContent: t.newMessages, hidden: true });
  const chatInput = el('input', { id: 'chat-input', placeholder: t.chatPlaceholder, maxLength: MAX_CHAT_LENGTH, autocomplete: 'off' });
  chatInput.setAttribute('aria-label', t.chatPlaceholder);
  const chatSend = iconButton('send', t.send, { id: 'chat-send', className: 'filled' });
  chatSend.type = 'submit';
  const chatHint = el('p', { className: 'body-small muted', id: 'chat-hint', hidden: true });
  // ⚡: listeners and speakers send a tip when the host accepts them; the host opens its tip settings.
  const tipButton = iconButton('bolt', isHost ? t.tipSettingsButton : t.tipButton, { id: 'tip', className: 'tip-btn', hidden: !isHost });
  const chatForm = el('form', { className: 'chat-form' }, chatInput, tipButton, chatSend);
  const chatSection = el('section', { className: 'chat', id: 'chat' }, el('div', { className: 'chat-log-wrap' }, chatLog, newMessages), chatHint, chatForm);
  chatSection.setAttribute('aria-label', t.chat);
  /**
   * Auto-scroll: new lines scroll the log to the bottom (after the DOM
   * update) while the reader is at the bottom; once they scroll up more
   * than CHAT_STICK_PX, their position is kept and the pill says there is
   * more. Back at the bottom (or tapping the pill) it sticks again.
   */
  const CHAT_STICK_PX = 80;
  let chatStick = true;
  const chatNearBottom = () => chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight <= CHAT_STICK_PX;
  const scrollChatToBottom = () => {
    chatStick = true;
    newMessages.hidden = true;
    requestAnimationFrame(() => {
      chatLog.scrollTop = chatLog.scrollHeight;
    });
  };
  chatLog.addEventListener('scroll', () => {
    chatStick = chatNearBottom();
    if (chatStick) newMessages.hidden = true;
  });
  // The keyboard or a stage change resizes the log: stay at the bottom if we were.
  new ResizeObserver(() => {
    if (chatStick) chatLog.scrollTop = chatLog.scrollHeight;
  }).observe(chatLog);
  newMessages.onclick = scrollChatToBottom;

  /**
   * Clear view (local only, never sent): hides the whole chat section, drops
   * the scrim and fades the controls so the background shows. Entered and left
   * by the eye button, the "h" key, or a short tap (<10 px, <300 ms, no scroll,
   * no text selected) on an empty part of the chat — in clear view, anywhere in
   * the empty middle. Chat lines arriving meanwhile count on the button.
   */
  const clearViewButton = iconButton('visibility_off', t.clearView, { id: 'clear-view' });
  clearViewButton.setAttribute('aria-pressed', 'false');
  const clearViewHint = el('div', { className: 'chip clear-view-hint', id: 'clear-view-hint', role: 'status', textContent: t.clearViewHint, hidden: true });
  let clearView = false;
  let clearViewUnread = 0;
  let clearViewHintTimer: ReturnType<typeof setTimeout> | null = null;
  let clearViewFadeTimer: ReturnType<typeof setTimeout> | null = null;
  const renderClearView = () => {
    app.classList.toggle('clear-view', clearView);
    chatSection.inert = clearView;
    clearViewButton.setAttribute('aria-pressed', String(clearView));
    setIcon(clearViewButton, clearView ? 'visibility' : 'visibility_off');
    setLabel(clearViewButton, !clearView ? t.clearView : clearViewUnread ? t.showCommentsUnread(clearViewUnread) : t.showComments);
    setBadge(clearViewButton, clearView ? clearViewUnread : 0);
  };
  const setClearView = (on: boolean) => {
    if (on === clearView) return;
    // Focus never stays inside the hidden chat.
    if (on && chatSection.contains(document.activeElement)) clearViewButton.focus({ preventScroll: true });
    clearView = on;
    clearViewUnread = 0;
    if (clearViewHintTimer) clearTimeout(clearViewHintTimer);
    clearViewHint.hidden = !on;
    clearViewHintTimer = on ? setTimeout(() => (clearViewHint.hidden = true), 2000) : null;
    app.dataset.clearViewFade = '';
    if (clearViewFadeTimer) clearTimeout(clearViewFadeTimer);
    clearViewFadeTimer = setTimeout(() => delete app.dataset.clearViewFade, 300);
    renderClearView();
    if (!on && chatStick) scrollChatToBottom();
  };
  clearViewButton.onclick = () => setClearView(!clearView);
  const clearViewEvents = new AbortController();
  /** Where a tap toggles: never on a control, a message, the input, a tile or a sheet. */
  const NOT_EMPTY = 'button, a, input, textarea, select, label, form, li, .tile, .room-bar, .controls, .sheet-host, .host-ended, .notices, .snackbar';
  let tap: { id: number; x: number; y: number; at: number; scrolled: boolean } | null = null;
  const tapTarget = (target: EventTarget | null) => {
    if (!(target instanceof Element) || !app.contains(target)) return false;
    // The full-screen video counts as empty space (in clear view a tap on it brings the chat back).
    const hit = target.closest(NOT_EMPTY);
    if (hit && !(hit.classList.contains('stage-video') && !target.closest('button'))) return false;
    return clearView || chatSection.contains(target);
  };
  app.addEventListener(
    'pointerdown',
    (e) => {
      tap = e.isPrimary && e.button === 0 && tapTarget(e.target) ? { id: e.pointerId, x: e.clientX, y: e.clientY, at: e.timeStamp, scrolled: false } : null;
    },
    { signal: clearViewEvents.signal },
  );
  app.addEventListener('pointercancel', () => (tap = null), { signal: clearViewEvents.signal });
  chatLog.addEventListener('scroll', () => tap && (tap.scrolled = true), { signal: clearViewEvents.signal });
  app.addEventListener(
    'pointerup',
    (e) => {
      const down = tap;
      tap = null;
      if (!down || down.id !== e.pointerId || down.scrolled) return;
      if (Math.hypot(e.clientX - down.x, e.clientY - down.y) >= 10 || e.timeStamp - down.at >= 300) return;
      if (!tapTarget(e.target)) return;
      const sel = getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim()) return;
      setClearView(!clearView);
    },
    { signal: clearViewEvents.signal },
  );
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'h' && e.key !== 'H') return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing || openSheets.size) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('input, textarea, select, [contenteditable], .dialog-host, .crop-dialog')) return;
      if (document.querySelector('.dialog-host, .crop-dialog')) return;
      e.preventDefault();
      setClearView(!clearView);
    },
    { signal: clearViewEvents.signal },
  );

  // Controls (bottom bar).
  const hand = iconButton('back_hand', t.raiseHand, { id: 'hand', hidden: isHost });
  hand.setAttribute('aria-pressed', 'false');
  const startSpeak = el('button', { className: 'btn filled', id: 'start-speaking', type: 'button', textContent: t.startSpeaking, hidden: true });
  const stageStatus = el('span', { className: 'chip static stage-status', id: 'stage-status', hidden: true });
  const stageRetry = el('button', { className: 'btn tonal small', id: 'stage-retry', type: 'button', textContent: t.retry, hidden: true });
  const stopSpeak = iconButton('headphones', t.stopSpeaking, { id: 'stop-speaking', hidden: true });
  const mute = iconButton('mic_off', t.micOn, { id: 'mute', className: 'fab', hidden: !isHost });
  const camera = iconButton('videocam_off', t.cameraOn, { id: 'camera', hidden: !isHost });
  camera.setAttribute('aria-pressed', 'false');
  // With the camera on: flip front/back (touch devices), pick a camera, and (host) full screen or a stage tile.
  const cameraFlip = iconButton('cameraswitch', t.cameraFlip, { id: 'camera-flip', hidden: true });
  const cameraPickButton = iconButton('video_settings', t.cameraPick, { id: 'camera-pick' });
  const videoLayout = iconButton('fullscreen_exit', t.videoTile, { id: 'video-layout', hidden: true });
  videoLayout.setAttribute('aria-pressed', 'true');
  const videoTools = el('div', { className: 'video-tools', id: 'video-tools', hidden: true }, videoLayout, cameraFlip, cameraPickButton);
  const cameraList = el('div', { className: 'camera-list', id: 'camera-list', role: 'radiogroup' });
  cameraList.setAttribute('aria-label', t.cameraPick);
  const cameraSheet = makeSheet('camera-sheet', t.cameraPick, cameraList);
  const leave = iconButton('call_end', t.leave, { id: 'leave', className: 'danger' });
  const tipBody = el('div', { className: 'tip-body', id: 'tip-body' });
  const tipSheet = makeSheet('tip-sheet', isHost ? t.tipSettingsButton : t.tipTitle, tipBody);

  app.append(
    bgLayer,
    el(
      'header',
      { className: 'room-bar' },
      // The room as the design's host pill: the mark (Home), the room name, LIVE.
      el(
        'div',
        { className: 'host-pill' },
        logoButton(t.home, async () => {
          if (await confirmDialog(t.leaveHomeTitle, t.leaveHomeBody, t.leave)) {
            exitRoom();
            goTop();
          }
        }),
        el('div', { className: 'host-meta' }, heading, liveLine),
      ),
      el('div', { className: 'top-actions' }, listenerCount, modeButton, handsButton, copy, infoBtn),
    ),
    el(
      'section',
      { className: 'stage', id: 'stage' },
      el(
        'div',
        { className: 'stage-top' },
        status,
        stageStatus,
        stageRetry,
        tapListen,
        notices,
        hostEnded,
      ),
      tiles,
    ),
    chatSection,
    clearViewHint,
    videoTools,
    feedAudio,
    el('nav', { className: 'controls', id: 'controls' }, clearViewButton, hand, stopSpeak, startSpeak, bgButton, camera, mute, leave),
    toast,
    infoSheet.root,
    handsSheet.root,
    cameraSheet.root,
    tipSheet.root,
    ...(bgSheet ? [bgSheet.root] : []),
  );
  fitVisualViewport();

  let localStream = s.localStream;
  const local = makeTile(s.name, true);
  local.root.dataset.state = 'connected';
  local.root.hidden = !isHost;
  local.root.id = 'local-tile';
  // Approved, not started yet: our own pending tile with its own Start speaking button.
  const tileStart = el('button', { className: 'btn filled pulse tile-start', id: 'tile-start-speaking', type: 'button', textContent: t.startSpeaking, hidden: true });
  tileStart.onclick = () => startSpeak.click();
  local.actions.append(tileStart);
  if (localStream) local.meter = new SpeakingMeter(s.audioCtx, localStream);
  tiles.append(local.root);

  const remote = new Map<string, TileParts>();
  /** listeners: who the host says is speaking */
  let speakingFromHost = new Set<string>();
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  function showToast(text: string, error = false) {
    toast.textContent = text;
    toast.classList.toggle('error', error);
    toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast.hidden = true), 5000);
  }

  /**
   * The host's video in the full-screen layout (the host chose it and its
   * video is here): the host's own tile, or the host's tile on the mesh or the
   * listener feed. null = the normal stage.
   */
  function stageVideoTile(): TileParts | null {
    if (call.selfView().hostVideo !== 'full') return null;
    const tile = isHost ? local : [...remote.values()].find((p) => p.root.dataset.role === 'host');
    return tile && !tile.root.hidden && tile.root.classList.contains('has-video') ? tile : null;
  }
  /**
   * Lays out the stage: how many members are shown and how many have video.
   * In the full-screen layout the host's video fills the room behind
   * everything; the others are counted (and shown) as small tiles over it.
   */
  function layoutStage() {
    const full = stageVideoTile();
    for (const c of tiles.children) c.classList.toggle('stage-video', c === full?.root);
    app.classList.toggle('video-full', !!full);
    if (full) full.root.classList.remove('fullscreen');
    const shown = [...tiles.children].filter((c) => !(c as HTMLElement).hidden && c !== full?.root);
    tiles.dataset.count = String(shown.length);
    tiles.dataset.videos = String(shown.filter((c) => c.classList.contains('has-video')).length);
  }
  /** Everyone starts muted. The host has a silent placeholder until the first unmute asks for the mic. */
  let muted = true;
  let hostMicReady = false;
  let camTrack: MediaStreamTrack | null = null;

  const timeouts = parseConnectTimeouts(localStorage.getItem(TIMEOUTS_KEY));
  /** room relays open now (the listing is sent again when this grows) */
  let relaysOpen = 0;
  /**
   * Not the host: show "ended or not started yet" after `hostGoneMs` without
   * the host since joining (or since Keep waiting), and at once when a host we
   * had leaves (bye or hello timeout). The host showing up clears it.
   */
  let hostWasHere = false;
  let hostGoneTimer: ReturnType<typeof setTimeout> | null = null;
  const setHostEnded = (on: boolean) => {
    hostEnded.hidden = !on;
    if (on) status.hidden = tapListen.hidden = true;
    else if (status.textContent) status.hidden = false;
  };
  const armHostGone = () => {
    if (hostGoneTimer) clearTimeout(hostGoneTimer);
    hostGoneTimer = setTimeout(() => setHostEnded(true), timeouts.hostGoneMs);
  };
  function trackHost(here: boolean) {
    if (here) {
      if (hostGoneTimer) clearTimeout(hostGoneTimer);
      hostGoneTimer = null;
      if (!hostEnded.hidden) setHostEnded(false);
    } else if (hostWasHere) {
      if (hostGoneTimer) clearTimeout(hostGoneTimer);
      hostGoneTimer = null;
      setHostEnded(true);
    } else if (!hostGoneTimer && hostEnded.hidden) {
      armHostGone();
    }
    if (!hostEnded.hidden) status.hidden = true;
    hostWasHere = here;
  }
  const call = new Call(
    {
      keys: s.keys,
      link: s.link,
      hostPubkey: s.hostPubkey,
      secretKey: s.secretKey,
      profile: { name: s.name },
      role: s.role,
      mode: s.mode,
      roomName: s.roomName,
      anonymousLabel: t.anonymousLabel,
      listenerLabel: t.listenerLabel,
      relays: loadRelays(),
      localStream,
      audioCtx: s.audioCtx,
      iceServers: loadIceServers(),
      connectTimeouts: timeouts,
    },
    {
      onPeersChanged: render,
      onRelayStatus: (list: { url: string; status: RelayStatus }[]) => {
        // The listing goes out once a relay is open, and again to each relay that opens later (same signed event).
        const open = list.filter((r) => r.status === 'open').length;
        if (open > relaysOpen && announcer) {
          if (announcer.live) announcer.resend();
          else announcer.start();
        }
        relaysOpen = open;
        relayLine.textContent = t.relayStatus(list.filter((r) => r.status === 'open').length, list.length);
        relayLine.title = list.map((r) => `${r.url}: ${r.status}`).join('\n');
      },
      onSelfChanged: renderSelf,
      onChat: addChat,
      onHands: renderHands,
      onSpeaking: (pks) => (speakingFromHost = new Set(pks)),
      onJoined: (name) => addSystemLine(t.joined(name)),
      onVerified: (pk, profile) => onVerified(pk, profile),
      onRevealed: () => void attachIdentity(),
      onBackground: (img) => setRoomBackground(bgLayer, img),
      onTipTarget: (target) => onTipTarget(target),
      onTip: (tip) => addTipLine(tip),
      onFeedStats: (st) => {
        uploadLine.hidden = st.connected === 0;
        uploadLine.textContent = t.upload(st.uploadKbps, st.connected);
        weak = st.weak;
        renderBanners();
      },
    },
  );
  (window as any).__nostrCall = call; // for the E2E test and debugging
  if (s.listing && s.link.v === 2) {
    announcer = new LiveAnnouncer(
      { roomTag: s.keys.tag, roomName, mode: s.mode, startedAt: s.listing.startedAt, url: location.origin + '/#' + formatRoomFragment(s.link) },
      s.secretKey,
      (ev) => void call.publishEvent(ev),
    );
    if (relaysOpen > 0) announcer.start();
  }
  renderVisibility();
  if (hostBackground.image) call.setBackground(hostBackground.image);

  // Linked account: build this room's proof. Nostr signs at once (nothing is
  // published); Bluesky writes its record only when our name may go out (in
  // an anonymous room: the first chat or raised hand).
  let identityStarted = false;
  let blueskyRkey: string | null = null;
  async function attachIdentity() {
    const login = s.login;
    if (!login || identityStarted || leftRoom) return;
    if (login.method === 'bluesky' && !call.identityWanted()) return;
    identityStarted = true;
    try {
      const roomHash = await roomTagHash(s.keys.key);
      let proof: IdentityProof;
      if (login.method === 'bluesky') {
        const acct = await blueskyAccount(login);
        void cleanupExpiredBindings(acct);
        const r = await makeBlueskyProof(acct, login.handle, s.keys.key, call.pubkey, roomHash);
        proof = r.proof;
        blueskyRkey = r.rkey;
        if (leftRoom) return void removeBlueskyRecord();
      } else {
        proof = await makeNostrProof(login, call.pubkey, roomHash);
      }
      call.setIdentity(proof);
      identityLine.textContent = t.loggedInAs(loginLabel(login));
      identityLine.dataset.state = 'attached';
    } catch (e) {
      console.warn('identity', e);
      identityLine.textContent = t.identityFailed;
      identityLine.dataset.state = 'failed';
    }
  }
  /** Best effort: delete our Bluesky binding record when we leave. */
  function removeBlueskyRecord() {
    const login = s.login;
    const rkey = blueskyRkey;
    blueskyRkey = null;
    if (!rkey || login?.method !== 'bluesky') return;
    void blueskyAccount(login)
      .then((a) => a.deleteRecord(BLUESKY_BINDING_COLLECTION, rkey))
      .catch(() => {});
  }
  let leftRoom = false;
  if (s.login) identityLine.textContent = t.loggedInAs(loginLabel(s.login));
  void attachIdentity();

  let weak = false;
  let failed: string[] = [];
  let stageCount = 1;
  /** Persistent warnings as small chips over the stage; the full text is the chip's label and tooltip. */
  function renderBanners() {
    const chip = (text: string, error: boolean, id?: string) => {
      const c = el('div', { className: `notice${error ? ' error' : ''}`, textContent: text, title: text });
      c.setAttribute('role', error ? 'alert' : 'status');
      if (id) c.id = id;
      return c;
    };
    const next: HTMLElement[] = [];
    if (stageCount > MAX_COMFORTABLE) next.push(chip(t.tooMany(stageCount), false));
    if (weak) next.push(chip(t.weakUplink, false, 'weak-uplink'));
    for (const n of failed) next.push(chip(t.noPath(n), true));
    // Unchanged: leave the DOM alone so screen readers do not repeat it.
    if (next.map((n) => n.textContent).join('\n') !== [...notices.children].map((n) => n.textContent).join('\n')) notices.replaceChildren(...next);
  }

  let lastRole: Role = s.role;
  function renderSelf(self: SelfView) {
    const speaking = self.role !== 'listener';
    if (lastRole === 'speaker' && self.role === 'listener') {
      // Revoked by the host (or we stepped down): stop the mic and camera.
      stopLocalMedia();
      if (!stepping) showToast(t.revoked);
    }
    if (self.approved && !approvedShown) showToast(t.canSpeak);
    approvedShown = self.approved;
    stepping = false;
    lastRole = self.role;
    if (self.roomName !== roomName) {
      // The host's signed hello wins over the name in a v1 link (and is the only source for v2).
      roomName = self.roomName;
      setRoomTitle(heading, roomName);
    }
    if (self.mode !== roomMode) {
      // v1: the host's hello says a stricter mode than the link; v2: the hello sets the mode.
      roomMode = self.mode;
      const next = modeInfo(roomMode);
      modeBox.replaceWith(next);
      modeBox = next;
      setIcon(modeButton, modeIcon(roomMode));
      setLabel(modeButton, t.modeDetails(modeBadge(roomMode)));
      // v2 joined before the host's hello: the mode was `anonymous` until now; a named room wants the proof.
      void attachIdentity();
    }
    hand.hidden = isHost || speaking || self.approved;
    setLabel(hand, self.handRaised ? t.lowerHand : t.raiseHand);
    hand.setAttribute('aria-pressed', String(self.handRaised));
    hand.classList.toggle('on', self.handRaised);
    // Start speaking → "Connecting…" (spinner) → "You're on stage", or "Having trouble connecting" + Retry.
    const connecting = self.stage === 'connecting' || startingMic;
    startSpeak.hidden = !(self.approved || connecting);
    startSpeak.disabled = connecting;
    startSpeak.classList.toggle('busy', connecting);
    startSpeak.textContent = connecting ? t.stageConnecting : t.startSpeaking;
    // Approved and waiting for us: make the button hard to miss.
    const pending = self.approved && !connecting;
    startSpeak.classList.toggle('pulse', pending);
    tileStart.hidden = !pending;
    stageStatus.hidden = !(self.stage === 'live' || self.stage === 'trouble');
    stageStatus.dataset.stage = self.stage;
    stageStatus.textContent = self.stage === 'live' ? t.stageLive : self.stage === 'trouble' ? t.stageTrouble : '';
    stageRetry.hidden = self.stage !== 'trouble';
    stopSpeak.hidden = self.role !== 'speaker';
    mute.hidden = !speaking;
    camera.hidden = !speaking;
    renderCamera();
    local.root.hidden = !(speaking || self.approved || connecting);
    renderMute();
    // Our own tile: approved → "Tap Start speaking", then Connecting… (spinner), then on stage.
    const localState = isHost ? 'connected' : connecting ? 'connecting' : self.stage === 'trouble' ? 'failed' : speaking ? 'connected' : 'invited';
    local.root.dataset.state = localState;
    local.root.dataset.role = self.role;
    local.stateEl.textContent =
      localState === 'connecting' ? t.connecting : localState === 'failed' ? t.stageTrouble : localState === 'invited' ? t.tapToGoOnStage : '';
    const mine = call.selfProfile({ name: s.name });
    setTileName(local, mine.name, speaking ? [t.you, roleLabel(self.role)] : [t.you], mine);
    if (!isHost) setListenerCount(self.listenerCount);
    if (!isHost && self.handRaised) setStatus(t.handRaised);
    render(call.peerViews());
  }
  let approvedShown = false;
  let stepping = false;
  /** the mic prompt is open after Start speaking */
  let startingMic = false;

  function render(peers: PeerView[]) {
    const me = call.role;
    // The stage: the host and everyone it approved (invited, connecting or live). Listeners are only counted.
    const stage = peers.filter((p) => p.role === 'host' || p.stage !== null);
    const seen = new Set<string>();
    failed = [];
    let feed: PeerView | undefined;
    for (const p of peers) if (p.link === 'feed' && p.role === 'host') feed = p;
    for (const p of stage) {
      seen.add(p.pubkey);
      let tile = remote.get(p.pubkey);
      if (!tile) {
        tile = makeTile(p.profile.name, false);
        const pk = p.pubkey;
        tile.retry.onclick = () => call.retry(pk);
        tile.remove.onclick = async () => {
          const name = tile!.nameEl.textContent ?? '';
          if (await confirmDialog(t.removeTitle(name), t.removeBody, t.remove)) call.revoke(pk);
        };
        tile.root.dataset.pubkey = pk;
        remote.set(pk, tile);
        tiles.append(tile.root);
      }
      setTileName(tile, p.profile.name, p.role === 'host' ? [t.host] : [], p.profile);
      tile.root.dataset.role = p.role;
      tile.root.dataset.stage = p.stage ?? '';
      tile.remove.hidden = !(isHost && p.stage !== null);
      // Only a mesh link says something about the stage; listeners follow the host's `live` list.
      const linked = p.link === 'mesh' || p.role === 'host';
      if (p.stage === 'invited') {
        tile.root.dataset.state = p.inviteStale ? 'stale' : 'invited';
        tile.stateEl.textContent = p.inviteStale ? t.notStartedYet : isHost ? t.invitedHost : t.invitedOthers;
      } else if (!linked) {
        tile.root.dataset.state = p.stage === 'connecting' ? 'connecting' : 'connected';
        tile.stateEl.textContent = p.stage === 'connecting' ? t.connecting : '';
      } else {
        tile.root.dataset.state = p.state;
        tile.stateEl.textContent =
          p.state === 'connected' ? t.connected : p.state === 'failed' ? t.noPath(p.profile.name) : p.retrying ? t.stillConnecting : t.connecting;
      }
      const linkFailed = p.stage !== 'invited' && linked && p.state === 'failed';
      tile.retry.hidden = !linkFailed;
      if (linkFailed) failed.push(p.profile.name);
      // Mesh audio plays from the tile; the feed plays from the one feed element.
      const meshStream = p.link === 'mesh' ? p.stream : null;
      if (meshStream !== tile.stream) {
        tile.stream = meshStream;
        tile.meter?.stop();
        tile.meter = meshStream ? new SpeakingMeter(s.audioCtx, meshStream) : null;
        if (tile.audio) {
          tile.audio.srcObject = meshStream;
          if (meshStream) tile.audio.play().catch(() => (tapListen.hidden = false));
        }
      }
      if (tile.meter && meshStream) tile.meter.refresh();
      // Video: a mesh peer's camera, or the host's camera on our listener feed (its audio plays from feedAudio).
      const videoStream = p.link === 'mesh' || (p.link === 'feed' && p.role === 'host') ? p.stream : null;
      if (tile.video.srcObject !== videoStream) tile.video.srcObject = videoStream;
      const hasVideo = !!videoStream && p.hasVideo;
      setTileVideo(tile, hasVideo);
      if (hasVideo) tile.video.play().catch(() => {});
    }
    for (const [pk, tile] of remote) {
      if (!seen.has(pk)) {
        tile.meter?.stop();
        tile.root.remove();
        remote.delete(pk);
      }
    }
    const feedStream = feed?.stream ?? null;
    if (feedAudio.srcObject !== feedStream) {
      feedAudio.srcObject = feedStream;
      if (feedStream) feedAudio.play().catch(() => (tapListen.hidden = false));
    }
    if (isHost) setListenerCount(peers.filter((p) => p.role === 'listener' && !p.placeholder).length);
    renderAudience();
    const hostHere = isHost || peers.some((p) => p.role === 'host');
    if (!isHost && !call.selfView().handRaised) setStatus(hostHere ? '' : t.hostAway);
    if (!isHost) trackHost(hostHere);
    stageCount = stage.length + (me === 'listener' && !call.selfView().approved ? 0 : 1);
    renderBanners();
    layoutStage();
  }

  keepWaiting.onclick = () => {
    setHostEnded(false);
    armHostGone();
  };
  backToTop.onclick = () => {
    exitRoom();
    goTop();
  };

  function renderAudience() {
    const a = call.audience();
    const parts: string[] = [];
    if (a?.names.length) parts.push(t.listenerNames(a.names.join(', ')));
    if (a?.anonymous) parts.push(t.anonymousListeners(a.anonymous));
    audienceLine.hidden = parts.length === 0;
    audienceLine.textContent = parts.join(' · ');
  }

  function renderHands(hands: Hand[]) {
    handsList.replaceChildren();
    setBadge(handsButton, hands.length);
    setLabel(handsButton, t.handsCount(hands.length));
    if (hands.length === 0) handsList.append(el('li', { className: 'body-medium muted', textContent: t.noHands }));
    for (const h of hands) {
      const approve = el('button', { className: 'btn filled approve', type: 'button', textContent: t.approve });
      const dismiss = el('button', { className: 'btn text dismiss', type: 'button', textContent: t.dismiss });
      approve.onclick = () => {
        call.approve(h.pubkey);
        if (call.hostHands().length === 0) handsSheet.close();
      };
      dismiss.onclick = () => call.dismissHand(h.pubkey);
      const handName = el('span', { className: 'hand-name' }, icon('back_hand'), el('span', { className: 'ellipsis', textContent: h.profile.name }));
      if (h.profile.verified) markVerified(handName, h.profile);
      const li = el('li', {}, handName, el('span', { className: 'hand-actions' }, dismiss, approve));
      li.dataset.pubkey = h.pubkey;
      handsList.append(li);
    }
  }
  renderHands([]);

  function addChat(m: ChatMessage) {
    const who = el('span', { className: 'chat-name' });
    renderChatName(who, m.mine ? `${m.name} (${t.you})` : m.name, m.role, m.verified ? { name: m.name, verified: true, ...m.verified } : undefined);
    // textContent only: chat is never parsed as HTML.
    const li = el('li', {}, who, el('span', { className: 'chat-text', textContent: m.text }));
    li.dataset.from = m.from;
    li.dataset.role = m.role;
    if (m.mine) li.className = 'mine';
    appendChatLine(li);
    if (clearView && !m.mine) {
      clearViewUnread++;
      renderClearView();
    }
  }

  /** Adds a line to the log; follows it if the reader is at the bottom (always for our own), else shows the pill. */
  function appendChatLine(li: HTMLLIElement) {
    const stick = chatStick || chatNearBottom() || li.classList.contains('mine');
    chatLog.append(li);
    while (chatLog.children.length > 200) chatLog.firstElementChild!.remove();
    if (stick) scrollChatToBottom();
    else newMessages.hidden = false;
  }

  function renderChatName(who: HTMLElement, name: string, role: Role, verified?: Profile) {
    who.replaceChildren(name);
    delete who.dataset.verified;
    who.removeAttribute('title');
    if (verified) markVerified(who, verified);
    if (role !== 'listener') who.append(el('span', { className: 'chip assist', textContent: roleLabel(role) }));
  }

  /** A proof checked after the lines were shown: mark them verified (and use the account name) to that person's chat lines. */
  function onVerified(pubkey: string, profile: Profile) {
    for (const li of chatLog.querySelectorAll<HTMLLIElement>('li[data-from]:not(.tip)')) {
      if (li.dataset.from !== pubkey || li.classList.contains('mine')) continue;
      renderChatName(li.querySelector('.chat-name')!, profile.name, (li.dataset.role as Role) ?? 'listener', profile);
    }
  }

  function addSystemLine(text: string) {
    appendChatLine(el('li', { className: 'system', textContent: text }));
  }

  // --- Lightning tips -----------------------------------------------------------

  let tipTarget: TipTarget | null = null;
  /** host: what came in during this room (confirmed zaps, and unconfirmed LNURL-pay claims) */
  const tipTotals = { confirmed: 0, claimed: 0 };
  /** the zap we are paying, so its receipt can close the sheet */
  let tipPendingZap: string | null = null;
  let tipBusy = false;

  function onTipTarget(target: TipTarget | null) {
    tipTarget = target;
    if (!isHost) {
      tipButton.hidden = !target;
      if (!target && tipSheet.isOpen()) tipSheet.close();
    } else if (tipSheet.isOpen()) renderTipHost();
  }

  function addTipLine(tip: TipLine) {
    const li = el('li', { className: `tip${tip.mine ? ' mine' : ''}` });
    li.dataset.status = tip.status;
    li.dataset.from = tip.from;
    li.dataset.sats = String(tip.sats);
    li.append(el('span', { className: 'tip-text', textContent: t.tipLine(tip.mine ? `${tip.name} (${t.you})` : tip.name, tip.sats) }));
    if (tip.status === 'claimed') {
      const chip = el('span', { className: 'chip assist tip-unconfirmed', textContent: t.tipUnconfirmed, title: t.tipUnconfirmedTitle });
      li.append(chip);
    }
    if (tip.comment) li.append(el('span', { className: 'chat-text tip-comment', textContent: tip.comment }));
    appendChatLine(li);
    if (clearView && !tip.mine) {
      clearViewUnread++;
      renderClearView();
    }
    if (isHost) {
      if (tip.status === 'confirmed') tipTotals.confirmed += tip.sats;
      else tipTotals.claimed += tip.sats;
      renderTipTotal();
    }
    if (tip.mine && tip.id === tipPendingZap) {
      tipPendingZap = null;
      tipSheet.close();
      showToast(t.tipSent);
    }
  }

  const tipTotalLine = el('p', { className: 'body-medium tip-total', id: 'tip-total' });
  function renderTipTotal() {
    tipTotalLine.textContent = t.tipTotal(tipTotals.confirmed, tipTotals.claimed);
    tipTotalLine.dataset.confirmed = String(tipTotals.confirmed);
    tipTotalLine.dataset.claimed = String(tipTotals.claimed);
  }
  renderTipTotal();

  function tipErrorText(e: unknown): string {
    if (e instanceof TipError) {
      if (e.kind === 'address') return t.tipErrAddress;
      if (e.kind === 'network') return t.tipErrNetwork;
      if (e.kind === 'amount') return t.tipErrAmount;
      if (e.kind === 'invoice') return t.tipErrInvoice;
      return t.tipErrServer(e.message);
    }
    return t.tipErrPay;
  }

  /** The tipper's Nostr login signs the zap request (it may refuse: then an anonymous zap). */
  const accountSigner = () => {
    const l = s.login;
    return l && (l.method === 'nip07' || l.method === 'nip46') ? (tmpl: Parameters<typeof signWithNostrAccount>[1]) => signWithNostrAccount(l, tmpl) : null;
  };

  /** The payer's sheet: presets (one tap), a custom amount and an optional public comment. */
  function renderTipPay() {
    const comment = el('input', { id: 'tip-comment', maxLength: MAX_TIP_COMMENT, autocomplete: 'off', placeholder: t.tipComment });
    comment.setAttribute('aria-label', t.tipComment);
    const presets = el('div', { className: 'tip-presets', id: 'tip-presets', role: 'group' });
    presets.setAttribute('aria-label', t.tipAmount);
    for (const sats of TIP_PRESETS) {
      const b = el('button', { className: 'btn tonal tip-preset', type: 'button' }, icon('bolt'), el('span', { textContent: t.tipSats(sats) }));
      b.dataset.sats = String(sats);
      b.onclick = () => void payTip(sats, comment.value);
      presets.append(b);
    }
    const custom = el('input', { id: 'tip-custom', type: 'number', min: '1', max: String(MAX_TIP_SATS), step: '1', inputMode: 'numeric', placeholder: t.tipCustom });
    custom.setAttribute('aria-label', t.tipCustom);
    const customGo = iconButton('send', t.tipSendCustom, { id: 'tip-custom-send', className: 'filled' });
    customGo.type = 'submit';
    const customForm = el('form', { className: 'tip-custom' }, custom, customGo);
    customForm.onsubmit = (e) => {
      e.preventDefault();
      const sats = Number(custom.value);
      if (!validTipSats(sats)) return custom.focus();
      void payTip(sats, comment.value);
    };
    tipBody.replaceChildren(presets, customForm, comment, el('p', { className: 'body-small muted', textContent: t.tipNote }));
  }

  function setTipBusy(on: boolean) {
    tipBusy = on;
    for (const b of tipBody.querySelectorAll<HTMLButtonElement>('button')) b.disabled = on;
    let status = tipBody.querySelector<HTMLElement>('#tip-status');
    if (on && !status) {
      status = el('p', { className: 'body-small muted tip-status', id: 'tip-status', role: 'status' }, el('span', { className: 'spinner' }), t.tipPreparing);
      tipBody.append(status);
    } else if (!on) status?.remove();
  }

  async function payTip(sats: number, commentText: string) {
    const target = tipTarget;
    if (!target || tipBusy) return;
    setTipBusy(true);
    let prep: PreparedTip;
    try {
      prep = await prepareTip({ target, sats, comment: commentText, relays: loadRelays(), fetch: (u, i) => fetch(u, i), signAccount: accountSigner() });
    } catch (e) {
      console.warn('tip', e);
      setTipBusy(false);
      showToast(tipErrorText(e), true);
      return;
    }
    if (tipTarget !== target || leftRoom) return setTipBusy(false);
    const comment = commentText.trim() || undefined;
    // A zap is announced before paying: others show it only when its receipt reaches the room relays.
    if (prep.zapRequest) {
      tipPendingZap = prep.zapRequest.id;
      if (!call.sendTip({ sats, zap: prep.zapRequest.id, ...(comment ? { comment } : {}) })) {
        setTipBusy(false);
        tipPendingZap = null;
        return showToast(t.tipErrTooFast, true);
      }
    }
    const announcePlain = () => {
      if (!prep.zapRequest) call.sendTip({ sats, ...(comment ? { comment } : {}) });
    };
    const webln = (window as any).webln;
    if (webln && typeof webln.sendPayment === 'function') {
      try {
        if (typeof webln.enable === 'function') await webln.enable();
        await webln.sendPayment(prep.pr);
        setTipBusy(false);
        announcePlain();
        if (prep.zapRequest) {
          if (tipPendingZap) {
            tipSheet.close();
            showToast(t.tipWaitReceipt);
          }
        } else {
          tipSheet.close();
          showToast(t.tipSent);
        }
        return;
      } catch (e) {
        console.warn('webln', e);
        showToast(t.tipErrPay, true);
        // Fall through to the QR: any wallet can still pay the invoice.
      }
    }
    setTipBusy(false);
    void showInvoice(prep, sats, announcePlain);
  }

  /** No WebLN: the invoice as a QR, with copy and open-in-wallet; a plain LNURL-pay is announced when the payer says it is paid. */
  async function showInvoice(prep: PreparedTip, sats: number, announcePlain: () => void) {
    const { default: qrcode } = await import('qrcode-generator');
    const qr = qrcode(0, 'L');
    // Upper case: the QR alphanumeric mode makes a smaller code (bech32 is case-insensitive).
    qr.addData(`lightning:${prep.pr}`.toUpperCase(), 'Alphanumeric');
    qr.make();
    const img = el('img', { src: qr.createDataURL(4, 4), alt: t.tipPayInWallet, className: 'tip-qr', id: 'tip-qr' });
    const copy = el('button', { className: 'btn tonal', id: 'tip-copy', type: 'button' }, icon('content_copy'), t.tipCopy);
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(prep.pr);
        showToast(t.tipCopied);
      } catch {
        /* no clipboard: the invoice text is selectable below */
      }
    };
    const open = el('a', { className: 'btn filled', id: 'tip-open', href: `lightning:${prep.pr}` }, icon('open_in_new'), t.tipOpenWallet);
    const actions = el('div', { className: 'tip-actions' }, copy, open);
    const parts: HTMLElement[] = [
      el('p', { className: 'body-medium', textContent: `${t.tipSats(sats)} · ${t.tipPayInWallet}` }),
      img,
      el('p', { className: 'body-small muted tip-invoice', id: 'tip-invoice', textContent: prep.pr }),
      actions,
    ];
    if (prep.zapRequest) parts.push(el('p', { className: 'body-small muted', textContent: t.tipQrWait }));
    else {
      const paid = el('button', { className: 'btn text', id: 'tip-paid', type: 'button', textContent: t.tipPaidClaim });
      paid.onclick = () => {
        announcePlain();
        tipSheet.close();
      };
      actions.append(paid);
    }
    tipBody.replaceChildren(...parts);
    if (!tipSheet.isOpen()) tipSheet.open();
  }

  /** The host's tip settings: off by default; the Nostr profile's lud16/lud06 or a typed Lightning address. */
  let tipProfileAddress: string | null | undefined;
  let tipChoice: 'profile' | 'typed' = 'profile';
  function renderTipHost() {
    const on = !!tipTarget;
    const toggle = el('input', { type: 'checkbox', id: 'tip-accept', checked: on });
    const toggleRow = el('label', { className: 'switch-row', htmlFor: 'tip-accept' }, el('span', { textContent: t.tipAccept }), toggle);
    const nostrLogin = s.login && s.login.method !== 'bluesky' ? s.login : null;
    const typed = el('input', {
      id: 'tip-address',
      type: 'email',
      autocomplete: 'off',
      placeholder: t.tipAddressPlaceholder,
      value: tipTarget && tipChoice === 'typed' ? tipTarget.ln : (localStorage.getItem(TIP_ADDRESS_KEY) ?? ''),
    });
    typed.setAttribute('aria-label', t.tipOtherAddress);
    const choices = el('div', { className: 'tip-choices' });
    if (nostrLogin && tipProfileAddress) {
      const mk = (v: 'profile' | 'typed', label: string) => {
        const r = el('input', { type: 'radio', name: 'tip-source', value: v, id: `tip-source-${v}`, checked: tipChoice === v });
        r.onchange = () => {
          tipChoice = v;
          typed.hidden = v !== 'typed';
        };
        return el('label', { className: 'radio' }, r, el('span', { className: 'ellipsis', textContent: label }));
      };
      choices.append(mk('profile', t.tipFromProfile(tipProfileAddress)), mk('typed', t.tipOtherAddress));
      typed.hidden = tipChoice !== 'typed';
    } else {
      tipChoice = 'typed';
    }
    const save = el('button', { className: 'btn filled', id: 'tip-save', type: 'button', textContent: t.tipSave });
    const mode = el('p', { className: 'body-small muted', id: 'tip-mode', textContent: on ? (tipTarget!.zapper ? t.tipModeZap : t.tipModePlain) : t.tipOff });
    mode.dataset.mode = on ? (tipTarget!.zapper ? 'zap' : 'plain') : 'off';
    const apply = async () => {
      if (!toggle.checked) {
        call.setTipTarget(null);
        renderTipHost();
        return;
      }
      const ln = cleanLightningAddress(tipChoice === 'profile' && tipProfileAddress ? tipProfileAddress : typed.value);
      if (!ln) {
        showToast(t.tipErrAddress, true);
        toggle.checked = !!tipTarget;
        return typed.focus();
      }
      if (tipChoice === 'typed') localStorage.setItem(TIP_ADDRESS_KEY, ln);
      save.disabled = toggle.disabled = true;
      mode.textContent = t.tipChecking;
      try {
        // Our own wallet provider tells whether it does zaps (and with which key it signs the receipts).
        const params = await fetchPayParams(ln, (u, i) => fetch(u, i));
        const p = nostrLogin ? nostrLogin.pubkey : call.pubkey;
        call.setTipTarget({ ln, p, ...(params.nostrPubkey ? { zapper: params.nostrPubkey } : {}) });
      } catch (e) {
        console.warn('tip address', e);
        showToast(tipErrorText(e), true);
      }
      renderTipHost();
    };
    toggle.onchange = () => void apply();
    save.onclick = () => void apply();
    typed.onkeydown = (e) => {
      if (e.key === 'Enter') void apply();
    };
    tipBody.replaceChildren(toggleRow, choices, typed, save, mode, tipTotalLine, el('p', { className: 'body-small muted', textContent: t.tipHostNote }));
    if (tipProfileAddress === undefined && nostrLogin) {
      // The lud16/lud06 of our verified kind 0, from the room relays only.
      tipProfileAddress = null;
      void call
        .queryMetadata(nostrLogin.pubkey)
        .then((ev) => {
          tipProfileAddress = profileLightning(ev, nostrLogin.pubkey);
          if (tipProfileAddress && !tipTarget) tipChoice = 'profile';
          if (tipSheet.isOpen()) renderTipHost();
        })
        .catch(() => {});
    }
  }

  tipButton.onclick = () => {
    if (isHost) renderTipHost();
    else if (!tipTarget) return;
    else if (!tipBusy) renderTipPay();
    tipSheet.open();
  };

  chatForm.onsubmit = (e) => {
    e.preventDefault();
    if (!chatInput.value.trim()) return;
    if (call.sendChat(chatInput.value)) {
      chatInput.value = '';
      chatHint.hidden = true;
    } else {
      chatHint.textContent = t.chatTooFast;
      chatHint.hidden = false;
    }
  };

  tapListen.onclick = () => {
    void s.audioCtx.resume();
    feedAudio.play().catch(() => {});
    for (const tile of remote.values()) tile.audio?.play().catch(() => {});
    tapListen.hidden = true;
  };

  hand.onclick = () => call.setHandRaised(!call.selfView().handRaised);

  startSpeak.onclick = async () => {
    startingMic = true;
    renderSelf(call.selfView());
    try {
      // Inside the tap: mic permission prompt and audio unlock (iOS).
      void s.audioCtx.resume();
      localStream = await getMic();
      local.meter?.stop();
      local.meter = new SpeakingMeter(s.audioCtx, localStream);
      // Join the stage muted; the speaker taps the mic to talk.
      muted = true;
      call.startSpeaking(localStream);
      call.setMuted(true);
    } catch {
      showToast(t.micError, true);
    } finally {
      startingMic = false;
      renderSelf(call.selfView());
    }
  };
  stageRetry.onclick = () => call.retryStage();
  stopSpeak.onclick = () => {
    stepping = true;
    call.stopSpeaking();
  };

  function stopLocalMedia() {
    camTrack?.stop();
    camTrack = null;
    cameraSheet.close();
    setTileVideo(local, false);
    local.video.srcObject = null;
    renderCamera();
    if (!isHost && localStream) {
      for (const tr of localStream.getTracks()) tr.stop();
      localStream = null;
      local.meter?.stop();
      local.meter = null;
    }
  }

  const speakingLoop = setInterval(() => {
    const now: string[] = [];
    const localSpeaking = !!local.meter?.isSpeaking() && !muted;
    local.root.classList.toggle('speaking', localSpeaking);
    if (localSpeaking) now.push(call.pubkey);
    for (const [pk, tile] of remote) {
      const on = tile.meter ? tile.meter.isSpeaking() : speakingFromHost.has(pk);
      tile.root.classList.toggle('speaking', on);
      if (on && tile.meter) now.push(pk);
    }
    if (isHost) call.setSpeaking(now);
  }, 100);

  function renderMute() {
    mute.dataset.muted = String(muted);
    setIcon(mute, muted ? 'mic_off' : 'mic');
    setLabel(mute, muted ? t.micOn : t.micOff);
    mute.classList.toggle('muted', muted);
    local.micBadge.hidden = !muted;
  }
  renderMute();
  mute.onclick = async () => {
    if (muted && isHost && !hostMicReady) {
      mute.disabled = true;
      try {
        void s.audioCtx.resume();
        const mic = (await getMic()).getAudioTracks()[0];
        call.setMicTrack(mic);
        local.meter?.refresh();
        hostMicReady = true;
      } catch {
        showToast(t.micError, true);
        return;
      } finally {
        mute.disabled = false;
      }
    }
    muted = !muted;
    call.setMuted(muted);
    renderMute();
  };
  function renderCamera() {
    const on = !!camTrack;
    setIcon(camera, on ? 'videocam' : 'videocam_off');
    setLabel(camera, on ? t.cameraOff : t.cameraOn);
    camera.setAttribute('aria-pressed', String(on));
    camera.classList.toggle('on', on);
    videoTools.hidden = !on || camera.hidden;
    cameraFlip.hidden = navigator.maxTouchPoints === 0;
    const full = call.selfView().hostVideo === 'full';
    videoLayout.hidden = !isHost;
    setIcon(videoLayout, full ? 'fullscreen_exit' : 'fullscreen');
    setLabel(videoLayout, full ? t.videoTile : t.videoFull);
    videoLayout.setAttribute('aria-pressed', String(full));
    // Mirror the self view for a front (or desktop) camera only.
    local.root.dataset.facing = camTrack?.getSettings().facingMode ?? '';
    local.root.classList.toggle('mirrored', !!camTrack && mirrorSelfView(camTrack.getSettings().facingMode));
    layoutStage();
  }
  videoLayout.onclick = () => call.setVideoFull(call.selfView().hostVideo !== 'full');

  /** The camera picked last on this device (a device, or front/back). */
  let cameraChoice: CameraChoice = parseCameraChoice(localStorage.getItem(CAMERA_KEY));
  const saveCameraChoice = (c: CameraChoice) => {
    cameraChoice = c;
    try {
      localStorage.setItem(CAMERA_KEY, JSON.stringify(c));
    } catch {
      /* private mode: just not remembered */
    }
  };
  /** Opens the camera: the saved choice, or the default camera if that one is gone. Portrait on a portrait screen. */
  async function openCamera(choice: CameraChoice): Promise<MediaStreamTrack> {
    const portrait = matchMedia('(orientation: portrait)').matches;
    try {
      return (await navigator.mediaDevices.getUserMedia({ video: cameraConstraints(choice, portrait) })).getVideoTracks()[0];
    } catch (e) {
      if (!choice.deviceId) throw e;
      return (await navigator.mediaDevices.getUserMedia({ video: cameraConstraints({}, portrait) })).getVideoTracks()[0];
    }
  }
  function showLocalVideo(track: MediaStreamTrack) {
    camTrack = track;
    local.video.srcObject = new MediaStream([track]);
    setTileVideo(local, true);
    void local.video.play().catch(() => {});
  }
  /**
   * Switches the live camera: the old one stops first (phones often cannot
   * open two at once), the new one replaces it on every sender (replaceTrack,
   * no renegotiation; audio untouched). If it fails, the old choice comes back.
   */
  let switchingCamera = false;
  async function switchCamera(choice: CameraChoice) {
    if (!camTrack || switchingCamera) return;
    switchingCamera = true;
    const before = cameraChoice;
    camTrack.stop();
    try {
      let track: MediaStreamTrack;
      try {
        track = await openCamera(choice);
        saveCameraChoice(choice);
      } catch {
        showToast(t.cameraError, true);
        track = await openCamera(before);
      }
      if (!camTrack) {
        // Turned off meanwhile.
        track.stop();
        return;
      }
      showLocalVideo(track);
      call.setVideoTrack(track);
    } catch {
      call.setVideoTrack(null);
      camTrack = null;
      setTileVideo(local, false);
      local.video.srcObject = null;
    } finally {
      switchingCamera = false;
      renderCamera();
    }
  }
  cameraFlip.onclick = () => {
    const facing = camTrack?.getSettings().facingMode ?? cameraChoice.facing ?? 'user';
    void switchCamera({ facing: facing === 'environment' ? 'user' : 'environment' });
  };
  cameraPickButton.onclick = async () => {
    const current = camTrack?.getSettings().deviceId;
    let cams: MediaDeviceInfo[] = [];
    try {
      cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    } catch {
      /* no list: the sheet says so */
    }
    cameraList.replaceChildren(
      ...cams.map((d, i) => {
        const input = el('input', { type: 'radio', name: 'camera-device', value: d.deviceId, checked: d.deviceId === current });
        input.onchange = () => {
          cameraSheet.close();
          if (d.deviceId !== camTrack?.getSettings().deviceId) void switchCamera({ deviceId: d.deviceId });
        };
        return el('label', { className: 'radio' }, input, icon('videocam'), el('span', { className: 'ellipsis', textContent: d.label || t.cameraNumbered(i + 1) }));
      }),
    );
    if (!cams.length) cameraList.append(el('p', { className: 'body-medium muted', textContent: t.cameraError }));
    cameraSheet.open();
  };

  camera.onclick = async () => {
    if (camTrack) {
      call.setVideoTrack(null);
      camTrack.stop();
      camTrack = null;
      setTileVideo(local, false);
      local.video.srcObject = null;
      cameraSheet.close();
    } else {
      try {
        showLocalVideo(await openCamera(cameraChoice));
        call.setVideoTrack(camTrack);
      } catch {
        showToast(t.cameraError, true);
        return;
      }
    }
    renderCamera();
  };

  function doLeave() {
    leftRoom = true;
    wakeLock.release();
    removeBlueskyRecord();
    call.leave();
    clearInterval(speakingLoop);
    camTrack?.stop();
    for (const tr of localStream?.getTracks() ?? []) tr.stop();
    void s.audioCtx.close();
  }
  /** Leaves the room (the normal leave) and forgets it; the caller shows the next screen. */
  function exitRoom() {
    if (hostGoneTimer) clearTimeout(hostGoneTimer);
    // Ending the broadcast takes it off the live list at once (a closed tab just lets the listing expire).
    announcer?.end();
    announcer = null;
    for (const sheet of [...openSheets]) sheet.close();
    doLeave();
    removeEventListener('pagehide', doLeave);
    clearViewEvents.abort();
    if (clearViewHintTimer) clearTimeout(clearViewHintTimer);
    if (clearViewFadeTimer) clearTimeout(clearViewFadeTimer);
    app.classList.remove('clear-view');
    delete app.dataset.clearViewFade;
    history.replaceState(null, '', location.pathname + location.search);
    document.title = t.title;
    setRoomBackground(bgLayer, null);
    roomLaunchHandler = null;
    launchSnackbar.hide();
    // A waiting update may be offered now.
    setInRoom(false);
  }
  leave.onclick = () => {
    exitRoom();
    app.className = 'page-view left-view';
    const settings = settingsSheet();
    const { bar, col } = pageShell(settings);
    if (s.fromRandomLive) {
      // From 配信中の部屋にランダムに入る: もう一度 (another live room, not this one) or トップへ.
      col.append(randomLeftBody(RANDOM_LIVE_ROUTE, s.keys.tag, t.leftCall));
    } else {
      const back = el('button', { className: 'start-pill', id: 'back-home', type: 'button' }, el('span', { textContent: t.backHome }), icon('arrow_forward'));
      back.onclick = () => showTop();
      col.append(el('section', { className: 'leave-body' }, el('h1', { className: 'hero-title', textContent: t.leftCall }), back), domainFooter());
    }
    app.replaceChildren(bar, col, settings.root);
  };
  addEventListener('pagehide', doLeave);
  renderSelf(call.selfView());

  // The host's start-step choices (詳細設定): tips with the typed address, and the camera.
  if (s.hostStart?.tips) {
    const ln = s.hostStart.tips.address;
    tipChoice = 'typed';
    void fetchPayParams(ln, (u, i) => fetch(u, i))
      .then((params) => {
        if (leftRoom) return;
        const nostrLogin = s.login && s.login.method !== 'bluesky' ? s.login : null;
        call.setTipTarget({ ln, p: nostrLogin ? nostrLogin.pubkey : call.pubkey, ...(params.nostrPubkey ? { zapper: params.nostrPubkey } : {}) });
      })
      .catch((e) => {
        console.warn('tip address', e);
        showToast(tipErrorText(e), true);
      });
  }
  if (s.hostStart?.camera) camera.click();
}

function route() {
  const hash = location.hash;
  if (!hash || hash === '#') return showTop();
  if (hash === LIVE_ROUTE) return showLive();
  if (hash === RANDOM_ROUTE) return showRandomChooser();
  if (hash === RANDOM_LIVE_ROUTE) return showRandomLive();
  const kind = hash.startsWith(RANDOM_ROUTE + '/') ? hash.slice(RANDOM_ROUTE.length + 1) : null;
  if (isRandomType(kind)) return showRandomWait(kind);
  const link = parseRoomFragment(hash);
  if (!link) return showTop(t.badLink);
  const peerKind = link.v === 2 ? sessionStorage.getItem(PEER_ROOM_KEY_PREFIX + '#' + formatRoomFragment(link)) : null;
  if (link.v === 2 && isRandomType(peerKind)) {
    void startPeerRoom(link, peerKind).catch((e) => {
      console.error(e);
      goTop();
    });
    return;
  }
  showJoin(link);
}

addEventListener('hashchange', () => {
  // Pasting a different invite link into the address bar of an idle start page.
  if (!(window as any).__nostrCall) route();
});

if (isOAuthCallback()) {
  // Back from the Bluesky login page: finish the login, put the room link back, then show the start screen.
  app.replaceChildren(el('h1', { className: 'title-large', textContent: t.title }), el('p', { className: 'body-medium muted', textContent: t.connecting }));
  finishBlueskyLogin()
    .catch((e) => console.warn('bluesky login', e))
    .finally(route);
} else route();

registerServiceWorker(() => updateSnackbar.show(t.updateAvailable, t.updateReload, applyUpdate));
onLaunchUrl((url) => {
  if (url.endsWith(LIVE_ROUTE) && !roomLaunchHandler) {
    if (location.hash !== LIVE_ROUTE) openLiveList();
    return;
  }
  const fragment = roomFragmentFromText(url);
  if (!fragment) return;
  if (roomLaunchHandler) return roomLaunchHandler(fragment);
  // A cold start already shows this link.
  if (fragment !== location.hash) openRoomFragment(fragment);
});
