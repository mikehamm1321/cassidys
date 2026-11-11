import { useCallback, useEffect, useRef, useState } from 'react';
import type { MyPlannedShifts } from '@cassidys/contracts';
import { Button } from '@cassidys/ui';
import { ApiError, describeError } from '../api';
import { getMyShifts } from '../api/shift-plan';
import { groupShifts, timesLabel } from './myShiftsView';

export interface MyShiftsProps {
  onBack: () => void;
}

type Load =
  | { kind: 'loading' }
  | { kind: 'failed'; message: string }
  | { kind: 'ready'; mine: MyPlannedShifts };

/** Words for a failed load: the hub being away is the usual case, and says so plainly. */
function failure(cause: unknown): string {
  if (cause instanceof ApiError && (cause.code === 'NETWORK' || cause.status >= 500))
    return 'The hub is not answering, so your shifts cannot be shown right now.';
  return `Your shifts could not be loaded. ${describeError(cause)}`;
}

/**
 * "My shifts" (M9-T09a on the terminal): the signed-in person's own published shifts from
 * today on, by week and day. Read-only; the hub answers only for whoever is signed in, so
 * this screen never asks for anyone else's. Back and Escape return to where it was opened.
 */
export function MyShifts({ onBack }: MyShiftsProps) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const abort = useRef<AbortController | undefined>(undefined);

  const fetchShifts = useCallback(() => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoad({ kind: 'loading' });
    getMyShifts(controller.signal).then(
      (mine) => {
        if (!controller.signal.aborted) setLoad({ kind: 'ready', mine });
      },
      (cause: unknown) => {
        if (!controller.signal.aborted) setLoad({ kind: 'failed', message: failure(cause) });
      },
    );
  }, []);

  useEffect(() => {
    fetchShifts();
    return () => {
      abort.current?.abort();
    };
  }, [fetchShifts]);

  // Keyboard: focus starts on Back, and Escape closes (BLUEPRINT §13.4).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (document.querySelector('[role="dialog"], dialog[open]')) return;
      event.preventDefault();
      onBack();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [onBack]);

  return (
    <section className="pos-screen pos-my-shifts" aria-labelledby="my-shifts-title">
      <div className="pos-my-shifts-head">
        <h1 id="my-shifts-title" className="pos-title">
          My shifts
        </h1>
        <Button autoFocus variant="secondary" shortcut="Esc" onClick={onBack}>
          Back
        </Button>
      </div>
      {load.kind === 'loading' && (
        <p className="pos-centered" role="status">
          Loading your shifts…
        </p>
      )}
      {load.kind === 'failed' && (
        <div className="pos-my-shifts-problem" role="alert">
          <p>{load.message}</p>
          <Button variant="primary" onClick={fetchShifts}>
            Retry
          </Button>
        </div>
      )}
      {load.kind === 'ready' && <ShiftList mine={load.mine} />}
    </section>
  );
}

function ShiftList({ mine }: { mine: MyPlannedShifts }) {
  const weeks = groupShifts(mine);
  if (weeks.length === 0)
    return (
      <p className="pos-centered" role="status">
        No shifts published for you yet.
      </p>
    );
  return (
    <>
      <p className="pos-muted">Published shifts from today on. Ask a manager to change one.</p>
      {weeks.map((week) => (
        <section
          key={week.weekStart}
          className="pos-my-shifts-week"
          aria-labelledby={`my-shifts-${week.weekStart}`}
        >
          <h2 id={`my-shifts-${week.weekStart}`}>{week.label}</h2>
          <ul className="pos-my-shifts-days">
            {week.days.map((day) => (
              <li key={day.date} className="pos-my-shifts-day">
                <h3>
                  {day.today ? 'Today · ' : ''}
                  {day.label}
                </h3>
                <ul className="pos-my-shifts-list">
                  {day.shifts.map((shift) => (
                    <li key={shift.id} className="pos-my-shifts-shift">
                      <span className="pos-my-shifts-times">{timesLabel(shift)}</span>
                      {shift.role !== null && (
                        <span className="pos-my-shifts-role">{shift.role}</span>
                      )}
                      {shift.note !== null && (
                        <span className="pos-my-shifts-note">{shift.note}</span>
                      )}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}
