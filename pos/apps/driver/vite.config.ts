import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
// M10-T03: built for the hub, which serves this app at /driver/; the dev server stays at /.
export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/driver/' : '/',
  plugins: [react()],
  server: {
    port: 5177,
    strictPort: true,
    proxy: { '/v1': { target: 'http://127.0.0.1:4000', changeOrigin: false, ws: true } },
  },
  build: { outDir: 'dist', sourcemap: true },
  test: {
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
  },
}));
