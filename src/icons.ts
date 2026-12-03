// Inline Material Symbols (see icon-paths.ts for the license) and icon buttons with i18n labels.
import { ICON_PATHS } from './icon-paths';

export type IconName = keyof typeof ICON_PATHS;

const SVG_NS = 'http://www.w3.org/2000/svg';

/** A decorative 24px icon; the button around it carries the accessible label. */
export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 -960 960 960');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'icon');
  svg.dataset.icon = name;
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', ICON_PATHS[name]);
  svg.append(path);
  return svg;
}

/** Sets the accessible name and the tooltip of an icon-only control. */
export function setLabel(button: HTMLElement, label: string) {
  button.setAttribute('aria-label', label);
  button.title = label;
}

/** Swaps the first icon inside `host`. */
export function setIcon(host: HTMLElement, name: IconName) {
  const cur = host.querySelector('svg.icon');
  if (cur && (cur as SVGElement).dataset.icon === name) return;
  const next = icon(name);
  if (cur) cur.replaceWith(next);
  else host.prepend(next);
}

export function iconButton(name: IconName, label: string, opts: { id?: string; className?: string; hidden?: boolean } = {}): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `icon-btn ${opts.className ?? ''}`.trim();
  if (opts.id) b.id = opts.id;
  if (opts.hidden) b.hidden = true;
  b.append(icon(name));
  setLabel(b, label);
  return b;
}
