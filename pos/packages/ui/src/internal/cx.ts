import { TARGET_CLASS, type TargetSize } from '../tokens/tokens';

/** Join class names, dropping falsy parts. */
export function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter((part): part is string => typeof part === 'string' && part !== '').join(' ');
}

/** The class that guarantees the minimum touch size for a given size variant. */
export function targetClass(size: TargetSize = 'md'): string {
  return TARGET_CLASS[size];
}

/** Focusable descendants in DOM order (used by the Sheet focus trap). */
export function focusableWithin(root: HTMLElement): HTMLElement[] {
  const selector = [
    'a[href]',
    'button:not([disabled])',
    'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => el.getAttribute('aria-hidden') !== 'true',
  );
}

export function isDigitKey(key: string): boolean {
  return /^[0-9]$/.test(key);
}
