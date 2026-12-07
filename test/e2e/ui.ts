// UI helpers for the room view: chat and raised hands live in bottom sheets.
import { expect, type Locator, type Page } from '@playwright/test';

/** Sends `text` from the inline chat (always visible under the stage). */
export async function sendChat(page: Page, text: string) {
  await page.fill('#chat-input', text);
  await page.click('#chat-send');
}

/** Host: opens the raised-hands sheet and approves the hand of `who` (a name or the hand's row). */
export async function approveHand(host: Page, who: string | Locator) {
  const row = typeof who === 'string' ? host.locator('#hands li', { hasText: who }) : who;
  await expect(row).toHaveCount(1, { timeout: 15_000 });
  if (!(await host.locator('#hands-sheet').isVisible())) await host.click('#hands-button');
  await row.locator('.approve').click();
  if (await host.locator('#hands-sheet').isVisible()) await host.click('#hands-sheet-close');
}

/** The top screen's 「配信をはじめる」: on to the start step (no room link in the address bar). */
export async function toStartStep(page: Page) {
  await page.click('#start-cta');
  await expect(page.locator('#go')).toBeVisible();
}

/** Opens 「詳細設定」 on the start step or the join screen (name visibility, background, login, tips). */
export async function openAdvanced(page: Page) {
  const advanced = page.locator('#advanced');
  if ((await advanced.getAttribute('open')) === null) await advanced.locator(':scope > summary').click();
}
