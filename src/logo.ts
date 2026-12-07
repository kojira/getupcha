// The app mark (design #15): a red disc with a white raised hand (stroke). One source for
// the top bar and the favicon / app icons (scripts/render-icons.mjs).
import { ICON_NODES } from './icon-paths';

const HAND = ICON_NODES.back_hand.map(([, a]) => `<path d="${a.d}"/>`).join('');

/** The mark as standalone SVG markup (icons); `id` keeps the gradient id unique per instance on a page. */
export function logoSvg(id = 'gc-logo'): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
    `<defs><radialGradient id="${id}-g" cx="0.3" cy="0.25" r="0.7"><stop offset="0" stop-color="#ef3b4a"/><stop offset="1" stop-color="#e02635"/></radialGradient></defs>` +
    `<circle cx="32" cy="32" r="32" fill="url(#${id}-g)"/>` +
    `<g transform="translate(18 18) scale(1.1667)" fill="none" stroke="#ffffff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${HAND}</g>` +
    `</svg>`
  );
}

/** The hand inside the CSS-drawn mark (.brand-mark), as in the design. */
function markSvg(): string {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${HAND}</svg>`;
}

/** The brand button ("Home"): the 34px mark, and the app name on the pre-room screens. */
export function logoButton(label: string, onTap: () => void, name?: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.id = 'home-logo';
  b.className = 'home-logo';
  b.setAttribute('aria-label', label);
  b.title = label;
  b.innerHTML = `<span class="brand-mark">${markSvg()}</span>`;
  if (name) {
    const n = document.createElement('span');
    n.className = 'brand-name';
    n.textContent = name;
    n.setAttribute('aria-hidden', 'true');
    b.append(n);
  }
  b.onclick = onTap;
  return b;
}
