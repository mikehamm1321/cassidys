import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { CustomerSearch } from '@cassidys/contracts';
import { Button } from '@cassidys/ui';
import {
  customerPhonePrefix,
  formatPhoneForDisplay,
  normalizeCustomerPhone,
} from '@cassidys/domain';
import { PhonePatternInput } from './PhonePatternInput';
import { phoneLookupQuery } from './phonePattern';

/** The same pause the sheet's own "Phone lookup" waits before asking the hub. */
export const PHONE_LOOKUP_DEBOUNCE_MS = 200;
/** A short list: more than this and the cashier is asked to keep typing. */
export const PHONE_SUGGESTIONS_SHOWN = 5;

export type PhoneLookup = (phone: string, signal: AbortSignal) => Promise<CustomerSearch>;
type Match = CustomerSearch['customers'][number];

interface PhoneFieldProps {
  label: string;
  /** Accessible name, with the row number. */
  name: string;
  value: string;
  fieldKey: string;
  error?: string | undefined;
  errorId: string;
  /** Off while the form is busy, or when the sheet offers no way to use a customer. */
  enabled: boolean;
  lookup: PhoneLookup;
  /** The customer being edited: never reported as a duplicate of itself. */
  excludeId?: string | undefined;
  onChange: (text: string) => void;
  /** Use an existing customer for the order (the sheet's own "choose a result" path). */
  onUse: (customerId: string) => void;
}

const safe = <T,>(fn: () => T): T | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};
const names = (list: Match[]) => {
  const all = list.map((c) => c.name);
  return all.length <= 1
    ? (all[0] ?? '')
    : `${all.slice(0, -1).join(', ')} and ${all.at(-1) ?? ''}`;
};

/** "…on file for Dana R." (no second full stop after a name that ends in one). */
export const onFileNotice = (list: Match[]) => {
  const text = `This number is already on file for ${names(list)}`;
  return text.endsWith('.') ? text : `${text}.`;
};

/**
 * V-3 (owner, 2026-11-23): the profile form's phone box. From three digits on it asks the hub's
 * existing phone search (the sheet's own call and pause) and lists existing customers under
 * the box; once the number is complete and already on file it says so. A household may share a
 * number, so saving a new customer with it stays possible. When the hub cannot answer the box is
 * an ordinary phone box: no list and no error. Results live in this component only; nothing is
 * logged or kept after the sheet closes.
 */
export function PhoneField(props: PhoneFieldProps) {
  const { label, name, value, fieldKey, error, errorId, enabled, lookup, excludeId } = props;
  // Ask only for what the cashier typed, never for a saved number being shown.
  const [typed, setTyped] = useState<string | undefined>(undefined);
  const [result, setResult] = useState<CustomerSearch | undefined>();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  // N-2: the hub's phone search is given the clean digits of a number in the pattern.
  const query = typed === undefined ? undefined : phoneLookupQuery(typed);
  useEffect(() => {
    setResult(undefined);
    if (!enabled || query === undefined || query.replace(/\D/g, '').length < 3) return;
    // The hub refuses what is not a phone prefix; do not ask it.
    if (safe(() => customerPhonePrefix(query)) === undefined) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      Promise.resolve()
        .then(() => lookup(query, controller.signal))
        .then((answer) => {
          if (!controller.signal.aborted) setResult(answer);
        })
        .catch(() => {
          // Hub away, busy or the session ended: no suggestions, the box keeps working.
          if (!controller.signal.aborted) setResult(undefined);
        });
    }, PHONE_LOOKUP_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, enabled, lookup]);

  const shown = enabled && typed !== undefined && typed === value;
  const prefix = shown ? safe(() => customerPhonePrefix(value)) : undefined;
  const complete = shown ? safe(() => normalizeCustomerPhone(value)) : undefined;
  const others = shown ? (result?.customers ?? []).filter((c) => c.id !== excludeId) : [];
  const onFile = complete ? others.filter((c) => c.phones.some((p) => p.number === complete)) : [];
  const ordered = [...onFile, ...others.filter((c) => !onFile.includes(c))];
  const listed = ordered.slice(0, PHONE_SUGGESTIONS_SHOWN);
  const more =
    ordered.length > listed.length || (shown && others.length > 0 && !!result?.truncated);
  const numberOf = (c: Match) =>
    formatPhoneForDisplay(
      (
        c.phones.find((p) => p.number === complete) ??
        c.phones.find((p) => prefix !== undefined && p.number.startsWith(prefix)) ??
        c.phones[0]
      )?.number ?? '',
    );

  const buttons = () => Array.from(listRef.current?.querySelectorAll('button') ?? []);
  const onBoxKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'ArrowDown') return;
    const first = buttons()[0];
    if (!first) return;
    e.preventDefault();
    first.focus();
  };
  const onListKey = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const all = buttons();
    const at = all.findIndex((b) => b === document.activeElement);
    if (at < 0) return;
    e.preventDefault();
    if (e.key === 'ArrowDown') all[Math.min(at + 1, all.length - 1)]?.focus();
    else if (at === 0) inputRef.current?.focus();
    else all[at - 1]?.focus();
  };

  return (
    <div className="pos-field">
      <label className="pos-field">
        <span>{label}</span>
        <PhonePatternInput
          inputRef={inputRef}
          className="pos-input pos-customer-phone-input"
          maxLength={100}
          value={value}
          aria-label={name}
          data-field={fieldKey}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          style={error ? { borderColor: 'var(--ui-danger)' } : undefined}
          onKeyDown={onBoxKey}
          onChange={(text) => {
            setTyped(text);
            props.onChange(text);
          }}
        />
        {error && (
          <span id={errorId} style={{ color: 'var(--ui-danger)', fontWeight: 600 }}>
            {error}
          </span>
        )}
      </label>
      <div role="status" className="pos-customer-phone-notice">
        {onFile.length > 0 && <p>{onFileNotice(onFile)}</p>}
      </div>
      {onFile.length === 1 && onFile[0] && (
        <Button
          variant="secondary"
          onClick={() => {
            if (onFile[0]) props.onUse(onFile[0].id);
          }}
        >
          Use this customer
        </Button>
      )}
      {onFile.length > 1 && (
        <p className="pos-muted">Choose the customer below, or save a new one with this number.</p>
      )}
      {listed.length > 0 && (
        <ul
          ref={listRef}
          role="list"
          aria-label="Customers with this number"
          className="pos-customer-results pos-customer-phone-matches"
          onKeyDown={onListKey}
        >
          {listed.map((c) => (
            <li key={c.id}>
              <Button
                variant="secondary"
                block
                aria-label={`Use ${c.name}, ${numberOf(c)}`}
                onClick={() => {
                  props.onUse(c.id);
                }}
              >
                <span>
                  {c.name}
                  <small>{numberOf(c)}</small>
                </span>
              </Button>
            </li>
          ))}
        </ul>
      )}
      {listed.length > 0 && more && (
        <p className="pos-muted">More customers match. Keep typing to narrow the list.</p>
      )}
    </div>
  );
}
