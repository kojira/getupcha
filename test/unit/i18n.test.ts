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
});
