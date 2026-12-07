import { defineConfig } from '@playwright/test';

// The service worker exists only in production builds: these tests run against
// `vite preview` of a build in dist-e2e/ (the tests rewrite its sw.js to make an update).
const PORT = 5182;

export default defineConfig({
  testDir: 'test/e2e',
  testMatch: ['**/*.preview.spec.ts', '**/shots-v14.local.spec.ts'],
  timeout: 90_000,
  workers: 1,
  use: {
    baseURL: `http://127.0.0.1:${PORT}/`,
    launchOptions: {
      args: [
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
        '--disable-features=WebRtcHideLocalIpsWithMdns',
      ],
    },
  },
  webServer: {
    command: `npx vite build --outDir dist-e2e --emptyOutDir --logLevel warn && npx vite preview --outDir dist-e2e --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
