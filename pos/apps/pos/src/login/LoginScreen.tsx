import { useCallback, useEffect, useState } from 'react';
import { Button, PinPad, Tile, TileGrid, useToast, VersionTag } from '@cassidys/ui';
import { TimeClockPanel } from './TimeClockPanel';
import {
  describeError,
  employeesForPicker,
  loginWithPin,
  type EmployeeSummary,
  type StaffSession,
} from '../api';

export interface LoginScreenProps {
  /** Why the PIN screen is showing again ("Locked after inactivity…"). */
  notice?: string | undefined;
  onSignedIn: (session: StaffSession) => void;
}

/**
 * PIN sign-in on the touch pad. The staff picker is a convenience: the PIN
 * alone identifies the employee, so the screen works when the list is empty.
 * The PIN lives only in the pad until the one login request.
 */
export function LoginScreen({ notice, onSignedIn }: LoginScreenProps) {
  const toast = useToast();
  const [employees, setEmployees] = useState<EmployeeSummary[]>([]);
  const [employeeId, setEmployeeId] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The time clock (M9-T08d) shares this screen: PIN, see where you stand, punch.
  const [clock, setClock] = useState(false);
  const closeClock = useCallback(() => {
    setClock(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    employeesForPicker().then(
      (list) => {
        if (!cancelled) setEmployees(list);
      },
      () => undefined, // No picker, PIN still works.
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const submit = async (pin: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const session = await loginWithPin(pin, employeeId);
      // Error toasts stay until dealt with; a good sign-in deals with the failed one.
      toast.dismiss('pos-login-error');
      onSignedIn(session);
    } catch (cause) {
      const message = describeError(cause);
      setError(message);
      toast.show({ kind: 'error', title: 'Sign-in failed', message, id: 'pos-login-error' });
      setBusy(false);
    }
  };

  return (
    <section className="pos-screen pos-login" aria-labelledby="pos-login-title">
      <div className="pos-login-head">
        <h1 id="pos-login-title" className="pos-title">
          {clock ? 'Time clock' : 'Sign in'}
        </h1>
        {!clock && (
          <Button
            variant="secondary"
            size="lg"
            onClick={() => {
              setClock(true);
            }}
          >
            Time clock
          </Button>
        )}
      </div>
      {notice !== undefined && (
        <p className="pos-banner pos-banner-info" role="status">
          {notice}
        </p>
      )}
      {employees.length > 0 && (
        <TileGrid label="Who are you? (optional)" minTileWidth={160} className="pos-picker">
          {employees.map((employee) => (
            <Tile
              key={employee.id}
              label={employee.displayName}
              selected={employee.id === employeeId}
              onPress={() => {
                setEmployeeId(employee.id === employeeId ? undefined : employee.id);
              }}
            />
          ))}
        </TileGrid>
      )}
      {clock ? (
        <TimeClockPanel employeeId={employeeId} onDone={closeClock} />
      ) : (
        <>
          <PinPad
            autoFocus
            keyboardAnywhere
            error={error}
            disabled={busy}
            submitLabel="Sign in"
            onSubmit={(pin) => {
              void submit(pin);
            }}
          />
        </>
      )}
      <VersionTag />
    </section>
  );
}
