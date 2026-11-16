import { describe, expect, it } from 'vitest';
import html from '../index.html?raw';
import manifestText from '../public/manifest.webmanifest?raw';

// The names of every file under public/ (the files the built site ships as they are).
const publicFiles = Object.keys(import.meta.glob('../public/**/*', { query: '?url' })).map((p) =>
  p.replace('../public', ''),
);
const manifest = JSON.parse(manifestText) as Record<string, unknown>;

describe('installable storefront', () => {
  it('links the manifest, the touch icon and the phone meta tags from index.html', () => {
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    expect(html).toContain('rel="apple-touch-icon"');
    expect(html).toContain('name="apple-mobile-web-app-capable"');
    expect(html).toContain('name="apple-mobile-web-app-title"');
  });

  it('has the fields a phone needs to add it to the home screen', () => {
    expect(manifest['name']).toBe("Cassidy's Pizza");
    expect(typeof manifest['short_name']).toBe('string');
    expect(manifest['start_url']).toBe('/');
    expect(manifest['display']).toBe('standalone');
    const theme = /<meta name="theme-color" content="([^"]+)"/.exec(html)?.[1];
    expect(manifest['theme_color']).toBe(theme);
  });

  it('names icons that exist in public/', () => {
    const icons = manifest['icons'] as { src: string }[];
    expect(icons.length).toBeGreaterThan(0);
    for (const icon of icons) expect(publicFiles).toContain(icon.src);
    const touch = /rel="apple-touch-icon" href="([^"]+)"/.exec(html)?.[1] ?? '';
    expect(publicFiles).toContain(touch);
  });

  it('describes the site honestly to search results and link previews (w87)', () => {
    const meta = (attr: 'name' | 'property', key: string) =>
      new RegExp(`<meta ${attr}="${key}" content="([^"]+)"`).exec(html)?.[1];
    const words = "Order pickup or delivery from Cassidy's Pizza.";
    expect(meta('name', 'description')).toBe(words);
    expect(meta('property', 'og:description')).toBe(words);
    expect(meta('property', 'og:title')).toBe(/<title>([^<]+)<\/title>/.exec(html)?.[1]);
    expect(meta('property', 'og:type')).toBe('website');
    // The shop's own icon, by a path on this site: no domain is assumed.
    const image = meta('property', 'og:image') ?? '';
    expect(image).toBe('/icons/icon-512.png');
    expect(publicFiles).toContain(image);
    expect(manifest['description']).toBe(words);
    // Nothing invented: no address, phone number, hours or domain in the page head.
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/\d{3}[-. )]\d{3,4}/);
  });

  it('does not register a service worker (prices and menu always come from the shop)', () => {
    expect(html).not.toContain('serviceWorker');
    expect(publicFiles.some((f) => /(^|\/)(sw|service-worker)[^/]*\.js$/.test(f))).toBe(false);
  });
});
