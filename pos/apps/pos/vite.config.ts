import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/**
 * Employee POS terminal (BLUEPRINT §13). In development the browser talks to
 * the hub API through the `/v1` proxy, so no CORS is needed and the hub can
 * serve the built app later.
 */
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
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
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
  },
});
