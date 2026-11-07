/**
 * TypeScript mirror of tokens.css. Values here are the source of truth for code
 * (tests, inline sizing maths in apps); the CSS is the source of truth for
 * rendering. `test/tokens.test.ts` fails if the two drift apart.
 */

/** Touch constants (BLUEPRINT §13.1). Pixels. */
export const touch = {
  /** Minimum hit target for anything tappable. */
  minTarget: 56,
  /** Larger target for keypads and primary actions. */
  largeTarget: 72,
  /** Gap between adjacent targets. */
  gap: 8,
} as const;

/** Spacing scale, 8 px base. Pixels. */
export const space = { xs: 4, sm: 8, md: 16, lg: 24, xl: 32, xxl: 48 } as const;

/** Corner radii. Pixels. */
export const radius = { sm: 6, md: 10, lg: 16 } as const;

/** Type scale readable at arm's length; `md` is body copy. Pixels. */
export const typeScale = { xs: 14, sm: 16, md: 18, lg: 22, xl: 28, xxl: 40 } as const;

export const fonts = {
  sans: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
  mono: 'ui-monospace, Consolas, monospace',
} as const;

export type ColorRole =
  | 'surface'
  | 'surface-raised'
  | 'surface-sunken'
  | 'text'
  | 'text-muted'
  | 'line'
  | 'line-strong'
  | 'accent'
  | 'accent-text'
  | 'accent-soft'
  | 'danger'
  | 'danger-text'
  | 'danger-soft'
  | 'warning'
  | 'warning-text'
  | 'warning-soft'
  | 'success'
  | 'success-text'
  | 'success-soft'
  | 'info'
  | 'info-soft'
  | 'focus'
  | 'selected'
  | 'selected-text'
  | 'backdrop'
  | 'shadow';

/** Default (light) palette: warm paper and near-black ink, chosen for glare. */
export const lightColors: Readonly<Record<ColorRole, string>> = {
  surface: '#f6f3ee',
  'surface-raised': '#ffffff',
  'surface-sunken': '#ebe6de',
  text: '#1d1a17',
  'text-muted': '#5f574e',
  line: '#d9d2c8',
  'line-strong': '#a79e92',
  accent: '#b5321f',
  'accent-text': '#ffffff',
  'accent-soft': '#f8e3df',
  danger: '#b00020',
  'danger-text': '#ffffff',
  'danger-soft': '#fdecef',
  warning: '#9a5b00',
  'warning-text': '#ffffff',
  'warning-soft': '#fff1d6',
  success: '#2e7d32',
  'success-text': '#ffffff',
  'success-soft': '#e7f3e8',
  info: '#1f5fbf',
  'info-soft': '#eef2f8',
  focus: '#1f5fbf',
  selected: '#1d1a17',
  'selected-text': '#ffffff',
  backdrop: 'rgba(29, 26, 23, 0.55)',
  shadow: '0 8px 24px rgba(29, 26, 23, 0.18)',
};

/** Optional dark palette (`<html data-theme="dark">`), for the kitchen display at night. */
export const darkColors: Readonly<Record<ColorRole, string>> = {
  surface: '#15181c',
  'surface-raised': '#1f242a',
  'surface-sunken': '#0e1013',
  text: '#f3efe9',
  'text-muted': '#b3aba1',
  line: '#343b44',
  'line-strong': '#5a6470',
  accent: '#e4553f',
  'accent-text': '#15181c',
  'accent-soft': '#3a211d',
  danger: '#ff5c6c',
  'danger-text': '#15181c',
  'danger-soft': '#3b1a20',
  warning: '#f2b544',
  'warning-text': '#15181c',
  'warning-soft': '#3a2c10',
  success: '#5ccb65',
  'success-text': '#15181c',
  'success-soft': '#173a1c',
  info: '#6ea8ff',
  'info-soft': '#1b2a44',
  focus: '#8fc0ff',
  selected: '#f3efe9',
  'selected-text': '#15181c',
  backdrop: 'rgba(0, 0, 0, 0.65)',
  shadow: '0 8px 24px rgba(0, 0, 0, 0.5)',
};

function colorVariables(palette: Readonly<Record<ColorRole, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [role, value] of Object.entries(palette)) out[`--ui-${role}`] = value;
  return out;
}

const px = (n: number): string => `${n}px`;

/** Every custom property declared on `:root` in tokens.css, with its value. */
export const cssVariables: Readonly<Record<string, string>> = {
  ...colorVariables(lightColors),
  '--ui-space-xs': px(space.xs),
  '--ui-space-sm': px(space.sm),
  '--ui-space-md': px(space.md),
  '--ui-space-lg': px(space.lg),
  '--ui-space-xl': px(space.xl),
  '--ui-space-xxl': px(space.xxl),
  '--ui-radius-sm': px(radius.sm),
  '--ui-radius-md': px(radius.md),
  '--ui-radius-lg': px(radius.lg),
  '--ui-font-sans': fonts.sans,
  '--ui-font-mono': fonts.mono,
  '--ui-text-xs': px(typeScale.xs),
  '--ui-text-sm': px(typeScale.sm),
  '--ui-text-md': px(typeScale.md),
  '--ui-text-lg': px(typeScale.lg),
  '--ui-text-xl': px(typeScale.xl),
  '--ui-text-xxl': px(typeScale.xxl),
  '--ui-target': px(touch.minTarget),
  '--ui-target-lg': px(touch.largeTarget),
  '--ui-gap': px(touch.gap),
};

/** Every custom property declared under `[data-theme='dark']` in tokens.css. */
export const darkCssVariables: Readonly<Record<string, string>> = colorVariables(darkColors);

/** `var(--ui-…)` strings for the few tokens apps need in inline styles. */
export const cssVar = {
  target: 'var(--ui-target)',
  targetLg: 'var(--ui-target-lg)',
  gap: 'var(--ui-gap)',
} as const;

/** Class names that carry the minimum-size guarantee (see tokens.css). */
export const TARGET_CLASS = { md: 'ui-target', lg: 'ui-target-lg' } as const;
export type TargetSize = keyof typeof TARGET_CLASS;
