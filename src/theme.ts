// Light/dark theme: follow the OS by default; the top-bar button cycles
// system → light → dark and the choice is remembered on this device.

export type ThemePref = 'system' | 'light' | 'dark';
export type Theme = 'light' | 'dark';

/** localStorage key (index.html reads the same key before the CSS paints). */
export const THEME_KEY = 'getupcha:theme';

/** `<meta name="theme-color">` per scheme: the page colour (--bg-page) of each. */
export const THEME_COLORS: Record<Theme, string> = { light: '#f7f5f8', dark: '#131115' };

const ORDER: ThemePref[] = ['system', 'light', 'dark'];

export function isThemePref(x: unknown): x is ThemePref {
  return typeof x === 'string' && (ORDER as string[]).includes(x);
}

/** system → light → dark → system */
export function nextThemePref(p: ThemePref): ThemePref {
  return ORDER[(ORDER.indexOf(p) + 1) % ORDER.length];
}

export function resolveTheme(pref: ThemePref, systemDark: boolean): Theme {
  return pref === 'system' ? (systemDark ? 'dark' : 'light') : pref;
}

type KeyValue = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function loadThemePref(storage: KeyValue): ThemePref {
  try {
    const v = storage.getItem(THEME_KEY);
    return isThemePref(v) ? v : 'system';
  } catch {
    return 'system';
  }
}

/** 'system' is the default, so it is stored as "nothing". */
export function saveThemePref(storage: KeyValue, pref: ThemePref): void {
  try {
    if (pref === 'system') storage.removeItem(THEME_KEY);
    else storage.setItem(THEME_KEY, pref);
  } catch {
    /* private mode: just not remembered */
  }
}

/** Sets `data-theme` (resolved) and `data-theme-pref` on <html> and the theme-color meta. */
export function applyTheme(doc: Document, pref: ThemePref, systemDark: boolean): Theme {
  const theme = resolveTheme(pref, systemDark);
  const root = doc.documentElement;
  root.dataset.theme = theme;
  root.dataset.themePref = pref;
  let meta = doc.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = doc.createElement('meta');
    meta.name = 'theme-color';
    doc.head.append(meta);
  }
  meta.content = THEME_COLORS[theme];
  return theme;
}

/**
 * Applies the saved preference now and follows the OS setting live while it is
 * 'system'. Returns the current preference and a setter that saves and applies.
 */
export function initTheme(onChange?: (pref: ThemePref) => void): { pref(): ThemePref; set(p: ThemePref): void } {
  const mq = matchMedia('(prefers-color-scheme: dark)');
  let pref = loadThemePref(localStorage);
  applyTheme(document, pref, mq.matches);
  mq.addEventListener('change', () => {
    applyTheme(document, pref, mq.matches);
    onChange?.(pref);
  });
  return {
    pref: () => pref,
    set(p) {
      pref = p;
      saveThemePref(localStorage, p);
      applyTheme(document, p, mq.matches);
      onChange?.(p);
    },
  };
}
