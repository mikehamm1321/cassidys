import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  bpsToPercent,
  centsToDollars,
  parseMoney,
  percentToBps,
  type MoneyRules,
} from '../model/money';
import type { Issue } from '../model/issues';

/**
 * Touch-first form controls (BLUEPRINT §13.1: targets ≥ 56 px, plain labels,
 * errors that say what to do). Every control is labelled so the owner can
 * tap the label and tests can find the input by it.
 */

/**
 * The menu editor opened by someone who may look but not change it (no MENU_EDIT), or a
 * published version. Rows still open and close and the search still finds; inside a row
 * every control is disabled, and Add and Remove are not offered.
 */
const ReadOnlyContext = createContext(false);
export const EditorReadOnly = ReadOnlyContext.Provider;
export function useEditorReadOnly(): boolean {
  return useContext(ReadOnlyContext);
}

interface LabelProps {
  label: string;
  hint?: string;
  error?: string | undefined;
  children: ReactNode;
  compact?: boolean;
}

export function Field({ label, hint, error, children, compact = false }: LabelProps) {
  return (
    <label
      className={`field${compact ? ' field-compact' : ''}${error === undefined ? '' : ' field-error'}`}
    >
      <span className="field-label">{label}</span>
      {children}
      {hint !== undefined && <span className="field-hint">{hint}</span>}
      {error !== undefined && (
        <span className="field-problem" role="alert">
          {error}
        </span>
      )}
    </label>
  );
}

interface TextFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  hint?: string;
  multiline?: boolean;
  compact?: boolean;
  mono?: boolean;
  /** Shown but not editable (an id on the live menu). */
  readOnly?: boolean;
}

export function TextField(props: TextFieldProps) {
  const { label, value, onChange, placeholder, hint, multiline = false, compact = false } = props;
  const className = props.mono === true ? 'input mono' : 'input';
  return (
    <Field label={label} {...(hint === undefined ? {} : { hint })} compact={compact}>
      {multiline ? (
        <textarea
          className={className}
          value={value}
          rows={2}
          {...(placeholder === undefined ? {} : { placeholder })}
          onChange={(e) => {
            onChange(e.target.value);
          }}
        />
      ) : (
        <input
          className={className}
          type="text"
          value={value}
          readOnly={props.readOnly === true}
          {...(placeholder === undefined ? {} : { placeholder })}
          onChange={(e) => {
            onChange(e.target.value);
          }}
        />
      )}
    </Field>
  );
}

interface NumberFieldProps {
  label: string;
  value: number | null;
  onChange: (value: number | null) => void;
  /** Blank is allowed and reported as null. */
  allowBlank?: boolean;
  min?: number;
  hint?: string;
  compact?: boolean;
}

/** Whole numbers only (sort orders, counts). */
export function NumberField(props: NumberFieldProps) {
  const { label, value, onChange, allowBlank = false, min, hint, compact = false } = props;
  const [text, setText] = useState(value === null ? '' : String(value));
  const [error, setError] = useState<string | undefined>(undefined);
  useEffect(() => {
    const shown = value === null ? '' : String(value);
    if (text.trim() !== shown && !(text.trim() === '' && value === null)) setText(shown);
  }, [value]);
  return (
    <Field label={label} {...(hint === undefined ? {} : { hint })} error={error} compact={compact}>
      <input
        className="input input-number"
        type="text"
        inputMode="numeric"
        value={text}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          if (next.trim() === '') {
            if (allowBlank) {
              setError(undefined);
              onChange(null);
            } else setError('Enter a whole number');
            return;
          }
          if (!/^-?\d+$/.test(next.trim())) {
            setError('Whole numbers only');
            return;
          }
          const n = Number(next.trim());
          if (min !== undefined && n < min) {
            setError(`Must be at least ${min}`);
            return;
          }
          setError(undefined);
          onChange(n);
        }}
      />
    </Field>
  );
}

