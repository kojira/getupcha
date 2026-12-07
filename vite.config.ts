import { defineConfig } from 'vite';
import { serviceWorkerPlugin } from './scripts/sw-plugin.ts';

export default defineConfig({
  base: '/',
  build: { outDir: 'dist' },
  plugins: [serviceWorkerPlugin()],
  test: { include: ['test/unit/**/*.test.ts'] },
} as any);
