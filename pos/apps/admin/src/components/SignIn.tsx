import { useEffect, useState } from 'react';
import { VersionTag } from '@cassidys/ui/version-tag';

interface SubmitLike {
  preventDefault(): void;
}
import { employeesForPicker, type EmployeeSummary } from '../api/auth';
import type { StaffSession } from '../state/useStaffSession';

/**
 * Pairing and PIN sign-in for the admin console (M3-T02). The PIN never
 * leaves this form except in the login request; the field is cleared after
 * every attempt.
 */
export function SignIn({ auth }: { auth: StaffSession }) {
  if (auth.gate.status === 'checking') {
    return (
      <main className="signin">
        <p role="status">Checking your session…</p>
      </main>
    );
  }
  if (auth.gate.status === 'pair') return <PairForm auth={auth} />;
  return <PinForm auth={auth} notice={auth.gate.status === 'pin' ? auth.gate.notice : undefined} />;
}

function PairForm({ auth }: { auth: StaffSession }) {
  const [code, setCode] = useState('');
  const [name, setName] = useState('Office PC');
  const submit = (e: SubmitLike) => {
    e.preventDefault();
    void auth.pair(code.trim(), name.trim());
  };
  return (
    <main className="signin">
      <form className="signin-card" onSubmit={submit}>
        <h1>Pair this computer with the hub</h1>
        <p>
          Run <code>pnpm hub:pair</code> on the hub (or ask a manager for a pairing code) and type
          the six digits here. You only do this once per computer.
        </p>
        <label className="field">
          <span className="field-label">Pairing code</span>
          <input
            className="input"
            inputMode="numeric"
            pattern="\d{6}"
            maxLength={6}
            autoComplete="one-time-code"
            value={code}
            onChange={(e) => {
              setCode(e.target.value.replace(/\D/g, ''));
            }}
            required
          />
        </label>
        <label className="field">
          <span className="field-label">Name for this computer</span>
          <input
            className="input"
            value={name}
            maxLength={64}
            onChange={(e) => {
              setName(e.target.value);
            }}
            required
          />
        </label>
        {auth.error !== undefined && (
          <p className="banner banner-error" role="alert">
            {auth.error}
          </p>
        )}
        <button
          type="submit"
          className="btn btn-primary"
          disabled={auth.busy || code.length !== 6 || name.trim() === ''}
        >
          {auth.busy ? 'Pairing…' : 'Pair'}
        </button>
      </form>
    </main>
  );
}

function PinForm({ auth, notice }: { auth: StaffSession; notice: string | undefined }) {
  const [pin, setPin] = useState('');
  const [employeeId, setEmployeeId] = useState('');
  const [employees, setEmployees] = useState<EmployeeSummary[]>([]);

  useEffect(() => {
    let cancelled = false;
    employeesForPicker().then(
      (list) => {
        if (!cancelled) setEmployees(list);
      },
      () => undefined, // The picker is a convenience; the PIN alone identifies the employee.
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const submit = (e: SubmitLike) => {
    e.preventDefault();
    const entered = pin;
    setPin('');
    void auth.login(entered, employeeId === '' ? undefined : employeeId);
  };

  return (
    <main className="signin">
      <form className="signin-card" onSubmit={submit}>
        <h1>Sign in</h1>
        {notice !== undefined && (
          <p className="banner banner-info" role="status">
            {notice}
          </p>
        )}
        {employees.length > 0 && (
          <label className="field">
            <span className="field-label">Who are you? (optional)</span>
            <select
              className="input"
              value={employeeId}
              onChange={(e) => {
                setEmployeeId(e.target.value);
              }}
            >
              <option value="">Just my PIN</option>
              {employees.map((emp) => (
                <option key={emp.id} value={emp.id}>
                  {emp.displayName}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          <span className="field-label">PIN</span>
          <input
            className="input input-pin"
            type="password"
            inputMode="numeric"
            pattern="\d{4,6}"
            maxLength={6}
            autoComplete="off"
            autoFocus
            value={pin}
            onChange={(e) => {
              setPin(e.target.value.replace(/\D/g, ''));
            }}
            required
          />
        </label>
        {auth.error !== undefined && (
          <p className="banner banner-error" role="alert">
            {auth.error}
          </p>
        )}
        <button type="submit" className="btn btn-primary" disabled={auth.busy || pin.length < 4}>
          {auth.busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
      <VersionTag />
    </main>
  );
}
