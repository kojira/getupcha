import './style.css';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { Call, type PeerView } from './call';
import { t } from './i18n';
import { DEFAULT_RELAYS, parseRelayList, type RelayStatus } from './relays';
import { deriveRoomKeys, formatRoomFragment, newRoomSecret, parseRoomFragment, type RoomLink } from './room';
import type { Role } from './signal';
import { SpeakingMeter } from './speaking';

const NAME_KEY = 'nostr-call:name';
const RELAYS_KEY = 'nostr-call:relays';
const ICE_KEY = 'nostr-call:ice';
/** sessionStorage: the host's per-call secret key, so a reload of the host tab stays host. */
const HOST_KEY_PREFIX = 'nostr-call:host:';
const MAX_COMFORTABLE = 5;

const app = document.getElementById('app')!;
document.documentElement.lang = navigator.language.toLowerCase().startsWith('ja') ? 'ja' : 'en';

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

function settingsPanel(): HTMLElement {
  const area = el('textarea', { value: loadRelays().join('\n') });
  const save = el('button', { textContent: t.save });
  const reset = el('button', { textContent: t.reset });
  save.onclick = () => {
    const list = parseRelayList(area.value);
    if (list.length) localStorage.setItem(RELAYS_KEY, list.join('\n'));
    area.value = loadRelays().join('\n');
  };
  reset.onclick = () => {
    localStorage.removeItem(RELAYS_KEY);
    area.value = DEFAULT_RELAYS.join('\n');
  };
  return el(
    'details',
    { className: 'card' },
    el('summary', { textContent: t.settings }),
    el('label', { textContent: t.relays }),
    area,
    el('div', { className: 'row' }, save, reset),
  );
}

function nameField(): HTMLInputElement {
  return el('input', {
    id: 'name',
    value: localStorage.getItem(NAME_KEY) ?? '',
    placeholder: t.namePlaceholder,
    maxLength: 40,
    autocomplete: 'nickname' as AutoFill,
  });
}

function showStart(link: RoomLink | null, error?: string) {
  app.replaceChildren();
  const name = nameField();
  const go = el('button', { className: 'primary', id: 'go', textContent: link ? t.joinCall : t.newCall });
  const errorBox = el('div', { className: 'banner error', hidden: !error, textContent: error ?? '' });
  go.onclick = async () => {
    const n = name.value.trim() || t.namePlaceholder.replace(/^.*[:：]\s*/, '');
    localStorage.setItem(NAME_KEY, n);
    go.disabled = true;
    try {
      await startCall(link, n);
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
  app.append(
    el('h1', { textContent: t.title }),
    el('p', { className: 'muted', textContent: t.tagline }),
    el('div', { className: 'card' }, el('label', { htmlFor: 'name', textContent: t.yourName }), name, el('p'), go, errorBox),
    el('p', { className: 'muted', textContent: t.privacy }),
    settingsPanel(),
  );
}

async function startCall(link: RoomLink | null, name: string) {
  // Audio playback must start from this tap (iOS Safari).
  const audioCtx = new AudioContext();
  void audioCtx.resume();
  const localStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: false,
  });

  let secretKey: Uint8Array;
  let role: Role;
  if (!link) {
    secretKey = generateSecretKey();
    link = { secret: newRoomSecret(), hostPubkey: getPublicKey(secretKey) };
    history.replaceState(null, '', '#' + formatRoomFragment(link));
    role = 'host';
  } else {
    const saved = fromHex(sessionStorage.getItem(HOST_KEY_PREFIX + link.hostPubkey) ?? '');
    if (saved && getPublicKey(saved) === link.hostPubkey) {
      secretKey = saved;
      role = 'host';
    } else {
      secretKey = generateSecretKey();
      // v1: everyone who joins is a speaker. The Next design adds listeners + approval.
      role = 'speaker';
    }
  }
  if (role === 'host') sessionStorage.setItem(HOST_KEY_PREFIX + link.hostPubkey, toHex(secretKey));

  const keys = await deriveRoomKeys(link.secret);
  showCall({ link, name, role, secretKey, keys, localStream, audioCtx });
}

interface CallSetup {
  link: RoomLink;
  name: string;
  role: Role;
  secretKey: Uint8Array;
  keys: Awaited<ReturnType<typeof deriveRoomKeys>>;
  localStream: MediaStream;
  audioCtx: AudioContext;
}

