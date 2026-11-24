import { useEffect, useRef, useState } from 'react';
import {
  type Customer,
  type CustomerInput,
  type CustomerSearch,
  type CustomerSelection,
  type OrderCustomer,
} from '@cassidys/contracts';
import { Button, Sheet } from '@cassidys/ui';
import { formatPhoneForDisplay } from '@cassidys/domain';
import { ApiError, describeError } from '../api';
import { getCustomer, saveCustomer, searchCustomers, type CustomerCommand } from '../api/customers';
import { CustomerEditor } from './CustomerEditor';
import { CustomerCredits } from './CustomerCredits';
import { PhonePatternInput } from './PhonePatternInput';
import { phoneLookupQuery } from './phonePattern';
import { prepareCustomer, type AddressPrefill } from './customerForm';
import { clearPending, customerPendingKey, readPending, writePending } from './pending';
import { staffToken } from '../api/session';

export interface CustomerSheetProps {
  employeeId: string;
  deviceId: string;
  canEdit: boolean;
  attached?: OrderCustomer | null | undefined;
  initialCustomerId?: string | undefined;
  initialPhone?: string | undefined;
  onSelect: (selection: CustomerSelection) => Promise<boolean>;
  onClose: () => void;
  /** Wave 11: city and state for a new address, from the shop's own address when it has one. */
  shopArea?: AddressPrefill | undefined;
  /** Credit was given or taken off in the profile (ADR-0019): the order screen reads it again. */
  onCreditChanged?: (() => void) | undefined;
}
const empty = (): CustomerInput => ({ name: '', notes: '', phones: [], addresses: [], flags: [] });
function defaultId(entries: { id: string; primary: boolean }[]) {
  return (
    entries.find((entry) => entry.primary)?.id ??
    (entries.length === 1 ? entries[0]?.id : undefined)
  );
}
export function CustomerSheet({
  employeeId,
  deviceId,
  canEdit,
  attached,
  initialCustomerId,
  initialPhone,
  onSelect,
  onClose,
  shopArea,
  onCreditChanged,
}: CustomerSheetProps) {
  const storageKey = customerPendingKey(employeeId, deviceId);
  const [recovery] = useState(() => {
    try {
      return { command: readPending(storageKey), failed: false };
    } catch {
      return { command: undefined, failed: true };
    }
  });
  const [pending, setPending] = useState<CustomerCommand | undefined>(recovery.command);
  const [mode, setMode] = useState<'search' | 'profile' | 'edit'>('search');
  const [phone, setPhone] = useState(initialPhone ?? '');
  const [results, setResults] = useState<CustomerSearch | undefined>();
  const [searching, setSearching] = useState(false);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const mounted = useRef(true);
  const sessionAtOpen = useRef(staffToken());
  const active = () => mounted.current && staffToken() === sessionAtOpen.current;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const searchRef = useRef<HTMLInputElement>(null);
  const [profile, setProfile] = useState<Customer | undefined>();
  const [phoneId, setPhoneId] = useState<string | undefined>();
  const [addressId, setAddressId] = useState<string | undefined>();
  const [draft, setDraft] = useState<CustomerInput>(empty);
  const [editingId, setEditingId] = useState<string | undefined>();
  const [version, setVersion] = useState(0);
  const [conflict, setConflict] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  // After a save attempt the form's problems stay listed, and clear one by one as fixed.
  const [checked, setChecked] = useState(false);
  const [focusAttempt, setFocusAttempt] = useState(0);
  const editorRef = useRef<HTMLDivElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const prepared = checked ? prepareCustomer(draft, shopArea) : undefined;
  const problems = prepared && !prepared.ok ? prepared.problems : [];
  const firstProblem = problems[0]?.key;
  const focusedAttempt = useRef(0);
  useEffect(() => {
    // Wait until the save attempt has finished: a disabled field cannot take focus.
    if (busy || focusAttempt === focusedAttempt.current || !firstProblem) return;
    focusedAttempt.current = focusAttempt;
    const target = Array.from(
      editorRef.current?.querySelectorAll<HTMLElement>('[data-field]') ?? [],
    ).find((el) => el.dataset['field'] === firstProblem);
    (target ?? summaryRef.current)?.focus();
  }, [focusAttempt, busy]);

  function chosenContact(value: Customer, kind: 'phones' | 'addresses') {
    const entries = value.details[kind];
    const previous =
      attached?.customerId === value.id
        ? kind === 'phones'
          ? attached.phone?.id
          : attached.address?.id
        : undefined;
    return previous ? entries.find((entry) => entry.id === previous)?.id : defaultId(entries);
  }
  function showProfile(value: Customer) {
    if (!active()) return;
    setProfile(value);
    setPhoneId(
      value.details.phones.find((entry) => entry.number === initialPhone)?.id ??
        chosenContact(value, 'phones'),
    );
    setAddressId(chosenContact(value, 'addresses'));
    setMode('profile');
    setDirty(false);
  }
  function edit(value?: Customer) {
    if (!active()) return;
    setDraft(
      value
        ? structuredClone(value.details)
        : {
            ...empty(),
            // A new profile starts with its phone box (owner, 2026-11-24: "a hard field to
            // enter"), holding what was typed in the lookup, or the caller's number, so it is
            // not typed twice. Left empty, the row is dropped when the profile is saved.
            phones: [
              {
                id: crypto.randomUUID(),
                label: '',
                number: phone.trim() !== '' ? phone.trim() : (initialPhone ?? ''),
                primary: true,
              },
            ],
          },
    );
    setEditingId(value?.id ?? crypto.randomUUID());
    setVersion(value?.version ?? 0);
    setMode('edit');
    setError('');
    setConflict(false);
    setDirty(false);
    setChecked(false);
  }
  useEffect(() => {
    const customerId = initialCustomerId ?? (initialPhone ? undefined : attached?.customerId);
    if (!customerId || recovery.command || recovery.failed) return;
    let cancelled = false;
    setBusy(true);
    void getCustomer(customerId)
      .then((value) => {
        if (!cancelled) showProfile(value);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(describeError(e));
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [attached?.customerId, initialCustomerId, recovery]);

  useEffect(() => {
    if (mode !== 'search' || pending || recovery.failed) return;
    setResults(undefined);
    setError('');
    setSearching(false);
    if (phone.replace(/\D/g, '').length < 3) return;
    const controller = new AbortController();
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void searchCustomers(phoneLookupQuery(phone), controller.signal)
        .then((value) => {
          if (!cancelled) setResults(value);
        })
        .catch((e: unknown) => {
          if (!cancelled) setError(describeError(e));
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [phone, retry, mode, pending, recovery.failed]);

  const run = async (action: () => Promise<void>) => {
    if (lock.current || busy || !active()) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      if (active()) setError(describeError(e));
    } finally {
      lock.current = false;
      if (active()) setBusy(false);
    }
  };
  const selection = (
    value: Customer,
    chosenPhone = chosenContact(value, 'phones'),
    chosenAddress = chosenContact(value, 'addresses'),
  ): CustomerSelection => ({
    customerId: value.id,
    customerVersion: value.version,
    ...(chosenPhone ? { phoneId: chosenPhone } : {}),
    ...(chosenAddress ? { addressId: chosenAddress } : {}),
  });
  const use = async (value: Customer, chosenPhone?: string, chosenAddress?: string) => {
    if (!active()) return;
    const selected = await onSelect(selection(value, chosenPhone, chosenAddress));
    if (!active()) return;
    if (selected) onClose();
    else {
      showProfile(await getCustomer(value.id));
      setError('The selection was not applied. Review these current details and try again.');
    }
  };
  const choose = (id: string, editing = false) =>
    run(async () => {
      const value = await getCustomer(id);
      if (!active()) return;
      if (editing) edit(value);
      else if (
        (value.details.phones.length > 0 && !chosenContact(value, 'phones')) ||
        (value.details.addresses.length > 0 && !chosenContact(value, 'addresses'))
      )
        showProfile(value);
      else await use(value);
    });
  const deliverSave = async (command: CustomerCommand) => {
    let acknowledged = false;
    try {
      await saveCustomer(command);
      acknowledged = true;
      if (!active()) return; // Keep the durable command for this employee's next sign-in.
      const value = await getCustomer(command.id);
      if (!active()) return;
      clearPending(storageKey, command.key);
      setPending(readPending(storageKey));
      showProfile(value);
      setConflict(false);
    } catch (e) {
      // A definite rejection permits correction. A lost response, denied session or failed
      // acknowledgement refresh retains the exact command across reload/sign-in.
      if (
        active() &&
        !acknowledged &&
        e instanceof ApiError &&
        e.status >= 400 &&
        e.status < 500 &&
        !e.retryable &&
        e.status !== 401 &&
        e.status !== 403
      ) {
        clearPending(storageKey, command.key);
        setPending(readPending(storageKey));
        setDraft(command.details);
        setEditingId(command.id);
        setVersion(command.expectedVersion);
        setMode('edit');
        setDirty(true);
        setConflict(e.status === 409);
      }
      throw e;
    }
  };
  const save = () =>
    run(async () => {
      if (!canEdit || !editingId || conflict) return;
      const prepared = prepareCustomer(draft, shopArea);
      if (!prepared.ok) {
        setChecked(true);
        setFocusAttempt((n) => n + 1);
        return;
      }
      setChecked(false);
      const command: CustomerCommand = {
        id: editingId,
        expectedVersion: version,
        details: prepared.details,
        key: crypto.randomUUID(),
      };
      try {
        writePending(storageKey, command);
      } catch {
        setError(
          'Could not save the request on this terminal. Free local storage before trying again.',
        );
        return;
      }
      setPending(command);
      setDirty(false);
      await deliverSave(command);
    });
  const close = () => {
    if (busy) return;
    if (dirty && !pending) setConfirmClose(true);
    else onClose();
  };
  const unresolved =
    profile &&
    ((profile.details.phones.length > 0 && !phoneId) ||
      (profile.details.addresses.length > 0 && !addressId));
  return (
    <Sheet
      open
      size="lg"
      title="Customer"
      onClose={close}
      initialFocusRef={searchRef}
      dismissOnBackdrop={false}
      actions={
        recovery.failed ? undefined : pending ? (
          <Button
            disabled={busy || !canEdit}
            onClick={() => {
              void run(() => deliverSave(pending));
            }}
          >
            Retry saved request
          </Button>
        ) : mode === 'edit' ? (
          <>
            <Button variant="secondary" disabled={busy} onClick={close}>
              Close
            </Button>
            <Button
              disabled={busy || conflict}
              onClick={() => {
                void save();
              }}
            >
              Save profile
            </Button>
          </>
        ) : mode === 'profile' && profile ? (
          <>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setMode('search');
                setError('');
              }}
            >
              Find another customer
            </Button>
            <Button
              disabled={busy || !!unresolved}
              onClick={() => {
                void run(() => use(profile, phoneId, addressId));
              }}
            >
              Use this customer
            </Button>
          </>
        ) : undefined
      }
    >
      <div className="pos-customer">
        {recovery.failed ? (
          <p role="alert">
            A saved customer request could not be read. Ask a manager to recover this terminal's
            saved request before creating another profile.
          </p>
        ) : (
          <>
            {error && (
              <p role="alert" className="pos-error">
                {error}
              </p>
            )}
            {busy && <p role="status">Working…</p>}
            {attached && mode !== 'edit' && (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  void run(async () => {
                    const selected = await onSelect(null);
                    if (selected && active()) onClose();
                  });
                }}
              >
                Remove from order
              </Button>
            )}
            {confirmClose && (
              <div className="pos-customer-card" role="alert">
                <p>Discard unsaved profile changes?</p>
                <div className="pos-customer-options">
                  <Button
                    onClick={() => {
                      setConfirmClose(false);
                    }}
                  >
                    Keep editing
                  </Button>
                  <Button variant="danger" onClick={onClose}>
                    Discard unsaved changes
                  </Button>
                </div>
              </div>
            )}
            {pending ? (
              <div className="pos-customer-card">
                <p>
                  The save has not been confirmed. Retry the saved request when the hub is
                  available.
                </p>
                <p>
                  It is saved on this terminal for this employee. You can close this screen and
                  return.
                </p>
              </div>
            ) : (
              <>
                {mode === 'search' && (
                  <>
                    <label className="pos-field">
                      <span>Phone lookup</span>
                      <PhonePatternInput
                        inputRef={searchRef}
                        className="pos-input pos-customer-phone-input"
                        maxLength={100}
                        value={phone}
                        onChange={setPhone}
                      />
                    </label>
                    <p className="pos-muted">
                      Enter at least three digits. Choose the customer when a household shares a
                      number.
                    </p>
                    {searching && <p role="status">Searching…</p>}
                    {error && (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setRetry((v) => v + 1);
                        }}
                      >
                        Try lookup again
                      </Button>
                    )}
                    {results?.customers.length === 0 && <p>No matching customers.</p>}
                    {results?.truncated && (
                      <p role="status">More matches exist. Enter more digits to narrow the list.</p>
                    )}
                    <ul className="pos-customer-results">
                      {results?.customers.map((match) => (
                        <li className="pos-customer-card" key={match.id}>
                          <Button
                            disabled={busy}
                            onClick={() => {
                              void choose(match.id);
                            }}
                            aria-label={`Use ${match.name}`}
                          >
                            <span>
                              {match.name}
                              <small>
                                {match.phones
                                  .map((p) => formatPhoneForDisplay(p.number))
                                  .join(' · ')}
                                {match.flags.length
                                  ? ` · ${match.flags.map((f) => (f === 'VIP' ? 'VIP' : 'No delivery')).join(', ')}`
                                  : ''}
                              </small>
                            </span>
                          </Button>
                          {canEdit && (
                            <Button
                              variant="secondary"
                              disabled={busy}
                              onClick={() => {
                                void choose(match.id, true);
                              }}
                            >
                              Edit {match.name}
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                    {canEdit && (
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => {
                          edit();
                        }}
                      >
                        New customer
                      </Button>
                    )}
                  </>
                )}
                {mode === 'profile' && profile && (
                  <>
                    <h3>{profile.details.name}</h3>
                    {profile.details.flags.length > 0 && (
                      <p className="pos-customer-flags">
                        {profile.details.flags
                          .map((f) => (f === 'VIP' ? 'VIP' : 'No delivery'))
                          .join(' · ')}
                      </p>
                    )}
                    <p className="pos-muted">
                      Profile edits affect this order only after you choose “Use this customer”.
                    </p>
                    <fieldset className="pos-customer-card">
                      <legend>Phone for this order</legend>
                      {profile.details.phones.length === 0 && <p>No phone saved.</p>}
                      {profile.details.phones.map((p) => (
                        <label className="pos-customer-choice" key={p.id}>
                          <input
                            type="radio"
                            name="order-customer-phone"
                            checked={phoneId === p.id}
                            onChange={() => {
                              setPhoneId(p.id);
                            }}
                          />
                          {p.label} {formatPhoneForDisplay(p.number)}
                        </label>
                      ))}
                    </fieldset>
                    <fieldset className="pos-customer-card">
                      <legend>Address for this order</legend>
                      {profile.details.addresses.length === 0 && <p>No address saved.</p>}
                      {profile.details.addresses.map((a) => (
                        <label className="pos-customer-choice" key={a.id}>
                          <input
                            type="radio"
                            name="order-customer-address"
                            checked={addressId === a.id}
                            onChange={() => {
                              setAddressId(a.id);
                            }}
                          />
                          <span>
                            {[a.label, `${a.line1} ${a.line2}`.trim()].filter(Boolean).join(' · ')}
                            <small>
                              {a.city}, {a.region} {a.postalCode} · {a.country}
                            </small>
                            {a.instructions && <small>{a.instructions}</small>}
                          </span>
                        </label>
                      ))}
                    </fieldset>
                    {profile.details.notes && (
                      <p className="pos-customer-notes">
                        <strong>Private notes:</strong> {profile.details.notes}
                      </p>
                    )}
                    <CustomerCredits
                      key={profile.id}
                      customerId={profile.id}
                      customerName={profile.details.name}
                      canEdit={canEdit}
                      onChanged={onCreditChanged}
                    />
                    <div className="pos-customer-options">
                      {canEdit && (
                        <Button
                          variant="secondary"
                          disabled={busy}
                          onClick={() => {
                            edit(profile);
                          }}
                        >
                          Edit profile
                        </Button>
                      )}
                    </div>
                  </>
                )}
                {mode === 'edit' && (
                  <div ref={editorRef} className="pos-customer">
                    {problems.length > 0 && (
                      <div
                        ref={summaryRef}
                        tabIndex={-1}
                        role="alert"
                        className="pos-banner pos-banner-error"
                      >
                        <p>
                          {problems.length === 1
                            ? 'One thing to fix before saving:'
                            : `${String(problems.length)} things to fix before saving:`}
                        </p>
                        <ul>
                          {problems.map((p) => (
                            <li key={`${p.key}|${p.summary}`}>{p.summary}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    <CustomerEditor
                      value={draft}
                      onChange={(value) => {
                        setDraft(value);
                        setDirty(true);
                      }}
                      disabled={busy}
                      problems={Object.fromEntries(
                        [...problems].reverse().map((p) => [p.key, p.message]),
                      )}
                      prefill={shopArea}
                      // V-3: a number already on file is named while typing; choosing it takes
                      // the lookup's own path (review step when needed, then use). A new
                      // customer's id is not on the hub yet, so only a saved one is excluded.
                      customerId={version > 0 ? editingId : undefined}
                      onUseCustomer={(id) => {
                        void choose(id);
                      }}
                    />
                    {conflict && editingId && (
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => {
                          void run(async () => {
                            edit(await getCustomer(editingId));
                          });
                        }}
                      >
                        Reload latest profile
                      </Button>
                    )}
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
