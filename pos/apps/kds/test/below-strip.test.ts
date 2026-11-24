import { describe, expect, it } from 'vitest';
import { STRIP_HEIGHT } from '../src/layout';

// The stylesheet's text, read from disk. The kitchen app has no Node types and vitest blanks
// CSS imports, so Node's modules are loaded by name and given the two signatures used here.
interface NodeFs {
  readFileSync: (path: URL, encoding: 'utf8') => string;
}
interface NodeUrl {
  URL: typeof URL;
}
const [fsName, urlName] = ['node:fs', 'node:url'];
const { readFileSync } = (await import(/* @vite-ignore */ fsName)) as NodeFs;
// jsdom replaces the global URL; Node's own is needed for a file path.
const { URL: FileUrl } = (await import(/* @vite-ignore */ urlName)) as NodeUrl;
const css = readFileSync(new FileUrl('../src/kds.css', import.meta.url), 'utf8');

/**
 * N-10 (2026-11-24): the "N more tickets below" strip covered the first row's Start and Bump at
 * 1024 x 768. jsdom has no layout, so this pins the rule that gives the strip its room while it
 * shows; the browser check is in docs/audits/UI_REVIEW_2026-11.md (N-10).
 */

describe('the more-below strip leaves the tickets’ buttons clear', () => {
  it('the strip is the touch minimum, the same height the layout counts with', () => {
    expect(css).toMatch(new RegExp(`--kds-strip: ${String(STRIP_HEIGHT)}px;`));
  });

  it('while the strip shows, a ticket is shorter by the strip and a gap', () => {
    expect(css).toMatch(
      /\.kds-app:has\(\.kds-below\) \.kds-ticket \{\s*height: max\(360px, calc\(100dvh - 290px - var\(--kds-strip\) - 16px\)\);/,
    );
  });

  it('the strip keeps its place at the foot of the screen', () => {
    expect(css).toMatch(/\.kds-below \{\s*position: fixed;\s*left: 0;\s*right: 0;\s*bottom: 0;/);
  });
});
