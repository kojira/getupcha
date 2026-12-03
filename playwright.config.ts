import { defineConfig } from '@playwright/test';

const PORT = 5179;

export default defineConfig({
  testDir: 'test/e2e',
  timeout: 90_000,
  use: {
    baseURL: `http://127.0.0.1:${PORT}/nostr-call/`,
    launchOptions: {
      args: [
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
        // Expose real host candidates so pages on one machine can connect without mDNS.
        '--disable-features=WebRtcHideLocalIpsWithMdns',
      ],
    },
  },
  webServer: {
    command: `npx vite --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: `http://127.0.0.1:${PORT}/nostr-call/`,
    reuseExistingServer: false,
  },
});
