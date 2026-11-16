import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/**
 * Employee POS terminal (BLUEPRINT §13). In development the browser talks to
 * the hub API through the `/v1` proxy, so no CORS is needed and the hub can
 * serve the built app later.
 */
// M10-T03: built for the hub, which serves this app at /pos/; the dev server stays at /.
const devCert = process.env['CASSIDYS_DEV_HTTPS_CERT'];
const devKey = process.env['CASSIDYS_DEV_HTTPS_KEY'];

export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/pos/' : '/',
  plugins: [react()],
  server: {
    port: 5173,
    // Home testing from a second computer: a browser only gives a page from another machine
    // what the POS needs (crypto.randomUUID) over https. Point these at a throwaway
    // certificate and its key (PEM files kept outside the repo). The shop's hub has its own.
    ...(devCert !== undefined && devKey !== undefined
      ? { https: { cert: readFileSync(devCert), key: readFileSync(devKey) } }
      : {}),
    proxy: {
      // CASSIDYS_HUB_URL: the cashier browser tests point a second POS at their own hub.
      '/v1': {
        target: process.env['CASSIDYS_HUB_URL'] ?? 'http://127.0.0.1:4000',
        changeOrigin: false,
        ws: true,
      },
    },
  },
  build: { outDir: 'dist', sourcemap: true },
  test: {
    // The full check runs every package at once; under that load a PostgreSQL or screen test
    // that takes one second alone has passed the default 5 s. The limit is not what a test proves.
    testTimeout: 20_000,
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
  },
}));
