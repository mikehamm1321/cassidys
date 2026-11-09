import { useEffect, useState } from 'react';
import type { TimeClockState, TimePunchAction } from '@cassidys/contracts';
import { Button, PinPad, useToast } from '@cassidys/ui';
import { describeError } from '../api';
import { timeClockPunch, timeClockStatus } from '../api/time-clock';

/** Back to sign-in on its own if nobody taps for this long (the PIN is held only meanwhile). */
const IDLE_MS = 30_000;

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const duration = (minutes: number) =>
  minutes < 60
    ? `${String(minutes)} min`
    : `${String(Math.floor(minutes / 60))} h ${String(minutes % 60)} min`;

const PUNCH_LABEL: Record<TimePunchAction, string> = {
  CLOCK_IN: 'Clock in',
  CLOCK_OUT: 'Clock out',
  MEAL_START: 'Start meal break',
  REST_START: 'Start rest break',
  BREAK_END: 'End break',
};
const DONE: Record<TimePunchAction, string> = {
  CLOCK_IN: 'Clocked in',
  CLOCK_OUT: 'Clocked out',
  MEAL_START: 'Meal break started',
  REST_START: 'Rest break started',
  BREAK_END: 'Break ended',
};

/** What can be punched now, the usual next step first. */
function choices(status: TimeClockState['status']): TimePunchAction[] {
  switch (status) {
    case 'OFF':
      return ['CLOCK_IN'];
    case 'WORKING':
      return ['MEAL_START', 'REST_START', 'CLOCK_OUT'];
    case 'ON_MEAL':
    case 'ON_REST':
      return ['BREAK_END', 'CLOCK_OUT'];
  }
}

function standing(s: TimeClockState): string {
  const shift = s.shift;
  if (s.status === 'OFF' || shift === null) return 'Not clocked in';
  const open = shift.breaks.find((b) => b.endAt === null);
  const worked = `${duration(shift.workedMinutes)} worked`;
  if (open !== undefined)
    return `On a ${open.kind === 'MEAL' ? 'meal' : 'rest'} break since ${time(open.startAt)} · ${worked}`;
  return `Clocked in since ${time(shift.clockInAt)} · ${worked}`;
}

/**
 * The time clock on the sign-in screen (M9-T08d): type the PIN, see where you stand, tap
 * the punch. No POS session is opened; the screen returns to sign-in after each punch or
 * when nobody taps for 30 seconds.
 */
export function TimeClockPanel({
  employeeId,
  onDone,
}: {
  employeeId: string | undefined;
  onDone: () => void;
}) {
  const toast = useToast();
  const [pin, setPin] = useState<string | undefined>(undefined);
  const [state, setState] = useState<TimeClockState | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(onDone, IDLE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [onDone, state, error]);

  const look = async (entered: string) => {
    setBusy(true);
    setError(null);
    try {
      setState(await timeClockStatus(entered, employeeId));
      setPin(entered);
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };

  const punch = async (action: TimePunchAction) => {
    if (pin === undefined || state === undefined) return;
    setBusy(true);
    try {
      const after = await timeClockPunch(pin, action, employeeId);
      toast.show({
        kind: 'success',
        title: `${DONE[action]}, ${after.employee.displayName}`,
        message: after.punched === undefined ? '' : `at ${time(after.punched.at)}`,
        id: 'pos-time-clock',
      });
      onDone();
    } catch (cause) {
      toast.show({
        kind: 'error',
        title: 'Time clock',
        message: describeError(cause),
        id: 'pos-time-clock',
      });
      // Show where they stand now (another terminal may have punched meanwhile).
      try {
        setState(await timeClockStatus(pin, employeeId));
      } catch {
        onDone();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="pos-timeclock" aria-label="Clock in or out">
      {state === undefined ? (
        <>
          <p className="pos-muted">Type your PIN to clock in or out, or take a break.</p>
          <PinPad
            autoFocus
            keyboardAnywhere
            error={error}
            disabled={busy}
            submitLabel="Continue"
            onSubmit={(entered) => {
              void look(entered);
            }}
          />
        </>
      ) : (
        <div className="pos-timeclock-card" role="group" aria-label={state.employee.displayName}>
          <p className="pos-timeclock-name">{state.employee.displayName}</p>
          <p className="pos-timeclock-status" role="status">
            {standing(state)}
          </p>
          <div className="pos-timeclock-actions">
            {choices(state.status).map((action, i) => (
              <Button
                key={action}
                size="lg"
                // Highlight the usual next step, except while working: a meal and clocking out
                // are equally likely, and a highlighted wrong default invites a mis-tap.
                variant={i === 0 && state.status !== 'WORKING' ? 'primary' : 'secondary'}
                disabled={busy}
                onClick={() => {
                  void punch(action);
                }}
              >
                {PUNCH_LABEL[action]}
              </Button>
            ))}
          </div>
        </div>
      )}
      <Button variant="secondary" size="lg" onClick={onDone}>
        Back to sign in
      </Button>
    </section>
  );
}
