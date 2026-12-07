// Installable app (#14): the service worker and its update prompt, the install
// prompt, the iOS Add-to-Home-Screen hint, the launch queue and the screen wake lock.
// The worker (dist/sw.js, see scripts/sw-plugin.ts) exists only in production builds.

/** Display mode of an installed app (Android/desktop) or an iOS home-screen web app. */
export function isStandalone(): boolean {
  return matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/** iPhone/iPad Safari (iPadOS reports a Mac with touch), where install is Share → Add to Home Screen. */
export function isIosSafari(ua: string = navigator.userAgent, touchPoints: number = navigator.maxTouchPoints): boolean {
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1);
  // Other iOS browsers (Chrome, Firefox, Edge…) say so in the UA; only Safari shows the plain "Safari/" token alone.
  return ios && /Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA\//.test(ua);
}

const IOS_HINT_KEY = 'getupcha:ios-install-hint';
export function iosHintDismissed(): boolean {
  return localStorage.getItem(IOS_HINT_KEY) === 'dismissed';
}
export function dismissIosHint() {
  localStorage.setItem(IOS_HINT_KEY, 'dismissed');
}

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let installEvent: BeforeInstallPromptEvent | null = null;
const installListeners = new Set<(available: boolean) => void>();

export function canInstall(): boolean {
  return installEvent !== null;
}

/** Calls `fn` whenever the install prompt becomes available or goes away. */
export function onInstallAvailability(fn: (available: boolean) => void): () => void {
  installListeners.add(fn);
  return () => installListeners.delete(fn);
}

function setInstallEvent(e: BeforeInstallPromptEvent | null) {
  installEvent = e;
  for (const fn of installListeners) fn(e !== null);
}

/** Shows the browser's install dialog (from a tap); the event works once. */
export async function promptInstall(): Promise<void> {
  const e = installEvent;
  if (!e) return;
  setInstallEvent(null);
  await e.prompt();
  await e.userChoice.catch(() => undefined);
}

addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  setInstallEvent(e as BeforeInstallPromptEvent);
});
addEventListener('appinstalled', () => setInstallEvent(null));

// --- service worker and the update prompt ---

let waitingWorker: ServiceWorker | null = null;
let inRoom = false;
let reloadRequested = false;
let showUpdate: (() => void) | null = null;

/**
 * Tells the update prompt whether a room is open. The prompt waits while in a
 * room and shows after leaving; nothing ever reloads during a broadcast.
 */
export function setInRoom(value: boolean) {
  inRoom = value;
  if (!inRoom) maybeShowUpdate();
}

function maybeShowUpdate() {
  if (waitingWorker && !inRoom) showUpdate?.();
}

/** Whether a new version is installed and waiting (the prompt may still be deferred). */
export function updateWaiting(): boolean {
  return waitingWorker !== null;
}

/** The user tapped reload: the waiting worker takes over, then this page reloads (never in a room). */
export function applyUpdate() {
  if (!waitingWorker || inRoom) return;
  reloadRequested = true;
  waitingWorker.postMessage({ type: 'skip-waiting' });
}

function trackWaiting(reg: ServiceWorkerRegistration) {
  // The first install (no controller yet) is not an update.
  if (!navigator.serviceWorker.controller) return;
  if (reg.waiting) {
    waitingWorker = reg.waiting;
    maybeShowUpdate();
  }
}

/**
 * Registers /sw.js (production builds only). `onUpdate` shows the prompt; it
 * is called only when not in a room.
 */
export function registerServiceWorker(onUpdate: () => void) {
  showUpdate = onUpdate;
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // Only the tab that asked reloads; another tab's update never reloads a broadcast here.
    if (reloadRequested && !inRoom) location.reload();
  });
  navigator.serviceWorker
    .register('/sw.js', { scope: '/' })
    .then((reg) => {
      trackWaiting(reg);
      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        w?.addEventListener('statechange', () => {
          if (w.state === 'installed') trackWaiting(reg);
        });
      });
      // Long-lived tabs and installed apps: look for a new version when coming back.
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') void reg.update().catch(() => undefined);
      });
    })
    .catch((e) => console.warn('service worker', e));
}

// --- launch queue (installed app opened from a link) ---

interface LaunchParams {
  targetURL?: string;
}

/** Installed app (launch_handler focus-existing): a link opened in the app arrives here instead of reloading the page. */
export function onLaunchUrl(fn: (url: string) => void) {
  const q = (window as Window & { launchQueue?: { setConsumer(cb: (p: LaunchParams) => void): void } }).launchQueue;
  q?.setConsumer((p) => {
    if (p.targetURL) fn(p.targetURL);
  });
}

// --- screen wake lock (while in a room) ---

/** Keeps the screen on while held; re-acquired when the page becomes visible again (the browser drops it when hidden). */
export class ScreenWakeLock {
  private sentinel: WakeLockSentinel | null = null;
  private held = false;
  private readonly onVisible = () => {
    if (this.held && document.visibilityState === 'visible') void this.request();
  };

  acquire() {
    if (this.held || !('wakeLock' in navigator)) return;
    this.held = true;
    document.addEventListener('visibilitychange', this.onVisible);
    void this.request();
  }

  release() {
    if (!this.held) return;
    this.held = false;
    document.removeEventListener('visibilitychange', this.onVisible);
    const s = this.sentinel;
    this.sentinel = null;
    void s?.release().catch(() => undefined);
  }

  private async request() {
    if (this.sentinel && !this.sentinel.released) return;
    try {
      const s = await navigator.wakeLock.request('screen');
      if (!this.held) return void s.release().catch(() => undefined);
      this.sentinel = s;
    } catch {
      // Not allowed (battery saver, hidden page): ignore.
    }
  }
}
