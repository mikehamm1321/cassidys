import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/**
 * `@cassidys/ui` has no app of its own; this config serves two things:
 *  - `pnpm --filter @cassidys/ui dev` opens the component gallery (gallery/index.html),
 *    a plain Vite page that renders every component in every state (M3-T05).
 *  - `pnpm --filter @cassidys/ui test` runs the jsdom component tests.
 * The gallery is deliberately not part of the root turbo pipeline.
 */
export default defineConfig({
  plugins: [react()],
  server: { port: 5175, open: '/gallery/' },
  build: {
    outDir: 'dist/gallery',
    sourcemap: true,
    rolldownOptions: { input: 'gallery/index.html' },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
  },
});
