import { useEffect, useId, useRef, useState } from 'react';
import {
  ADDRESS_SUGGEST_MIN_CHARS,
  type AddressSuggestResponse,
  type AddressSuggestion,
} from '@cassidys/contracts';

export type Suggest = (text: string, signal: AbortSignal) => Promise<AddressSuggestResponse>;

/** Wait for a short pause in typing before asking, so each keystroke is not a lookup. */
export const SUGGEST_DEBOUNCE_MS = 300;

interface StreetFieldProps {
  label: string;
  /** Accessible name, with the row number. */
  name: string;
  value: string;
  fieldKey: string;
  error?: string | undefined;
  errorId: string;
  enabled: boolean;
  suggest: Suggest;
  onNotConfigured: () => void;
  onChange: (text: string) => void;
  onPick: (suggestion: AddressSuggestion) => void;
}

const rowStyle = { listStyle: 'none', margin: 0 } as const;
const activeStyle = {
  ...rowStyle,
  borderColor: 'var(--ui-focus)',
  background: 'var(--ui-surface-raised)',
} as const;

const line = (s: AddressSuggestion) =>
  [s.city, [s.region, s.postalCode].filter(Boolean).join(' ')].filter(Boolean).join(', ');

/**
 * The street box with suggestions dropping under it as the cashier types (wave 11). Only the
 * typed text goes to the hub. With no lookup service, or when the hub cannot answer, the box
 * is an ordinary text box: typing by hand always works.
 */
export function StreetField(props: StreetFieldProps) {
  const { label, name, value, fieldKey, error, errorId, enabled, suggest } = props;
  const listId = useId();
  const [items, setItems] = useState<AddressSuggestion[]>([]);
  const [active, setActive] = useState(-1);
  const [notice, setNotice] = useState('');
  // Ask only for what the cashier typed, never for a saved address being shown.
  const [typed, setTyped] = useState<string | undefined>(undefined);
  const callbacks = useRef(props);
  callbacks.current = props;

  useEffect(() => {
    setItems([]);
    setActive(-1);
    if (!enabled || typed === undefined || typed.trim().length < ADDRESS_SUGGEST_MIN_CHARS) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      suggest(typed.trim(), controller.signal)
        .then((answer) => {
          if (controller.signal.aborted) return;
          if (answer.status === 'NOT_CONFIGURED') {
            callbacks.current.onNotConfigured();
            return;
          }
          setNotice('');
          setItems(answer.suggestions);
        })
        .catch(() => {
          // Busy, offline or rate-limited: no list, and the box keeps working.
          if (!controller.signal.aborted) setNotice('No suggestions right now. Type the address.');
        });
    }, SUGGEST_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [typed, enabled, suggest]);

  const open = enabled && items.length > 0;
  const choose = (s: AddressSuggestion) => {
    setItems([]);
    setActive(-1);
    setTyped(undefined);
    callbacks.current.onPick(s);
  };
  const optionId = (i: number) => `${listId}-option-${String(i)}`;

  return (
    <div className="pos-field">
      <label className="pos-field">
        <span>{label}</span>
        <input
          className="pos-input"
          type="text"
          role="combobox"
          autoComplete="off"
          aria-label={name}
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listId}
          aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          style={error ? { borderColor: 'var(--ui-danger)' } : undefined}
          data-field={fieldKey}
          maxLength={200}
          value={value}
          onChange={(e) => {
            setTyped(e.target.value);
            props.onChange(e.target.value);
          }}
          onKeyDown={(e) => {
            if (!open) return;
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((i) => (i + 1) % items.length);
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((i) => (i <= 0 ? items.length - 1 : i - 1));
            } else if (e.key === 'Enter' && active >= 0) {
              e.preventDefault();
              const s = items[active];
              if (s) choose(s);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setItems([]);
              setActive(-1);
            }
          }}
        />
        {error && (
          <span id={errorId} style={{ color: 'var(--ui-danger)', fontWeight: 600 }}>
            {error}
          </span>
        )}
      </label>
      <ul
        id={listId}
        role="listbox"
        aria-label={`Suggestions for ${name}`}
        className="pos-customer-results"
        hidden={!open}
      >
        {open &&
          items.map((s, i) => (
            <li
              key={`${s.line1}|${line(s)}`}
              id={optionId(i)}
              role="option"
              aria-selected={i === active}
              className="pos-customer-choice"
              style={i === active ? activeStyle : rowStyle}
              // Keep the cursor in the street box on a mouse press; touch and click pick.
              onMouseDown={(e) => {
                e.preventDefault();
              }}
              onClick={() => {
                choose(s);
              }}
            >
              <span>
                {s.line1}
                {line(s) && <small>{line(s)}</small>}
              </span>
            </li>
          ))}
      </ul>
      {notice && enabled && <p className="pos-muted">{notice}</p>}
    </div>
  );
}
