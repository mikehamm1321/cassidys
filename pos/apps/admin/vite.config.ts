import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/**
 * Admin console (BLUEPRINT §13.2 "Admin menu editor").
 *
 * In development the browser talks to the hub API through the `/v1` proxy, so
 * no CORS is needed and the app can later be served by the hub itself.
 */
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5174,
    proxy: {
      '/v1': { target: 'http://127.0.0.1:4000', changeOrigin: false },
    },
  },
  build: { outDir: 'dist', sourcemap: true },
  test: {
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
  },
});
