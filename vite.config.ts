import { defineConfig } from 'vite';

export default defineConfig({
  base: '/',
  build: { outDir: 'dist' },
  test: { include: ['test/unit/**/*.test.ts'] },
} as any);
