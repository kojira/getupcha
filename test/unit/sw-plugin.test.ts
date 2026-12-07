import { describe, expect, it } from 'vitest';
import { precachePaths, serviceWorkerSource, shellVersion } from '../../scripts/sw-plugin';

describe('precachePaths (service worker asset list)', () => {
  it('takes index.html as /, the built JS/CSS, the icons, the manifest and the sample photos, sorted', () => {
    const files = [
      'index.html',
      'assets/index-abc.js',
      'assets/index-def.css',
      'assets/qrcode-123.js',
      'manifest.webmanifest',
      'favicon.svg',
      'apple-touch-icon.png',
      'icon-192.png',
      'icon-512.png',
      'og.png',
      'CNAME',
      'client-metadata.json',
      'sw.js',
      'assets/photo-999.png',
      'assets/nested/x.js',
      'sample/host.jpg',
      'sample/nested/y.jpg',
      'assets/noto-sans-jp-0-wght-normal-abc.woff2',
    ];
    expect(precachePaths(files)).toEqual([
      '/',
      '/apple-touch-icon.png',
      '/assets/index-abc.js',
      '/assets/index-def.css',
      '/assets/qrcode-123.js',
      '/favicon.svg',
      '/icon-192.png',
      '/icon-512.png',
      '/manifest.webmanifest',
      '/sample/host.jpg',
    ]);
  });
  it('never lists client-metadata.json, sw.js or the OG image', () => {
    const p = precachePaths(['client-metadata.json', 'sw.js', 'og.png', 'CNAME']);
    expect(p).toEqual([]);
  });
});

describe('shellVersion', () => {
  const a = { path: '/', bytes: new TextEncoder().encode('<html>1') };
  const b = { path: '/assets/index-abc.js', bytes: new TextEncoder().encode('x') };
  it('is stable for the same files in any order and changes with any byte or path', () => {
    const v = shellVersion([a, b]);
    expect(v).toMatch(/^[0-9a-f]{16}$/);
    expect(shellVersion([b, a])).toBe(v);
    expect(shellVersion([{ ...a, bytes: new TextEncoder().encode('<html>2') }, b])).not.toBe(v);
    expect(shellVersion([a, { ...b, path: '/assets/index-abd.js' }])).not.toBe(v);
  });
});

describe('serviceWorkerSource', () => {
  it('embeds the version and the list, waits for the page before taking over, and has no runtime caching', () => {
    const src = serviceWorkerSource('0123456789abcdef', ['/', '/assets/index-abc.js']);
    expect(src).toContain('const VERSION = "0123456789abcdef";');
    expect(src).toContain('const SHELL = ["/","/assets/index-abc.js"];');
    // skipWaiting only on the page's message, never on install.
    expect(src.match(/skipWaiting\(\)/g)).toHaveLength(1);
    expect(src).toContain("event.data.type === 'skip-waiting'");
    // No cache writes outside install.
    expect(src).not.toMatch(/\.put\(/);
    expect(src).toContain('url.origin !== self.location.origin');
    expect(() => new Function(src)).not.toThrow();
  });
});
