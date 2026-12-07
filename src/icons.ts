// Inline stroke icons (see icon-paths.ts for the sources and licenses) and icon buttons with i18n labels.
import { ICON_NODES } from './icon-paths';

export type IconName = keyof typeof ICON_NODES;

const SVG_NS = 'http://www.w3.org/2000/svg';

/** A decorative icon (24×24 grid, stroked in currentColor, sized by CSS); the button around it carries the accessible label. */
export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'icon');
  // The bolt is the one filled icon in the design (the tip colour).
  if (name === 'bolt') svg.classList.add('filled');
  svg.dataset.icon = name;
  for (const [tag, attrs] of ICON_NODES[name]) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.append(node);
  }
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
