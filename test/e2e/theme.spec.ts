import { expect, test, type Page } from '@playwright/test';

// Theme: follows the OS by default (live); the button in the settings sheet cycles system → light → dark and is remembered.
/** The theme button lives in the settings sheet (#15). */
async function openSettings(page: Page) {
  if (!(await page.locator('#settings-sheet').isVisible())) await page.click('#settings-button');
}
const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme);
const themeColor = (page: Page) => page.evaluate(() => document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content);
const bodyBg = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);

test('system default follows the emulated prefers-color-scheme, live', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('./');
  await openSettings(page);
  await expect(page.locator('#theme-button')).toHaveAttribute('data-pref', 'system');
  expect(await theme(page)).toBe('light');
  expect(await themeColor(page)).toBe('#f7f5f8');
  expect(await bodyBg(page)).toBe('rgb(247, 245, 248)');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(() => theme(page)).toBe('dark');
  expect(await themeColor(page)).toBe('#131115');
  expect(await bodyBg(page)).toBe('rgb(19, 17, 21)');
});

test('the toggle cycles system → light → dark, sets data-theme and persists over a reload', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('./');
  await openSettings(page);
  const btn = page.locator('#theme-button');
  await expect(btn).toHaveAttribute('aria-label', /Theme|テーマ/);
  await expect(btn).toHaveAttribute('title', /Theme|テーマ/);
  expect(await theme(page)).toBe('dark');

  await btn.click();
  await expect(btn).toHaveAttribute('data-pref', 'light');
  expect(await theme(page)).toBe('light');
  await expect(btn.locator('svg')).toHaveAttribute('data-icon', 'light_mode');
  await page.reload();
  await openSettings(page);
  await expect(page.locator('#theme-button')).toHaveAttribute('data-pref', 'light');
  expect(await theme(page)).toBe('light');
  // A fixed choice ignores the OS.
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(100);
  expect(await theme(page)).toBe('light');

  await page.click('#theme-button');
  await expect(page.locator('#theme-button')).toHaveAttribute('data-pref', 'dark');
  expect(await theme(page)).toBe('dark');
  await page.reload();
  expect(await theme(page)).toBe('dark');

  await openSettings(page);
  await page.click('#theme-button');
  await expect(page.locator('#theme-button')).toHaveAttribute('data-pref', 'system');
  await expect(page.locator('#theme-button svg')).toHaveAttribute('data-icon', 'brightness_auto');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect.poll(() => theme(page)).toBe('light');
  await page.reload();
  expect(await theme(page)).toBe('light');
  expect(await page.evaluate(() => localStorage.getItem('getupcha:theme'))).toBeNull();
});
