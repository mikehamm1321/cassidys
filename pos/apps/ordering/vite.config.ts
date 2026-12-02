import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/**
 * The customer storefront (M8-T03b). In development the browser reaches the ordering
 * service through the `/v1` proxy; built, the same service serves these files.
 */
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5180,
    proxy: {
      '/v1': {
        target: process.env['ORDERING_URL'] ?? 'http://127.0.0.1:4100',
        changeOrigin: false,
      },
    },
  },
  build: { outDir: 'dist', sourcemap: false },
  test: {
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
  },
});
