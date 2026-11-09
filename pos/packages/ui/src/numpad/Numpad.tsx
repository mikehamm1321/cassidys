import { Button } from '../button/Button';
import { cx, isDigitKey, targetClass } from '../internal/cx';
import { usePageKeys, type PadKey } from '../internal/usePageKeys';
import './numpad.css';

export interface QuickButton {
  /** Plain label provided by the caller, e.g. "$20". The kit never formats money. */
  label: string;
  /** Digit string the pad reports when pressed, e.g. "2000" for 2000 cents. */
  value: string;
}

export interface NumpadProps {
  /** Digit string (no sign, no decimal point). "" means empty. */
  value: string;
  onChange: (value: string) => void;
  /** Default 9 digits. */
  maxLength?: number | undefined;
  /** Quick-fill buttons shown above the keys. */
  quick?: readonly QuickButton[] | undefined;
  /** Shows an Enter key that calls this with the current value. */
  onEnter?: ((value: string) => void) | undefined;
  enterLabel?: string | undefined;
  label?: string | undefined;
  /** Formatted text to show instead of the raw digits (e.g. "$12.34"). */
  display?: string | undefined;
  displayLabel?: string | undefined;
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
  /** Keep "0" prefixes (default false: typing 5 over "0" gives "5"). */
  allowLeadingZeros?: boolean | undefined;
  /**
   * Take keyboard digits wherever focus is (except text fields), for screens where this
   * pad is the main thing to type, such as the pairing code.
   */
  keyboardAnywhere?: boolean | undefined;
}

export interface AppendDigitOptions {
  maxLength?: number | undefined;
  allowLeadingZeros?: boolean | undefined;
}

/** Pure edit step: append one digit to a digit string. Non-digits are ignored. */
export function appendDigit(
  value: string,
  digit: string,
  options: AppendDigitOptions = {},
): string {
  const { maxLength = 9, allowLeadingZeros = false } = options;
  if (!isDigitKey(digit)) return value;
  if (!allowLeadingZeros && value === '0') return digit;
  if (value.length >= maxLength) return value;
  return value + digit;
}

/** Pure edit step: drop the last digit. */
export function removeLastDigit(value: string): string {
  return value.slice(0, -1);
}

const DIGITS = ['7', '8', '9', '4', '5', '6', '1', '2', '3'] as const;

/** Quantity / cash entry on a digit string. Controlled; keyboard digits work when focused. */
export function Numpad({
  value,
  onChange,
  maxLength = 9,
  quick,
  onEnter,
  enterLabel = 'Enter',
  label = 'Number pad',
  display,
  displayLabel = 'Value',
  placeholder = '0',
  disabled = false,
  allowLeadingZeros = false,
  keyboardAnywhere = false,
}: NumpadProps) {
  const options = { maxLength, allowLeadingZeros };
  const push = (digit: string) => {
    if (disabled) return;
    const next = appendDigit(value, digit, options);
    if (next !== value) onChange(next);
  };
  const backspace = () => {
    if (!disabled && value !== '') onChange(removeLastDigit(value));
  };
  const clear = () => {
    if (!disabled && value !== '') onChange('');
  };
  const enter = () => {
    if (!disabled) onEnter?.(value);
  };

  const onKeyDown = (event: PadKey) => {
    if (disabled) return;
    if (isDigitKey(event.key)) {
      event.preventDefault();
      push(event.key);
    } else if (event.key === 'Backspace') {
      event.preventDefault();
      backspace();
    } else if (event.key === 'Delete' || event.key === 'Escape') {
      event.preventDefault();
      clear();
    } else if (event.key === 'Enter' && onEnter !== undefined) {
      event.preventDefault();
      enter();
    }
  };

  usePageKeys(keyboardAnywhere, onKeyDown);

  const shown = display ?? value;
  const keyClass = cx('ui-key', targetClass('lg'));

  return (
    <div
      className={cx('ui-numpad', disabled && 'ui-numpad-disabled')}
      role="group"
      aria-label={label}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <output
        className={cx('ui-numpad-display', shown === '' && 'ui-numpad-display-empty')}
        aria-label={displayLabel}
      >
        {shown === '' ? placeholder : shown}
      </output>
      {quick !== undefined && quick.length > 0 && (
        <div className="ui-numpad-quick" role="group" aria-label="Quick amounts">
          {quick.map((item) => (
            <Button
              key={`${item.label}:${item.value}`}
              disabled={disabled}
              onClick={() => {
                onChange(item.value);
              }}
            >
              {item.label}
            </Button>
          ))}
        </div>
      )}
      <div className="ui-numpad-keys">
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
      {onEnter !== undefined && (
        <Button variant="primary" size="lg" block disabled={disabled} onClick={enter}>
          {enterLabel}
        </Button>
      )}
    </div>
  );
}