interface TileParts {
  root: HTMLElement;
  avatar: HTMLElement;
  video: HTMLVideoElement;
  audio: HTMLAudioElement | null;
  nameEl: HTMLElement;
  stateEl: HTMLElement;
  retry: HTMLButtonElement;
  meter: SpeakingMeter | null;
  stream: MediaStream | null;
}

function makeTile(name: string, isLocal: boolean): TileParts {
  const avatar = el('div', { className: 'avatar' });
  const video = el('video', { autoplay: true, muted: true, playsInline: true, hidden: true });
  video.setAttribute('playsinline', '');
  const nameEl = el('div');
  const stateEl = el('div', { className: 'state' });
  const retry = el('button', { className: 'retry', textContent: t.retry, hidden: true });
  const root = el('div', { className: 'tile' }, avatar, video, el('div', { className: 'label' }, nameEl, stateEl), retry);
  let audio: HTMLAudioElement | null = null;
  if (!isLocal) {
    audio = el('audio', { autoplay: true });
    audio.setAttribute('playsinline', '');
    root.append(audio);
  }
  const parts: TileParts = { root, avatar, video, audio, nameEl, stateEl, retry, meter: null, stream: null };
  setTileName(parts, name);
  return parts;
}

function setTileName(p: TileParts, name: string) {
  p.nameEl.textContent = name;
  p.avatar.textContent = (Array.from(name)[0] ?? '?').toUpperCase();
}

