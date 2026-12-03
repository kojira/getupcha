// UI helpers for the room view: chat and raised hands live in bottom sheets.
import { expect, type Locator, type Page } from '@playwright/test';

/** Opens the chat sheet (if closed), sends `text`, closes the sheet again. */
export async function sendChat(page: Page, text: string) {
  if (!(await page.locator('#chat-sheet').isVisible())) await page.click('#chat-button');
  await page.fill('#chat-input', text);
  await page.click('#chat-send');
  await page.click('#chat-sheet-close');
}

/** Host: opens the raised-hands sheet and approves the hand of `who` (a name or the hand's row). */
export async function approveHand(host: Page, who: string | Locator) {
  const row = typeof who === 'string' ? host.locator('#hands li', { hasText: who }) : who;
  await expect(row).toHaveCount(1, { timeout: 15_000 });
  if (!(await host.locator('#hands-sheet').isVisible())) await host.click('#hands-button');
  await row.locator('.approve').click();
  if (await host.locator('#hands-sheet').isVisible()) await host.click('#hands-sheet-close');
}
