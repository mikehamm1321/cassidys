import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RoleIdSchema, type Employee, type RoleId } from '@cassidys/contracts';
import { ROLE_NAMES } from '@cassidys/domain';
import {
  addStaff,
  deactivateStaff,
  listStaff,
  reactivateStaff,
  renameStaff,
  setStaffPin,
  setStaffRole,
} from '../api/staff';
import { ApiError } from '../api/menu-admin';
import { describeError } from '../state/useMenuEditor';
import { useUnsavedChanges, useUnsavedWork } from '../state/unsaved';

const ROLES: readonly RoleId[] = RoleIdSchema.options;

/**
 * The hub's refusal in its own words. A wrong-shaped PIN comes back as a validation
 * error whose issue says the rule ("PIN is 4 to 6 digits"); the hub never echoes the PIN.
 */
function refusal(cause: unknown): string {
  if (cause instanceof ApiError && cause.code === 'VALIDATION_FAILED' && cause.issues.length > 0)
    return cause.issues.map((i) => i.message).join('; ');
  return describeError(cause);
}

/**
 * One request per press: the ref closes the gap before React re-renders the disabled
 * button, so a fast double press cannot send twice.
 */
function useOnePress() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const run = (work: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    void work().finally(() => {
      running.current = false;
      setBusy(false);
    });
  };
  return { busy, run };
}

type Panel =
  | { kind: 'add' }
  | { kind: 'pin' | 'role' | 'rename' | 'deactivate' | 'reactivate'; person: Employee };

/** The open panel's unsaved work (one panel at a time), for the question when it is replaced. */
const PANEL = { group: 'staff-panel' } as const;

/** The hub's limit for a name (POST /v1/staff/:id/name). */
const NAME_MAX = 60;

/**
 * The Staff tab (w9; owner only, STAFF_MANAGE): who works here, their role, and their PIN.
 * A PIN is typed twice, sent once in the request body, and forgotten as soon as the hub
 * answers; it is never shown, stored, logged or put in a URL.
 */
export function StaffTab({ selfId }: { selfId: string }) {
  const staff = useQuery({ queryKey: ['staff'], queryFn: listStaff, retry: false });
  const client = useQueryClient();
  const [panel, setPanel] = useState<Panel | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const unsaved = useUnsavedChanges();

  const show = (next: Panel | undefined) => {
    setPanel(next);
    setNotice(undefined);
  };
  // Opening another panel replaces the one open: what is typed there asks first.
  const open = (next: Panel) => {
    unsaved.leave(PANEL, () => {
      show(next);
    });
  };
  // Cancel is the person saying "throw it away": no question.
  const close = () => {
    show(undefined);
  };
  const done = async (message: string) => {
    await client.invalidateQueries({ queryKey: ['staff'] });
    setPanel(undefined);
    setNotice(message);
  };

  const people = staff.data ?? [];
  const active = people.filter((p) => p.active);
  const inactive = people.filter((p) => !p.active);

  return (
    <section className="reports" aria-labelledby="staff-title">
      <div className="reports-head">
        <h2 id="staff-title">Staff</h2>
        <p className="muted">
          Everyone who signs in with a PIN. Each PIN is 4 to 6 digits and belongs to one person.
          Deactivated people cannot sign in; their past orders and hours are kept.
        </p>
      </div>
      {notice !== undefined && (
        <div className="banner banner-ok" role="status">
          {notice}
        </div>
      )}
      <div className="timeclock-editor-row">
        <button
          type="button"
          className="btn btn-primary"
          aria-expanded={panel?.kind === 'add'}
          onClick={() => {
            if (panel?.kind === 'add') close();
            else open({ kind: 'add' });
          }}
        >
          {panel?.kind === 'add' ? 'Cancel' : 'Add a person'}
        </button>
      </div>
      {panel?.kind === 'add' && (
        <AddPerson
          onDone={(name) => done(`${name} was added. They can sign in with their PIN now.`)}
        />
      )}

      {staff.isPending && <p className="loading">Loading staff…</p>}
      {staff.error !== null && (
        <div className="banner banner-error" role="alert">
          Could not load staff: {describeError(staff.error)}
        </div>
      )}
      {staff.data !== undefined && (
        <>
          <PeopleTable
            label="Active staff"
            people={active}
            selfId={selfId}
            panel={panel}
            onOpen={open}
          />
          {panel !== undefined && panel.kind !== 'add' && panel.person.active && (
            <PersonPanel panel={panel} onDone={done} onCancel={close} />
          )}
          <h3>Deactivated</h3>
          {inactive.length === 0 ? (
            <p className="muted">Nobody is deactivated.</p>
          ) : (
            <PeopleTable
              label="Deactivated staff"
              people={inactive}
              selfId={selfId}
              panel={panel}
              onOpen={open}
            />
          )}
          {panel !== undefined && panel.kind !== 'add' && !panel.person.active && (
            <PersonPanel panel={panel} onDone={done} onCancel={close} />
          )}
        </>
      )}
    </section>
  );
}

