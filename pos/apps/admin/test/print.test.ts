import { describe, expect, it } from 'vitest';
// The components as text (Vite's ?raw), so the test reads the real class names.
import appSource from '../src/components/App.tsx?raw';
import editorSource from '../src/components/Editor.tsx?raw';
import jumpNavSource from '../src/components/reports/JumpNav.tsx?raw';
import reportsTabSource from '../src/components/ReportsTab.tsx?raw';
import printHeadingSource from '../src/components/reports/PrintHeading.tsx?raw';

/**
 * w89: printing Daily close or Reports must leave out the side menu, the app header, the
 * report jump links and every control. The class names are read from the components, so
 * renaming one without updating src/print.css fails here.
 */
const SOURCES: Record<string, string> = {
  'components/App.tsx': appSource,
  'components/Editor.tsx': editorSource,
  'components/reports/JumpNav.tsx': jumpNavSource,
  'components/ReportsTab.tsx': reportsTabSource,
  'components/reports/PrintHeading.tsx': printHeadingSource,
};
const src = (path: string): string => SOURCES[path] ?? '';

// Vitest hands CSS imports over empty (even ?raw), so the stylesheet is read from disk. This
// app is typed for the browser, hence the small local types for Node's fs and url.
const FS = 'node:fs';
const URL_MODULE = 'node:url';
const fs = (await import(FS)) as { readFileSync: (path: string, encoding: 'utf8') => string };
const url = (await import(URL_MODULE)) as { fileURLToPath: (u: string) => string };
const testFile = url.fileURLToPath(import.meta.url);
const css = fs.readFileSync(testFile.replace(/test[\\/]print\.test\.ts$/, 'src/print.css'), 'utf8');

/** The selectors of the @media print rules that set display: none. */
function hiddenInPrint(): Set<string> {
  const start = css.indexOf('@media print');
  expect(start).toBeGreaterThanOrEqual(0);
  const print = css.slice(start).replace(/\/\*[\s\S]*?\*\//g, '');
  const hidden = new Set<string>();
  for (const m of print.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/display:\s*none/.test(m[2] ?? '')) continue;
    for (const s of (m[1] ?? '').split(',')) hidden.add(s.trim());
  }
  return hidden;
}

/** Every class on the navigation landmarks (aside, nav, header) a component renders. */
function navigationClasses(file: string): string[] {
  const out: string[] = [];
  for (const m of src(file).matchAll(/<(aside|nav|header)\b[^>]*?className="([^"]+)"/gs)) {
    out.push(...(m[2] ?? '').split(/\s+/).filter(Boolean));
  }
  return out;
}

describe('print stylesheet', () => {
  const hidden = hiddenInPrint();

  it.each([
    ['components/App.tsx', ['side', 'side-nav', 'topbar']],
    ['components/Editor.tsx', ['section-nav']],
    ['components/reports/JumpNav.tsx', ['reports-jump']],
  ])('hides the navigation in %s', (file, expected) => {
    const classes = navigationClasses(file);
    // The landmarks are still there under these names (a rename must update print.css).
    for (const name of expected) expect(classes).toContain(name);
    // Each landmark has at least one class the print rules hide.
    for (const m of src(file).matchAll(/<(aside|nav|header)\b[^>]*?className="([^"]+)"/gs)) {
      const own = (m[2] ?? '').split(/\s+/);
      expect(
        own.some((c) => hidden.has(`.${c}`)),
        `<${m[1] ?? ''} className="${m[2] ?? ''}"> in ${file}`,
      ).toBe(true);
    }
  });

  it('hides every control and the date pickers, and every nav element', () => {
    for (const selector of ['button', 'input', 'select', 'textarea', 'nav', '.reports-range'])
      expect(hidden, selector).toContain(selector);
    expect(src('components/ReportsTab.tsx')).toContain('className="reports-range"');
  });

  it('prints black on white and keeps table rows whole', () => {
    const print = css.slice(css.indexOf('@media print'));
    expect(print).toMatch(/color:\s*#000 !important/);
    expect(print).toMatch(/background:\s*#fff !important/);
    expect(print).toMatch(/tr,\s*td,\s*th\s*\{[^}]*break-inside:\s*avoid/);
    expect(print).toMatch(/thead\s*\{[^}]*display:\s*table-header-group/);
  });

  it('is loaded with the app (main.tsx belongs to the shell, so a component imports it)', () => {
    expect(src('components/reports/PrintHeading.tsx')).toContain("import '../../print.css';");
    expect(src('components/ReportsTab.tsx')).toContain("from './reports/PrintHeading'");
    // ReportsTab is part of the app bundle the shell always loads.
    expect(src('components/App.tsx')).toMatch(/import \{ ReportsTab \} from '\.\/ReportsTab'/);
  });
});
