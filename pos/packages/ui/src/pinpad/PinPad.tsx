import { useEffect, useRef, useState } from 'react';
import { Button } from '../button/Button';
import { cx, isDigitKey, targetClass } from '../internal/cx';
import { usePageKeys, type PadKey } from '../internal/usePageKeys';
import './pinpad.css';

export interface PinPadProps {
  /** Called with the entered digits. The pad never stores or logs them beyond its own state. */
  onSubmit: (pin: string) => void;
  /** Default 4. Submit is disabled below this. */
  minLength?: number | undefined;
  /** Default 6. Extra digits are ignored. */
  maxLength?: number | undefined;
  /** Set to a message to show it and clear the entry; set back to null before the next attempt. */
  error?: string | null | undefined;
  label?: string | undefined;
  submitLabel?: string | undefined;
  disabled?: boolean | undefined;
  /** Focus the pad on mount so a physical keypad works without a tap. */
  autoFocus?: boolean | undefined;
  /** Clear the entry after a submit (default true). */
  clearOnSubmit?: boolean | undefined;
  /**
   * Take keyboard digits, Backspace and Enter wherever focus is on the page (except text
   * fields), for screens where the PIN is the only thing to type: tapping a name or the
   * background must not make a keyboard PIN go nowhere.
   */
  keyboardAnywhere?: boolean | undefined;
}

const DIGITS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'] as const;

/** 4–6 digit PIN entry with masked dots and 72 px keys. Keyboard digits work when the pad has focus. */
export function PinPad({
  onSubmit,
  minLength = 4,
  maxLength = 6,
  error,
  label = 'Enter PIN',
  submitLabel = 'Enter',
  disabled = false,
  autoFocus = false,
  clearOnSubmit = true,
  keyboardAnywhere = false,
}: PinPadProps) {
  const [pin, setPin] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const hasError = typeof error === 'string' && error !== '';

  // An error arriving clears the entry, in the render that shows it. (An effect cleared it a
  // moment later: a digit pressed in that moment was wiped along with the old ones, the PIN
  // came up one short, and the submit key stayed off.)
  const [shownError, setShownError] = useState(error);
  if (error !== shownError) {
    setShownError(error);
    if (hasError) setPin('');
  }

  useEffect(() => {
    if (autoFocus) rootRef.current?.focus();
  }, [autoFocus]);

  const canSubmit = !disabled && pin.length >= minLength;

  const push = (digit: string) => {
    if (disabled) return;
    setPin((current) => (current.length >= maxLength ? current : current + digit));
  };
  const backspace = () => {
    setPin((current) => current.slice(0, -1));
  };
  const clear = () => {
    setPin('');
  };
  const submit = () => {
    if (!canSubmit) return;
    onSubmit(pin);
    if (clearOnSubmit) setPin('');
  };

  /** A key from the pad, or from the page with keyboardAnywhere. */
  const onKeyDown = (event: PadKey) => {
    if (disabled) return;
    if (isDigitKey(event.key)) {
      event.preventDefault();
      push(event.key);
    } else if (event.key === 'Backspace') {
      event.preventDefault();
      backspace();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      submit();
    } else if (event.key === 'Escape' || event.key === 'Delete') {
      event.preventDefault();
      clear();
    }
  };

  usePageKeys(keyboardAnywhere, onKeyDown);

  const keyClass = cx('ui-key', targetClass('lg'));

  return (
    <div
      ref={rootRef}
      className={cx('ui-pinpad', disabled && 'ui-pinpad-disabled')}
      role="group"
      aria-label={label}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <div className="ui-pinpad-dots" role="status">
        {Array.from({ length: maxLength }, (_, index) => (
          <span
            key={index}
            className={cx('ui-pinpad-dot', index < pin.length && 'ui-pinpad-dot-filled')}
            aria-hidden="true"
          />
        ))}
        <span className="ui-sr-only">
          {pin.length} of {maxLength} digits entered
        </span>
      </div>
      {hasError && (
        <p className="ui-pinpad-error" role="alert">
          {error}
        </p>
      )}
      <div className="ui-pinpad-keys">
        {DIGITS.map((digit) => (
          <button
            key={digit}
            type="button"
            className={keyClass}
            disabled={disabled}
            onClick={() => {
              push(digit);
            }}
          >
            {digit}
          </button>
        ))}
        <button
          type="button"
          className={cx(keyClass, 'ui-key-secondary')}
          disabled={disabled}
          onClick={clear}
        >
          Clear
        </button>
        <button
          type="button"
          className={keyClass}
          disabled={disabled}
          onClick={() => {
            push('0');
          }}
        >
          0
        </button>
        <button
          type="button"
          className={cx(keyClass, 'ui-key-secondary')}
          disabled={disabled}
          aria-label="Backspace"
          onClick={backspace}
        >
          <span aria-hidden="true">⌫</span>
        </button>
      </div>
      <Button variant="primary" size="lg" block disabled={!canSubmit} onClick={submit}>
        {submitLabel}
      </Button>
    </div>
  );
}