function PeopleTable({
  label,
  people,
  selfId,
  panel,
  onOpen,
}: {
  label: string;
  people: Employee[];
  selfId: string;
  panel: Panel | undefined;
  onOpen: (panel: Panel) => void;
}) {
  const forPerson = panel?.kind === 'add' ? undefined : panel;
  const isOpen = (kind: Panel['kind'], p: Employee) =>
    forPerson?.kind === kind && forPerson.person.id === p.id;
  return (
    <div className="table-scroll">
      <table className="grid-table reports-table" aria-label={label}>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Role</th>
            <th scope="col">Status</th>
            <th scope="col">
              <span className="field-label">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {people.map((p) => {
            const self = p.id === selfId;
            return (
              <tr key={p.id}>
                <td>
                  {p.displayName}
                  {self && <span className="muted"> (you)</span>}
                </td>
                <td>{ROLE_NAMES[p.roleId]}</td>
                <td>{p.active ? 'Active' : 'Deactivated'}</td>
                <td>
                  <div className="staff-actions">
                    <button
                      type="button"
                      className="btn btn-small"
                      aria-expanded={isOpen('rename', p)}
                      aria-label={`Rename ${p.displayName}`}
                      onClick={() => {
                        onOpen({ kind: 'rename', person: p });
                      }}
                    >
                      Rename
                    </button>
                    {p.active ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-small"
                          aria-expanded={isOpen('pin', p)}
                          aria-label={`Set a new PIN for ${p.displayName}`}
                          onClick={() => {
                            onOpen({ kind: 'pin', person: p });
                          }}
                        >
                          New PIN
                        </button>
                        {/* Your own role and account are changed by another owner (the hub refuses too). */}
                        {!self && (
                          <>
                            <button
                              type="button"
                              className="btn btn-small"
                              aria-expanded={isOpen('role', p)}
                              aria-label={`Change the role of ${p.displayName}`}
                              onClick={() => {
                                onOpen({ kind: 'role', person: p });
                              }}
                            >
                              Change role
                            </button>
                            <button
                              type="button"
                              className="btn btn-small btn-danger"
                              aria-expanded={isOpen('deactivate', p)}
                              aria-label={`Deactivate ${p.displayName}`}
                              onClick={() => {
                                onOpen({ kind: 'deactivate', person: p });
                              }}
                            >
                              Deactivate…
                            </button>
                          </>
                        )}
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-small"
                        aria-expanded={isOpen('reactivate', p)}
                        aria-label={`Reactivate ${p.displayName}`}
                        onClick={() => {
                          onOpen({ kind: 'reactivate', person: p });
                        }}
                      >
                        Reactivate…
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Two PIN fields that never show what was typed and are cleared after every request. */
function PinPair({
  first,
  second,
  onFirst,
  onSecond,
  firstLabel = 'PIN (4 to 6 digits)',
}: {
  first: string;
  second: string;
  onFirst: (v: string) => void;
  onSecond: (v: string) => void;
  firstLabel?: string;
}) {
  return (
    <div className="timeclock-editor-row">
      <label className="reports-date">
        {firstLabel}
        <input
          type="password"
          inputMode="numeric"
          autoComplete="new-password"
          maxLength={6}
          value={first}
          onChange={(e) => {
            onFirst(e.target.value);
          }}
        />
      </label>
      <label className="reports-date">
        Type the PIN again
        <input
          type="password"
          inputMode="numeric"
          autoComplete="new-password"
          maxLength={6}
          value={second}
          onChange={(e) => {
            onSecond(e.target.value);
          }}
        />
      </label>
    </div>
  );
}

/** Both fields filled and equal; the hub alone judges whether the PIN is allowed. */
function pinProblem(first: string, second: string): string | undefined {
  if (first === '' || second === '') return 'Type the PIN in both fields';
  if (first !== second) return 'The two PINs do not match; type them again';
  return undefined;
}

function AddPerson({ onDone }: { onDone: (name: string) => Promise<void> }) {
  const [name, setName] = useState('');
  const [role, setRole] = useState<RoleId>('CASHIER');
  const [pin, setPin] = useState('');
  const [pinAgain, setPinAgain] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);
  const { busy, run } = useOnePress();
  // Anything typed or picked is unsaved; a person added closes the panel.
  const typed = name.trim();
  useUnsavedWork(
    typed !== '' || role !== 'CASHIER' || pin !== '' || pinAgain !== ''
      ? typed === ''
        ? 'the new staff member'
        : `the new staff member ${typed}`
      : undefined,
    PANEL,
  );

  const submit = () => {
    const displayName = name.trim();
    if (displayName === '') {
      setError('Enter their name');
      return;
    }
    const problem = pinProblem(pin, pinAgain);
    if (problem !== undefined) {
      setError(problem);
      setPin('');
      setPinAgain('');
      return;
    }
    const sent = pin;
    // Forget the PIN now: it lives only in the request below.
    setPin('');
    setPinAgain('');
    setError(undefined);
    run(() =>
      addStaff({ displayName, roleId: role, pin: sent })
        .then(() => onDone(displayName))
        .catch((cause: unknown) => {
          setError(refusal(cause));
        }),
    );
  };

  return (
    <form
      className="timeclock-editor"
      aria-label="Add a person"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="timeclock-editor-row">
        <label className="reports-date">
          Name
          <input
            type="text"
            maxLength={64}
            autoComplete="off"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
        </label>
        <label className="reports-date">
          Role
          <RoleSelect value={role} onChange={setRole} />
        </label>
      </div>
      <PinPair first={pin} second={pinAgain} onFirst={setPin} onSecond={setPinAgain} />
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      <div className="timeclock-editor-row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Adding…' : 'Add person'}
        </button>
      </div>
    </form>
  );
}

function RoleSelect({ value, onChange }: { value: RoleId; onChange: (role: RoleId) => void }) {
  return (
    <select
      value={value}
      onChange={(e) => {
        const parsed = RoleIdSchema.safeParse(e.target.value);
        if (parsed.success) onChange(parsed.data);
      }}
    >
      {ROLES.map((r) => (
        <option key={r} value={r}>
          {ROLE_NAMES[r]}
        </option>
      ))}
    </select>
  );
}

function PersonPanel({
  panel,
  onDone,
  onCancel,
}: {
  panel: Exclude<Panel, { kind: 'add' }>;
  onDone: (message: string) => Promise<void>;
  onCancel: () => void;
}) {
  // A fresh form (and no leftover PIN) for every person and action.
  const key = `${panel.kind}:${panel.person.id}`;
  switch (panel.kind) {
    case 'pin':
      return (
        <PinForm
          key={key}
          person={panel.person}
          title={`New PIN for ${panel.person.displayName}`}
          action="Save PIN"
          busyLabel="Saving…"
          note="Their old PIN stops working and they are signed out everywhere."
          send={(pin) => setStaffPin(panel.person.id, pin)}
          success={`${panel.person.displayName} has a new PIN.`}
          onDone={onDone}
          onCancel={onCancel}
        />
      );
    case 'reactivate':
      return (
        <PinForm
          key={key}
          person={panel.person}
          title={`Reactivate ${panel.person.displayName}`}
          action={`Reactivate ${panel.person.displayName}`}
          busyLabel="Reactivating…"
          note="A returning person always gets a new PIN: their old one may belong to someone else now."
          send={(pin) => reactivateStaff(panel.person.id, pin)}
          success={`${panel.person.displayName} is active again and can sign in with the new PIN.`}
          onDone={onDone}
          onCancel={onCancel}
        />
      );
    case 'role':
      return <RoleForm key={key} person={panel.person} onDone={onDone} onCancel={onCancel} />;
    case 'rename':
      return <RenameForm key={key} person={panel.person} onDone={onDone} onCancel={onCancel} />;
    case 'deactivate':
      return <DeactivateForm key={key} person={panel.person} onDone={onDone} onCancel={onCancel} />;
  }
}

function PinForm({
  person,
  title,
  action,
  busyLabel,
  note,
  send,
  success,
  onDone,
  onCancel,
}: {
  person: Employee;
  title: string;
  action: string;
  busyLabel: string;
  note: string;
  send: (pin: string) => Promise<void>;
  success: string;
  onDone: (message: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [pin, setPin] = useState('');
  const [pinAgain, setPinAgain] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);
  const { busy, run } = useOnePress();
  useUnsavedWork(
    pin !== '' || pinAgain !== '' ? `the new PIN for ${person.displayName}` : undefined,
    PANEL,
  );

  const submit = () => {
    const problem = pinProblem(pin, pinAgain);
    const sent = pin;
    setPin('');
    setPinAgain('');
    if (problem !== undefined) {
      setError(problem);
      return;
    }
    setError(undefined);
    run(() =>
      send(sent)
        .then(() => onDone(success))
        .catch((cause: unknown) => {
          setError(refusal(cause));
        }),
    );
  };

  return (
    <form
      className="timeclock-editor"
      aria-label={title}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <h4>{title}</h4>
      <p className="muted">{note}</p>
      <PinPair
        first={pin}
        second={pinAgain}
        onFirst={setPin}
        onSecond={setPinAgain}
        firstLabel="New PIN (4 to 6 digits)"
      />
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      <div className="timeclock-editor-row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? busyLabel : action}
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function RoleForm({
  person,
  onDone,
  onCancel,
}: {
  person: Employee;
  onDone: (message: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [role, setRole] = useState<RoleId>(person.roleId);
  const [error, setError] = useState<string | undefined>(undefined);
  const { busy, run } = useOnePress();
  const name = person.displayName;
  useUnsavedWork(role !== person.roleId ? `the role of ${name}` : undefined, PANEL);

  const submit = () => {
    if (role === person.roleId) {
      onCancel();
      return;
    }
    setError(undefined);
    run(() =>
      setStaffRole(person.id, role)
        .then(() => onDone(`${name} is now ${ROLE_NAMES[role]}.`))
        .catch((cause: unknown) => {
          setError(refusal(cause));
        }),
    );
  };

  return (
    <form
      className="timeclock-editor"
      aria-label={`Change the role of ${name}`}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <h4>Change the role of {name}</h4>
      <p className="muted">The new role applies from their next tap; no need to sign in again.</p>
      <label className="reports-date">
        Role
        <RoleSelect value={role} onChange={setRole} />
      </label>
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      <div className="timeclock-editor-row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save role'}
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** Fix a name. The PIN, role and sessions stay as they are. */
function RenameForm({
  person,
  onDone,
  onCancel,
}: {
  person: Employee;
  onDone: (message: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(person.displayName);
  const [error, setError] = useState<string | undefined>(undefined);
  const { busy, run } = useOnePress();
  const old = person.displayName;
  useUnsavedWork(name.trim() !== old ? `the name of ${old}` : undefined, PANEL);

  const submit = () => {
    const displayName = name.trim();
    if (displayName === '') {
      setError('Enter their name');
      return;
    }
    if (displayName === old) {
      onCancel();
      return;
    }
    setError(undefined);
    run(() =>
      renameStaff(person.id, displayName)
        .then((saved) => onDone(`${old} is now called ${saved.displayName}.`))
        .catch((cause: unknown) => {
          setError(refusal(cause));
        }),
    );
  };

  return (
    <form
      className="timeclock-editor"
      aria-label={`Rename ${old}`}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <h4>Rename {old}</h4>
      <p className="muted">Their PIN and role stay the same.</p>
      <label className="reports-date">
        Name
        <input
          type="text"
          maxLength={NAME_MAX}
          autoComplete="off"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
          }}
        />
      </label>
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      <div className="timeclock-editor-row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save name'}
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function DeactivateForm({
  person,
  onDone,
  onCancel,
}: {
  person: Employee;
  onDone: (message: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [error, setError] = useState<string | undefined>(undefined);
  const { busy, run } = useOnePress();
  const name = person.displayName;

  const submit = () => {
    setError(undefined);
    run(() =>
      deactivateStaff(person.id)
        .then(() => onDone(`${name} was deactivated and can no longer sign in.`))
        .catch((cause: unknown) => {
          setError(refusal(cause));
        }),
    );
  };

  return (
    <form
      className="timeclock-editor"
      aria-label={`Deactivate ${name}`}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <h4>Deactivate {name}?</h4>
      <p>
        {name} will be signed out everywhere and their PIN will stop working. Their past orders and
        hours are kept, and you can reactivate them later with a new PIN.
      </p>
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      <div className="timeclock-editor-row">
        <button type="submit" className="btn btn-danger" disabled={busy}>
          {busy ? 'Deactivating…' : `Deactivate ${name}`}
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          Keep {name}
        </button>
      </div>
    </form>
  );
}