function showCall(s: CallSetup) {
  app.replaceChildren();
  const tiles = el('div', { className: 'tiles', id: 'tiles' });
  const banners = el('div');
  const relayLine = el('p', { className: 'muted', id: 'relays' });
  const status = el('p', { className: 'muted', id: 'status', textContent: t.waiting });
  const inviteUrl = location.href;
  const copy = el('button', { textContent: t.copyLink });
  copy.onclick = async () => {
    try {
      if (navigator.share && /Mobi|Android|iPhone|iPad/.test(navigator.userAgent)) {
        await navigator.share({ title: t.title, url: inviteUrl });
      } else {
        await navigator.clipboard.writeText(inviteUrl);
        copy.textContent = t.copied;
        setTimeout(() => (copy.textContent = t.copyLink), 1500);
      }
    } catch {
      /* user cancelled */
    }
  };
  const tapAudio = el('button', { className: 'primary', textContent: t.tapAudio, hidden: true });

  const mute = el('button', { id: 'mute', textContent: t.mute });
  const camera = el('button', { id: 'camera', textContent: t.cameraOn });
  const leave = el('button', { className: 'danger', id: 'leave', textContent: t.leave });

  app.append(
    el('h1', { textContent: t.title }),
    el('div', { className: 'card' }, el('p', { className: 'muted', textContent: t.shareHint }), el('div', { className: 'row' }, copy, tapAudio)),
    banners,
    status,
    tiles,
    relayLine,
    el('p', { className: 'muted', textContent: t.privacy }),
    el('div', { className: 'controls' }, mute, camera, leave),
  );

  const local = makeTile(`${s.name} (${t.you}${s.role === 'host' ? ' · ' + t.host : ''})`, true);
  local.root.dataset.state = 'connected';
  local.meter = new SpeakingMeter(s.audioCtx, s.localStream);
  tiles.append(local.root);

  const remote = new Map<string, TileParts>();

  const call = new Call(
    {
      keys: s.keys,
      hostPubkey: s.link.hostPubkey,
      secretKey: s.secretKey,
      profile: { name: s.name },
      role: s.role,
      relays: loadRelays(),
      localStream: s.localStream,
      iceServers: loadIceServers(),
    },
    {
      onPeersChanged: render,
      onRelayStatus: (list: { url: string; status: RelayStatus }[]) => {
        relayLine.textContent = t.relayStatus(list.filter((r) => r.status === 'open').length, list.length);
        relayLine.title = list.map((r) => `${r.url}: ${r.status}`).join('\n');
      },
    },
  );
  (window as any).__nostrCall = call; // for the E2E test and debugging

  function render(peers: PeerView[]) {
    const voice = peers.filter((p) => p.role !== 'listener');
    const seen = new Set<string>();
    const failed: string[] = [];
    for (const p of voice) {
      seen.add(p.pubkey);
      let tile = remote.get(p.pubkey);
      if (!tile) {
        tile = makeTile(p.profile.name, false);
        const pk = p.pubkey;
        tile.retry.onclick = () => call.retry(pk);
        tile.root.dataset.pubkey = pk;
        remote.set(pk, tile);
        tiles.append(tile.root);
      }
      setTileName(tile, p.role === 'host' ? `${p.profile.name} (${t.host})` : p.profile.name);
      tile.root.dataset.state = p.state;
      tile.stateEl.textContent =
        p.state === 'connected' ? t.connected : p.state === 'failed' ? t.noPath(p.profile.name) : t.connecting;
      tile.retry.hidden = p.state !== 'failed';
      if (p.state === 'failed') failed.push(p.profile.name);
      if (p.stream !== tile.stream) {
        tile.stream = p.stream;
        tile.meter?.stop();
        tile.meter = p.stream ? new SpeakingMeter(s.audioCtx, p.stream) : null;
        tile.video.srcObject = p.stream;
        if (tile.audio) {
          tile.audio.srcObject = p.stream;
          tile.audio.play().catch(() => (tapAudio.hidden = false));
        }
      }
      if (tile.meter && p.stream) tile.meter.refresh();
      tile.video.hidden = !p.hasVideo;
      if (p.hasVideo) tile.video.play().catch(() => {});
    }
    for (const [pk, tile] of remote) {
      if (!seen.has(pk)) {
        tile.meter?.stop();
        tile.root.remove();
        remote.delete(pk);
      }
    }
    const total = voice.length + 1;
    status.textContent = voice.length === 0 ? t.waiting : '';
    banners.replaceChildren();
    if (total > MAX_COMFORTABLE) banners.append(el('div', { className: 'banner', textContent: t.tooMany(total) }));
    for (const n of failed) banners.append(el('div', { className: 'banner error', textContent: t.noPath(n) }));
  }

  tapAudio.onclick = () => {
    void s.audioCtx.resume();
    for (const tile of remote.values()) tile.audio?.play().catch(() => {});
    tapAudio.hidden = true;
  };

  const speakingLoop = setInterval(() => {
    for (const tile of [local, ...remote.values()]) {
      tile.root.classList.toggle('speaking', !!tile.meter?.isSpeaking());
    }
  }, 100);

  let muted = false;
  mute.onclick = () => {
    muted = !muted;
    call.setMuted(muted);
    mute.textContent = muted ? t.unmute : t.mute;
    mute.classList.toggle('on', muted);
  };

  let camTrack: MediaStreamTrack | null = null;
  camera.onclick = async () => {
    if (camTrack) {
      call.setVideoTrack(null);
      camTrack.stop();
      camTrack = null;
      local.video.hidden = true;
      local.video.srcObject = null;
    } else {
      try {
        const cam = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 } } });
        camTrack = cam.getVideoTracks()[0];
        call.setVideoTrack(camTrack);
        local.video.srcObject = new MediaStream([camTrack]);
        local.video.hidden = false;
        void local.video.play().catch(() => {});
      } catch {
        banners.append(el('div', { className: 'banner error', textContent: t.cameraError }));
        return;
      }
    }
    camera.textContent = camTrack ? t.cameraOff : t.cameraOn;
    camera.classList.toggle('on', !!camTrack);
  };

  function doLeave() {
    call.leave();
    clearInterval(speakingLoop);
    camTrack?.stop();
    for (const tr of s.localStream.getTracks()) tr.stop();
    void s.audioCtx.close();
  }
  leave.onclick = () => {
    doLeave();
    removeEventListener('pagehide', doLeave);
    history.replaceState(null, '', location.pathname + location.search);
    app.replaceChildren(
      el('h1', { textContent: t.title }),
      el('p', { textContent: t.leftCall }),
      Object.assign(el('button', { className: 'primary', textContent: t.backHome }), { onclick: () => showStart(null) }),
    );
  };
  addEventListener('pagehide', doLeave);
}

function route() {
  const hash = location.hash;
  if (!hash || hash === '#') return showStart(null);
  const link = parseRoomFragment(hash);
  if (!link) return showStart(null, t.badLink);
  showStart(link);
}

addEventListener('hashchange', () => {
  // Pasting a different invite link into the address bar of an idle start page.
  if (!(window as any).__nostrCall) route();
});
route();
