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
