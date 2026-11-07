import type { ButtonHTMLAttributes, MouseEvent, ReactNode } from 'react';
import { cx, targetClass } from '../internal/cx';
import type { TargetSize } from '../tokens/tokens';
import './button.css';

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';
export type ButtonSize = TargetSize;

export interface ButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'type' | 'children'
> {
  children?: ReactNode;
  variant?: ButtonVariant | undefined;
  /** md = 56 px, lg = 72 px minimum height. */
  size?: ButtonSize | undefined;
  type?: 'button' | 'submit' | 'reset' | undefined;
  /** Shows a spinner and ignores presses; keeps focus (unlike `disabled`). */
  loading?: boolean | undefined;
  /** Keyboard shortcut hint drawn in the corner, e.g. "F1" or "Ctrl+S". */
  shortcut?: string | undefined;
  /** Icon slot, rendered before the label and hidden from assistive tech. */
  icon?: ReactNode;
  /** Stretch to the container width. */
  block?: boolean | undefined;
}

/** A real `<button>` with touch-sized variants (BLUEPRINT §13.1). */
export function Button({
  children,
  variant = 'secondary',
  size = 'md',
  type = 'button',
  loading = false,
  shortcut,
  icon,
  block = false,
  className,
  onClick,
  ...rest
}: ButtonProps) {
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (loading) {
      event.preventDefault();
      return;
    }
    onClick?.(event);
  };
  return (
    <button
      {...rest}
      type={type}
      className={cx(
        'ui-button',
        `ui-button-${variant}`,
        `ui-button-${size}`,
        targetClass(size),
        block && 'ui-button-block',
        loading && 'ui-button-loading',
        className,
      )}
      aria-busy={loading || undefined}
      aria-disabled={loading || undefined}
      aria-keyshortcuts={shortcut}
      onClick={handleClick}
    >
      {icon !== undefined && (
        <span className="ui-button-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      {children !== undefined && <span className="ui-button-label">{children}</span>}
      {loading && (
        <>
          <span className="ui-button-spinner" aria-hidden="true" />
          <span className="ui-sr-only">Working</span>
        </>
      )}
      {shortcut !== undefined && (
        <kbd className="ui-button-kbd" aria-hidden="true">
          {shortcut}
        </kbd>
      )}
    </button>
  );
}
