// The app mark: a round purple→mint disc (the OG title gradient) with a raised hand
// inside a mint ring (the "speaking" avatar ring). One source for the top bar and the
// favicon / app icons (scripts/render-icons.ts).
import { ICON_PATHS } from './icon-paths';

/** The mark as standalone SVG markup; `id` keeps the gradient id unique per instance on a page. */
export function logoSvg(id = 'gc-logo'): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
    `<defs><linearGradient id="${id}-g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="#8f6bff"/><stop offset="1" stop-color="#4fd8b4"/></linearGradient></defs>` +
    `<circle cx="32" cy="32" r="32" fill="url(#${id}-g)"/>` +
    `<circle cx="32" cy="32" r="25" fill="#1f1830"/>` +
    `<circle cx="32" cy="32" r="22.5" fill="none" stroke="#7fe8c8" stroke-width="2.5"/>` +
    `<g transform="translate(20 19) scale(0.026) translate(0 960)" fill="#f4eeff"><path d="${ICON_PATHS.back_hand}"/></g>` +
    `</svg>`
  );
}

let logoCount = 0;

/** The top-bar logo button ("Home"): 36px mark in a 48px touch target. */
export function logoButton(label: string, onTap: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.id = 'home-logo';
  b.className = 'home-logo';
  b.setAttribute('aria-label', label);
  b.title = label;
  b.innerHTML = logoSvg(`gc-logo-${++logoCount}`);
  const svg = b.querySelector('svg')!;
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  b.onclick = onTap;
  return b;
}
