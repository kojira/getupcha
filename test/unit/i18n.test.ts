import { describe, expect, it } from 'vitest';
import { pickStrings } from '../../src/i18n';

describe('pickStrings', () => {
  it('picks Japanese for ja* and English otherwise, with the same keys', () => {
    const ja = pickStrings('ja-JP');
    const en = pickStrings('en-US');
    expect(ja.newCall).not.toBe(en.newCall);
    expect(pickStrings(undefined)).toBe(en);
    expect(Object.keys(ja).sort()).toEqual(Object.keys(en).sort());
  });

  it('names a guest who typed nothing ななしさん / Anonymous, and labels unnamed listeners from it with their tag', () => {
    expect(pickStrings('ja-JP').defaultGuestName).toBe('ななしさん');
    expect(pickStrings('en-US').defaultGuestName).toBe('Anonymous');
    expect(pickStrings('ja-JP').anonymousLabel('a1b2')).toBe('ななしさん #a1b2');
    expect(pickStrings('en-US').anonymousLabel('a1b2')).toBe('Anonymous #a1b2');
  });
});
