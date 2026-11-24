import {
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import {
  PHONE_PATTERN_HINT,
  caretAfterDigit,
  editPhoneDigits,
  fitsPhonePattern,
  formatPhonePattern,
  phonePatternDigits,
} from './phonePattern';

type PassThrough = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'value' | 'onChange' | 'type' | 'inputMode' | 'placeholder' | 'autoComplete' | 'defaultValue'
>;
export interface PhonePatternInputProps extends PassThrough {
  /** The number as held by the form: stored E.164, earlier typed text, or the pattern. */
  value: string;
  /** Called with the pattern text (`(831) 555-0142`), or the raw text for a number outside it. */
  onChange: (text: string) => void;
  inputRef?: RefObject<HTMLInputElement | null> | undefined;
}

/** A pasted or scanned number with another country's code: never made into a US number. */
const INTERNATIONAL = /^\s*\+\s*[2-9]/;

/**
 * N-2: a phone box that shows the number in the printed pattern as it is typed. Only digits
 * count, ten at most. A number already held that does not fit the pattern (an international
 * number) is shown as it is and edited without the pattern, for as long as this box is open, so
 * it is never cut short. The caret is put back after the digit it followed, so typing or
 * deleting in the middle does not send it to the end.
 */
export function PhonePatternInput({ value, onChange, inputRef, ...rest }: PhonePatternInputProps) {
  const own = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? own;
  // Once this box holds a number outside the pattern, it stays a plain box.
  const [plain, setPlain] = useState(() => !fitsPhonePattern(value));
  if (!plain && !fitsPhonePattern(value)) setPlain(true);
  const [caret, setCaret] = useState<{ at: number } | undefined>();
  useLayoutEffect(() => {
    const box = ref.current;
    if (!caret || !box || box !== document.activeElement) return;
    box.setSelectionRange(caret.at, caret.at);
  }, [caret, ref]);

  if (plain)
    return (
      <input
        {...rest}
        ref={ref}
        type="tel"
        inputMode="tel"
        autoComplete="off"
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      />
    );

  const digits = phonePatternDigits(value);
  const shown = formatPhonePattern(digits);
  const apply = (next: string, caretDigits: number) => {
    const text = formatPhonePattern(next);
    // A new object each time, so the caret is put back even when the text did not change.
    setCaret({ at: caretAfterDigit(text, caretDigits) });
    if (next !== digits) onChange(text);
  };
  const change = (e: ChangeEvent<HTMLInputElement>) => {
    const text = e.target.value;
    if (INTERNATIONAL.test(text)) {
      setPlain(true);
      onChange(text);
      return;
    }
    const native = e.nativeEvent as Partial<InputEvent>;
    const edit = editPhoneDigits(
      shown,
      text,
      e.target.selectionStart ?? text.length,
      native.inputType === 'deleteContentForward' ? 'forward' : 'backward',
    );
    apply(edit.digits, edit.caret);
  };
  const keyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    rest.onKeyDown?.(e);
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const box = e.currentTarget;
    // A letter, space or punctuation key does nothing; the caret stays.
    if (e.key.length === 1 && !/\d/.test(e.key)) {
      e.preventDefault();
      return;
    }
    if (e.key !== 'Backspace' && e.key !== 'Delete') return;
    const start = box.selectionStart;
    if (start === null || start !== box.selectionEnd) return;
    const forward = e.key === 'Delete';
    const beside = forward ? box.value[start] : box.value[start - 1];
    if (beside === undefined || /\d/.test(beside)) return; // the browser takes that digit
    // Next to a bracket, space or dash: take the digit beyond it.
    e.preventDefault();
    const edit = editPhoneDigits(
      shown,
      box.value.slice(0, forward ? start : start - 1) +
        box.value.slice(forward ? start + 1 : start),
      forward ? start : start - 1,
      forward ? 'forward' : 'backward',
    );
    apply(edit.digits, edit.caret);
  };

  return (
    <input
      {...rest}
      ref={ref}
      type="tel"
      inputMode="numeric"
      autoComplete="off"
      placeholder={PHONE_PATTERN_HINT}
      value={shown}
      onChange={change}
      onKeyDown={keyDown}
    />
  );
}