interface MoneyFieldProps {
  label: string;
  /** Integer cents; `undefined` shows blank (only meaningful with `allowBlank`). */
  cents: number | undefined;
  onChange: (cents: number | undefined) => void;
  /** Empty is allowed and reported as `undefined`; otherwise empty is an error. */
  allowBlank?: boolean;
  /** Minus amounts are allowed. */
  allowNegative?: boolean;
  /** The largest amount, in cents; more shows "Must be at most $…". */
  max?: number;
  placeholder?: string;
  hint?: string;
  compact?: boolean;
  /**
   * Every keystroke's text, valid or not: a form that must know whether anything was typed
   * (to ask before leaving) cannot tell from `cents`, which keeps its last good value.
   */
  onTextChange?: (text: string) => void;
}

/** "pep, roni" → ["pep", "roni"]: comma-separated, trimmed, empties dropped. */
export function parseAliases(text: string): string[] {
  return text
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/**
 * Other names callers use for an entry (M7-T02), typed as a comma list. The typed text
 * is kept as the owner types it (a trailing comma stays); the document gets the parsed
 * list. A change from outside (undo, reload) replaces the text.
 */
export function AliasesField(props: {
  label: string;
  value: readonly string[];
  onChange: (aliases: string[]) => void;
  compact?: boolean;
  hint?: string;
}) {
  const { label, value, onChange, compact = false, hint } = props;
  const [text, setText] = useState(value.join(', '));
  const joined = value.join('\n');
  useEffect(() => {
    if (parseAliases(text).join('\n') !== joined)
      setText(joined.split('\n').filter(Boolean).join(', '));
  }, [joined, text]);
  return (
    <TextField
      label={label}
      compact={compact}
      value={text}
      // A sample in every table row would read as real data; full fields only.
      {...(compact ? {} : { placeholder: 'pep, roni' })}
      {...(hint === undefined ? {} : { hint })}
      onChange={(next) => {
        setText(next);
        onChange(parseAliases(next));
      }}
    />
  );
}

/**
 * Which money fields in a form hold text that is not a valid amount. Each MoneyField (and
 * PercentField, IdField) reports
 * to the nearest group (context); a form asks `check()` before it saves, so a cleared price
 * or "1,2O4.50" can never save the last value that happened to parse.
 */
export class MoneyFieldGroup {
  private readonly fields = new Map<string, MoneyFieldEntry>();
  private readonly listeners = new Set<() => void>();
  /**
   * Fields that closed (their row collapsed, their tab was left) while holding text that was
   * not valid: the model kept the value before it, and nothing on screen says so any more
   * (R-79). Kept until the next `check()` has told the person once.
   */
  private readonly closed = new Map<string, ClosedField>();
  private closedNotice: string | undefined;
  private readonly remembersClosed: boolean;

  /**
   * `remembersClosed`: for a form whose fields can close while the form stays open (the menu
   * editor). A form whose fields only go away with their row (a removed batch) leaves it off.
   */
  constructor(options: { remembersClosed?: boolean } = {}) {
    this.remembersClosed = options.remembersClosed ?? false;
  }

  /** @internal MoneyField registers itself while mounted. */
  set(id: string, entry: MoneyFieldEntry): void {
    this.fields.set(id, entry);
    // The same field back at once (a development double mount) never closed.
    this.closed.delete(id);
  }
  /** @internal */
  delete(id: string): void {
    const field = this.fields.get(id);
    this.fields.delete(id);
    if (!this.remembersClosed || !field?.invalid()) return;
    this.closed.set(id, { label: field.label(), text: field.text() });
  }

  /** A fresh document was loaded: what closed fields held belongs to the old one. */
  forgetClosed(): void {
    this.closed.clear();
    this.closedNotice = undefined;
    this.validityChanged();
  }

  /** True while some field holds text that is not a valid amount, or closed holding it. */
  get hasInvalid(): boolean {
    for (const f of this.fields.values()) if (f.invalid()) return true;
    return this.closed.size > 0;
  }

  /**
   * Before saving: true when every amount is valid. Otherwise every invalid field shows its
   * message, the first one on the page gets the focus, and the save must not go ahead.
   *
   * With every field on screen valid, a field that closed while it was not valid holds the
   * save once: `firstNotice()` names it and what was typed. The next save goes ahead, because
   * the person now knows the value before it was kept.
   */
  check(): boolean {
    const bad = [...this.fields.values()].filter((f) => f.invalid());
    if (bad.length === 0) {
      this.closedNotice = this.closed.size === 0 ? undefined : closedNotice(this.closed.values());
      if (this.closedNotice === undefined) return true;
      this.closed.clear();
      for (const l of this.listeners) l();
      this.validityChanged();
      return false;
    }
    for (const f of bad) f.reveal();
    const inputs = bad.map((f) => f.input()).filter((i): i is HTMLInputElement => i !== null);
    inputs.sort((a, b) =>
      a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
    );
    inputs[0]?.focus();
    for (const l of this.listeners) l();
    return false;
  }

  /** The message of the first invalid field on the page, if any. */
  firstReason(): string | undefined {
    const bad = [...this.fields.values()].filter((f) => f.invalid());
    bad.sort((a, b) => {
      const x = a.input();
      const y = b.input();
      if (x === null || y === null) return 0;
      return x.compareDocumentPosition(y) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });
    return bad[0]?.reason();
  }

  /**
   * The banner text of the first invalid field on the page that has its own, if any; or,
   * when the last `check()` was held only by fields that had closed, the text naming them.
   */
  firstNotice(): string | undefined {
    const bad = [...this.fields.values()].filter((f) => f.invalid());
    if (bad.length === 0) return this.closedNotice;
    bad.sort((a, b) => {
      const x = a.input();
      const y = b.input();
      if (x === null || y === null) return 0;
      return x.compareDocumentPosition(y) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });
    return bad[0]?.notice;
  }

  /** Called after a blocked `check()` (a form can say why nothing was saved). */
  onBlocked(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private readonly validityListeners = new Set<() => void>();

  /** Called whenever a field's text turns valid or not valid (after it has rendered). */
  onValidity(listener: () => void): () => void {
    this.validityListeners.add(listener);
    return () => {
      this.validityListeners.delete(listener);
    };
  }

  /** @internal MoneyField says its validity may have changed. */
  validityChanged(): void {
    for (const l of this.validityListeners) l();
  }
}

/**
 * Whether some field in `group` holds text that is not a valid amount, kept up to date: a
 * form whose model keeps the last good amount uses it to know something unsaved was typed.
 */
export function useInvalidAmounts(group: MoneyFieldGroup): boolean {
  const [invalid, setInvalid] = useState(false);
  useEffect(
    () =>
      group.onValidity(() => {
        setInvalid(group.hasInvalid);
      }),
    [group],
  );
  return invalid;
}

interface ClosedField {
  label: string;
  text: string;
}

/** What to say after a save was held for fields that closed while they were not valid. */
function closedNotice(fields: Iterable<ClosedField>): string {
  const list = [...fields].map((f) =>
    f.text.trim() === '' ? `${f.label} (left empty)` : `"${f.text}" in ${f.label}`,
  );
  const one = list.length === 1;
  return (
    `${list.join('; ')} ${one ? 'was' : 'were'} not saved. ${one ? 'It was' : 'They were'} ` +
    `not valid when the field closed, so the ${one ? 'value' : 'values'} from before ` +
    `${one ? 'is' : 'are'} kept. Open the field to fix ${one ? 'it' : 'them'}, or save again ` +
    `to go on without ${one ? 'it' : 'them'}.`
  );
}

interface MoneyFieldEntry {
  invalid: () => boolean;
  reason: () => string | undefined;
  reveal: () => void;
  input: () => HTMLInputElement | null;
  /** The field's name and what it holds now, for a field that closes while not valid. */
  label: () => string;
  text: () => string;
  /** The banner after a blocked save, when not the amount one (an id field). */
  notice?: string;
}

const EMPTY_SLOT = {
  position: 'absolute',
  width: 1,
  height: 1,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
} as const;

/**
 * The group a MoneyField reports to when no form put it in one: the menu editor, whose
 * fields sit deep in sections and whose Save lives in the app header (useMenuEditor checks it).
 */
export const menuEditorMoneyFields = new MoneyFieldGroup({ remembersClosed: true });
const MoneyFieldGroupContext = createContext<MoneyFieldGroup>(menuEditorMoneyFields);

/** Puts every MoneyField inside into `group` (a form of its own, like the settlement entry). */
export function MoneyFieldScope({
  group,
  children,
}: {
  group: MoneyFieldGroup;
  children: ReactNode;
}) {
  return (
    <MoneyFieldGroupContext.Provider value={group}>{children}</MoneyFieldGroupContext.Provider>
  );
}

/** A group for one form, kept for the form's lifetime. */
export function useMoneyFieldGroup(options?: { remembersClosed?: boolean }): MoneyFieldGroup {
  const [group] = useState(() => new MoneyFieldGroup(options));
  return group;
}

/**
 * Dollars typed as text ("12.50"), stored as integer cents. Never goes through a float.
 * While the text is not a valid amount the model keeps its last value, and the field tells
 * its group so the form will not save; the message shows after leaving the field or after a
 * blocked save, linked to the input and read out politely.
 */
export function MoneyField(props: MoneyFieldProps) {
  const {
    label,
    cents,
    onChange,
    allowBlank = false,
    allowNegative = false,
    max,
    placeholder,
    hint,
    compact = false,
    onTextChange,
  } = props;
  const rules: MoneyRules = {
    required: !allowBlank,
    allowNegative,
    ...(max === undefined ? {} : { maxCents: max }),
  };
  const [text, setText] = useState(cents === undefined ? '' : centsToDollars(cents));
  const [touched, setTouched] = useState(false);
  const parsed = parseMoney(text, rules);
  const error = parsed.ok ? undefined : parsed.reason;
  const shown = touched ? error : undefined;
  const id = useId();
  const errorId = `${id}-problem`;
  const hintId = `${id}-hint`;
  const inputRef = useRef<HTMLInputElement>(null);
  const errorRef = useRef(error);
  errorRef.current = error;
  const shownRef = useRef({ label, text });
  shownRef.current = { label, text };
  const group = useContext(MoneyFieldGroupContext);
  useEffect(() => {
    group.set(id, {
      invalid: () => errorRef.current !== undefined,
      reason: () => errorRef.current,
      reveal: () => {
        setTouched(true);
      },
      input: () => inputRef.current,
      label: () => shownRef.current.label,
      text: () => shownRef.current.text,
    });
    return () => {
      group.delete(id);
      group.validityChanged();
    };
  }, [group, id]);
  useEffect(() => {
    group.validityChanged();
  }, [group, error]);
  useEffect(() => {
    // A change from outside (undo, reload, another field) replaces the text.
    const now = parseMoney(text, rules);
    const current = now.ok ? now.cents : undefined;
    if (current !== cents) setText(cents === undefined ? '' : centsToDollars(cents));
  }, [cents]);
  const describedBy = [hint === undefined ? '' : hintId, shown === undefined ? '' : errorId]
    .filter(Boolean)
    .join(' ');
  return (
    <label
      className={`field${compact ? ' field-compact' : ''}${shown === undefined ? '' : ' field-error'}`}
    >
      <span className="field-label">{label}</span>
      <span className="money-input">
        <span className="money-symbol" aria-hidden="true">
          $
        </span>
        <input
          ref={inputRef}
          className="input input-money"
          type="text"
          inputMode="decimal"
          value={text}
          aria-label={label}
          aria-invalid={shown === undefined ? undefined : true}
          {...(describedBy === '' ? {} : { 'aria-describedby': describedBy })}
          {...(placeholder === undefined ? {} : { placeholder })}
          onBlur={() => {
            setTouched(true);
          }}
          onChange={(e) => {
            const next = e.target.value;
            setText(next);
            onTextChange?.(next);
            const result = parseMoney(next, rules);
            // Before the model hears: a change that replaces this field (a row keyed by what
            // was typed) must find it as it now is, not as it last rendered.
            errorRef.current = result.ok ? undefined : result.reason;
            shownRef.current = { label, text: next };
            if (result.ok) onChange(result.cents);
          }}
        />
      </span>
      {hint !== undefined && (
        <span className="field-hint" id={hintId}>
          {hint}
        </span>
      )}
      {/* Always in the page, so a message appearing in it is announced; empty, it takes no room. */}
      <span
        id={errorId}
        className={shown === undefined ? 'field-problem-slot' : 'field-problem'}
        aria-live="polite"
        {...(shown === undefined ? { style: EMPTY_SLOT } : {})}
      >
        {shown ?? ''}
      </span>
    </label>
  );
}

interface PercentFieldProps {
  label: string;
  bps: number;
  onChange: (bps: number) => void;
  hint?: string;
  compact?: boolean;
}

/**
 * Percent typed as text ("8.25"), stored as basis points (825). Like MoneyField it reports to
 * the nearest group: a tax rate typed "9.725" or emptied keeps its last good value in the
 * model, so Save must be held up until the field is fixed.
 */
export function PercentField({ label, bps, onChange, hint, compact = false }: PercentFieldProps) {
  const [text, setText] = useState(bpsToPercent(bps).replace('%', ''));
  // Shown as soon as something is typed (as before), or after a blocked save.
  const [touched, setTouched] = useState(false);
  const parsed = percentToBps(text);
  const error = parsed.ok ? undefined : parsed.reason;
  const shown = touched ? error : undefined;
  const id = useId();
  const errorId = `${id}-problem`;
  const hintId = `${id}-hint`;
  const inputRef = useRef<HTMLInputElement>(null);
  const errorRef = useRef(error);
  errorRef.current = error;
  const shownRef = useRef({ label, text });
  shownRef.current = { label, text };
  const group = useContext(MoneyFieldGroupContext);
  useEffect(() => {
    group.set(id, {
      invalid: () => errorRef.current !== undefined,
      reason: () => errorRef.current,
      reveal: () => {
        setTouched(true);
      },
      input: () => inputRef.current,
      label: () => shownRef.current.label,
      text: () => shownRef.current.text,
    });
    return () => {
      group.delete(id);
      group.validityChanged();
    };
  }, [group, id]);
  useEffect(() => {
    group.validityChanged();
  }, [group, error]);
  useEffect(() => {
    // A change from outside (undo, reload) replaces the text.
    const now = percentToBps(text);
    if (!now.ok || now.bps !== bps) setText(bpsToPercent(bps).replace('%', ''));
  }, [bps]);
  const describedBy = [hint === undefined ? '' : hintId, shown === undefined ? '' : errorId]
    .filter(Boolean)
    .join(' ');
  return (
    <label
      className={`field${compact ? ' field-compact' : ''}${shown === undefined ? '' : ' field-error'}`}
    >
      <span className="field-label">{label}</span>
      <span className="money-input">
        <input
          ref={inputRef}
          className="input input-money"
          type="text"
          inputMode="decimal"
          value={text}
          aria-label={label}
          aria-invalid={shown === undefined ? undefined : true}
          {...(describedBy === '' ? {} : { 'aria-describedby': describedBy })}
          onChange={(e) => {
            const next = e.target.value;
            setText(next);
            setTouched(true);
            const result = percentToBps(next);
            errorRef.current = result.ok ? undefined : result.reason;
            shownRef.current = { label, text: next };
            if (result.ok) onChange(result.bps);
          }}
        />
        <span className="money-symbol" aria-hidden="true">
          %
        </span>
      </span>
      {hint !== undefined && (
        <span className="field-hint" id={hintId}>
          {hint}
        </span>
      )}
      <span
        id={errorId}
        className={shown === undefined ? 'field-problem-slot' : 'field-problem'}
        aria-live="polite"
        {...(shown === undefined ? { style: EMPTY_SLOT } : {})}
      >
        {shown ?? ''}
      </span>
    </label>
  );
}

export const ID_FIELD_BLOCKED = 'An id cannot be used. Fix the highlighted field, then save.';

/** Says why an id may not be used, or undefined when it may. */
export type IdCheck = (id: string) => string | undefined;

/**
 * A menu id. Fixed (read only) once it is on the live menu; a new row's id is editable but an
 * id used before is refused: the model keeps its last accepted id, and the field reports to
 * the editor's group so Save is held up until it is fixed (audit A9-02).
 */
export function IdField(props: {
  label: string;
  value: string;
  onChange: (id: string) => void;
  fixed: boolean;
  refuse: IdCheck;
  compact?: boolean;
  placeholder?: string;
}) {
  const { label, value, onChange, fixed, refuse, compact = false, placeholder } = props;
  const [text, setText] = useState(value);
  const error = fixed || text === value ? undefined : refuse(text);
  const id = useId();
  const errorId = `${id}-problem`;
  const hintId = `${id}-hint`;
  const inputRef = useRef<HTMLInputElement>(null);
  const errorRef = useRef(error);
  errorRef.current = error;
  const shownRef = useRef({ label, text });
  shownRef.current = { label, text };
  const group = useContext(MoneyFieldGroupContext);
  useEffect(() => {
    group.set(id, {
      invalid: () => errorRef.current !== undefined,
      reason: () => errorRef.current,
      reveal: () => undefined,
      input: () => inputRef.current,
      label: () => shownRef.current.label,
      text: () => shownRef.current.text,
      notice: ID_FIELD_BLOCKED,
    });
    return () => {
      group.delete(id);
      group.validityChanged();
    };
  }, [group, id]);
  useEffect(() => {
    group.validityChanged();
  }, [group, error]);
  useEffect(() => {
    // A change from outside (undo, reload) replaces the text.
    if (text !== value) setText(value);
  }, [value]);
  const hint = fixed
    ? 'On the live menu, so it cannot change: recipes and exports use it.'
    : undefined;
  const describedBy = [hint === undefined ? '' : hintId, error === undefined ? '' : errorId]
    .filter(Boolean)
    .join(' ');
  return (
    <label
      className={`field${compact ? ' field-compact' : ''}${error === undefined ? '' : ' field-error'}`}
    >
      <span className="field-label">{label}</span>
      <input
        ref={inputRef}
        className="input mono"
        type="text"
        value={fixed ? value : text}
        readOnly={fixed}
        aria-label={label}
        aria-invalid={error === undefined ? undefined : true}
        {...(describedBy === '' ? {} : { 'aria-describedby': describedBy })}
        {...(placeholder === undefined ? {} : { placeholder })}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          const problem = next === value ? undefined : refuse(next);
          // An accepted id re-keys its row, which replaces this field in the same step: it
          // must be found as it now is, not as it last rendered.
          errorRef.current = problem;
          shownRef.current = { label, text: next };
          if (problem === undefined) onChange(next);
        }}
      />
      {hint !== undefined && (
        <span className="field-hint" id={hintId}>
          {hint}
        </span>
      )}
      <span
        id={errorId}
        className={error === undefined ? 'field-problem-slot' : 'field-problem'}
        aria-live="polite"
        {...(error === undefined ? { style: EMPTY_SLOT } : {})}
      >
        {error ?? ''}
      </span>
    </label>
  );
}

