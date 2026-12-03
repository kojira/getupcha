import { defineConfig } from 'vite';

export default defineConfig({
  base: '/getupcha/',
  build: { outDir: 'dist' },
  test: { include: ['test/unit/**/*.test.ts'] },
} as any);
