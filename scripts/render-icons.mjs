// Renders public/favicon.svg and the PNG app icons from the logo in src/logo.ts,
// with the Playwright chromium. Not shipped; run by hand after changing the logo:
//   node scripts/render-icons.mjs
import { writeFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
const { logoSvg } = await vite.ssrLoadModule('/src/logo.ts');
await vite.close();

const svg = logoSvg('gc');
writeFileSync('public/favicon.svg', svg + '\n');

const browser = await chromium.launch();
const page = await browser.newPage();
for (const [file, size, pad] of [
  // iOS fills the corners itself: a full-bleed square with a small margin.
  ['public/apple-touch-icon.png', 180, 0.08],
  ['public/icon-192.png', 192, 0],
  ['public/icon-512.png', 512, 0],
]) {
  const bg = pad ? '#e02635' : 'transparent';
  const inner = Math.round(size * (1 - 2 * pad));
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<html><body style="margin:0;background:${bg};display:grid;place-items:center;width:${size}px;height:${size}px">` +
      `<div style="width:${inner}px;height:${inner}px">${svg.replace('<svg ', '<svg width="100%" height="100%" ')}</div></body></html>`,
  );
  await page.screenshot({ path: file, omitBackground: !pad });
  console.log('wrote', file);
}
await browser.close();
console.log('wrote public/favicon.svg');
