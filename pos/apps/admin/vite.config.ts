import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// Home testing from a second computer (scripts/home/second-computer.mjs): https with a
// throwaway certificate and its key (PEM files). Without both variables nothing changes.
const devCert = process.env['CASSIDYS_DEV_HTTPS_CERT'];
const devKey = process.env['CASSIDYS_DEV_HTTPS_KEY'];

/**
 * Admin console (BLUEPRINT §13.2 "Admin menu editor").
 *
 * In development the browser talks to the hub API through the `/v1` proxy, so
 * no CORS is needed and the app can later be served by the hub itself.
 */
// M10-T03: built for the hub, which serves this app at /admin/; the dev server stays at /.
export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/admin/' : '/',
  plugins: [react()],
  server: {
    port: 5174,
    ...(devCert !== undefined && devKey !== undefined
      ? { https: { cert: readFileSync(devCert), key: readFileSync(devKey) } }
      : {}),
    proxy: {
      '/v1': {
        target: process.env['CASSIDYS_HUB_URL'] ?? 'http://127.0.0.1:4000',
        changeOrigin: false,
      },
    },
  },
  build: { outDir: 'dist', sourcemap: true },
  test: {
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
  },
}));
