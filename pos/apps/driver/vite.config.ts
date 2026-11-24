import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Home testing from a second computer (scripts/home/second-computer.mjs): https with a
// throwaway certificate and its key (PEM files). Without both variables nothing changes.
const devCert = process.env['CASSIDYS_DEV_HTTPS_CERT'];
const devKey = process.env['CASSIDYS_DEV_HTTPS_KEY'];
// M10-T03: built for the hub, which serves this app at /driver/; the dev server stays at /.
export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/driver/' : '/',
  plugins: [react()],
  server: {
    port: 5177,
    strictPort: true,
    ...(devCert !== undefined && devKey !== undefined
      ? { https: { cert: readFileSync(devCert), key: readFileSync(devKey) } }
      : {}),
    proxy: { '/v1': { target: 'http://127.0.0.1:4000', changeOrigin: false, ws: true } },
  },
  build: { outDir: 'dist', sourcemap: true },
  test: {
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
  },
}));
