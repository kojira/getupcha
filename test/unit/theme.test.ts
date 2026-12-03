import { describe, expect, it } from 'vitest';
import { THEME_KEY, isThemePref, loadThemePref, nextThemePref, resolveTheme, saveThemePref } from '../../src/theme';

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

describe('theme', () => {
  it('cycles system → light → dark → system', () => {
    expect(nextThemePref('system')).toBe('light');
    expect(nextThemePref('light')).toBe('dark');
    expect(nextThemePref('dark')).toBe('system');
  });

  it('system follows the OS; light/dark ignore it', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });

  it('remembers the choice; system is the default and is stored as nothing', () => {
    const s = memoryStorage();
    expect(loadThemePref(s)).toBe('system');
    saveThemePref(s, 'dark');
    expect(s.m.get(THEME_KEY)).toBe('dark');
    expect(loadThemePref(s)).toBe('dark');
    saveThemePref(s, 'light');
    expect(loadThemePref(s)).toBe('light');
    saveThemePref(s, 'system');
    expect(s.m.has(THEME_KEY)).toBe(false);
    expect(loadThemePref(s)).toBe('system');
  });

  it('reads junk or a throwing storage as system', () => {
    const s = memoryStorage();
    s.m.set(THEME_KEY, 'purple');
    expect(loadThemePref(s)).toBe('system');
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(loadThemePref(broken)).toBe('system');
    expect(() => saveThemePref(broken, 'dark')).not.toThrow();
    expect(isThemePref('dark')).toBe(true);
    expect(isThemePref(1)).toBe(false);
  });
});