interface ToggleProps {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Shown when off, e.g. "Out of stock (86)". */
  offLabel?: string;
  /** Shown as it is, not changeable (someone who may only look). */
  disabled?: boolean;
}

export function Toggle({ label, checked, onChange, offLabel, disabled = false }: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`toggle${checked ? ' toggle-on' : ''}`}
      onClick={() => {
        onChange(!checked);
      }}
    >
      <span className="toggle-knob" aria-hidden="true" />
      <span className="toggle-text">{checked ? label : (offLabel ?? label)}</span>
    </button>
  );
}

export interface Option {
  value: string;
  label: string;
}

interface SelectFieldProps {
  label: string;
  value: string;
  options: readonly Option[];
  onChange: (value: string) => void;
  /** Adds a blank option with this text. */
  blankLabel?: string;
  hint?: string;
  compact?: boolean;
}

export function SelectField(props: SelectFieldProps) {
  const { label, value, options, onChange, blankLabel, hint, compact = false } = props;
  const known =
    options.some((o) => o.value === value) || (value === '' && blankLabel !== undefined);
  return (
    <Field label={label} {...(hint === undefined ? {} : { hint })} compact={compact}>
      <select
        className="input"
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
      >
        {blankLabel !== undefined && <option value="">{blankLabel}</option>}
        {!known && <option value={value}>{value} (missing)</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

interface MultiPickProps {
  label: string;
  options: readonly Option[];
  selected: readonly string[];
  onChange: (selected: string[]) => void;
  hint?: string;
  emptyText?: string;
}

/** Big tappable chips; order of selection is kept. Unknown selected ids are shown so they can be removed. */
export function MultiPick({ label, options, selected, onChange, hint, emptyText }: MultiPickProps) {
  const id = useId();
  const unknown = selected.filter((s) => !options.some((o) => o.value === s));
  const all = [...options, ...unknown.map((u) => ({ value: u, label: `${u} (missing)` }))];
  return (
    <div className="field" role="group" aria-labelledby={id}>
      <span className="field-label" id={id}>
        {label}
      </span>
      {all.length === 0 ? (
        <span className="field-hint">{emptyText ?? 'Nothing to pick from yet'}</span>
      ) : (
        <div className="chips">
          {all.map((o) => {
            const on = selected.includes(o.value);
            return (
              <button
                key={o.value}
                type="button"
                className={`chip${on ? ' chip-on' : ''}`}
                aria-pressed={on}
                onClick={() => {
                  onChange(on ? selected.filter((s) => s !== o.value) : [...selected, o.value]);
                }}
              >
                {o.label}
              </button>
            );
          })}
        </div>
      )}
      {hint !== undefined && <span className="field-hint">{hint}</span>}
    </div>
  );
}

/** The problems the hub or the local check found on one row. */
export function RowIssues({ issues }: { issues: readonly Issue[] }) {
  if (issues.length === 0) return null;
  return (
    <ul className="row-issues" role="alert">
      {issues.map((i, n) => (
        <li key={`${i.path}-${n}`}>
          {i.path !== '' && <code>{i.path}</code>} {i.message}
        </li>
      ))}
    </ul>
  );
}

interface RowCardProps {
  domId: string;
  title: string;
  subtitle?: string;
  issues: readonly Issue[];
  onRemove?: () => void;
  removeLabel?: string;
  children: ReactNode;
  defaultOpen?: boolean;
}

/** One editable row (an item, a combo…): a collapsible card with its problems on top. */
export function RowCard(props: RowCardProps) {
  const { domId, title, subtitle, issues, onRemove, removeLabel, children } = props;
  const [open, setOpen] = useState(props.defaultOpen ?? false);
  const hasIssues = issues.length > 0;
  const readOnly = useEditorReadOnly();
  return (
    <section
      id={domId}
      className={`row-card${hasIssues ? ' row-card-issues' : ''}`}
      aria-label={title}
      data-testid={domId}
    >
      <header className="row-card-head">
        <button
          type="button"
          className="row-card-toggle"
          aria-expanded={open || hasIssues}
          onClick={() => {
            setOpen(!open);
          }}
        >
          <span className="row-card-title">{title === '' ? '(no name)' : title}</span>
          {subtitle !== undefined && <span className="row-card-sub">{subtitle}</span>}
          {hasIssues && <span className="badge badge-error">{issues.length} to fix</span>}
        </button>
        {onRemove !== undefined && !readOnly && (
          <button type="button" className="btn btn-danger btn-small" onClick={onRemove}>
            {removeLabel ?? 'Remove'}
          </button>
        )}
      </header>
      {(open || hasIssues) && (
        <div className="row-card-body">
          <RowIssues issues={issues} />
          {/* Read only: everything inside shows its value and cannot be changed. */}
          <fieldset className="section-panel" disabled={readOnly}>
            {children}
          </fieldset>
        </div>
      )}
    </section>
  );
}

export function AddButton({ label, onClick }: { label: string; onClick: () => void }) {
  if (useEditorReadOnly()) return null;
  return (
    <button type="button" className="btn btn-add" onClick={onClick}>
      + {label}
    </button>
  );
}

export function SearchBox({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}) {
  return (
    <input
      className="input search"
      type="search"
      value={value}
      placeholder={placeholder}
      aria-label={placeholder}
      onChange={(e) => {
        onChange(e.target.value);
      }}
    />
  );
}
