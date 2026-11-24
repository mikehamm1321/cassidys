import { useState } from 'react';
import type { DayOfWeek } from '@cassidys/contracts';
import { rowDomId } from '../../model/issues';
import {
  addOpening,
  hasHours,
  hoursNotes,
  MAX_OPENINGS,
  removeOpening,
  setDayOpen,
  setHoursOn,
  setLastOrder,
  setOpening,
  WEEK,
} from '../../model/storeHours';
import { Field, Toggle, useEditorReadOnly } from '../fields';
import type { SectionProps } from './types';

/**
 * R-100 (2026-11-23): the shop's opening hours and last-order times, a day to a row. Until
 * now they were shown as text that could not be changed. Nothing is decided here: the hub
 * refuses the website and the phone agent by these times, and never the counter.
 */

const ORDINAL = ['', ' (2nd)', ' (3rd)'];
const NTH = ['1st', '2nd', '3rd'];

function TimeField(props: {
  label: string;
  value: string;
  disabled: boolean;
  hint?: string;
  onChange: (value: string) => void;
}) {
  return (
    <Field label={props.label} {...(props.hint === undefined ? {} : { hint: props.hint })}>
      <input
        className="input"
        type="time"
        value={props.value}
        disabled={props.disabled}
        onChange={(e) => {
          props.onChange(e.target.value);
        }}
      />
    </Field>
  );
}

/** `hours.TUE.1.close` → "Closes (2nd)"; `lastOrder.TUE.delivery` → "Last delivery order". */
function fieldName(path: string): string {
  const [head, , a, b] = path.split('.');
  if (head === 'lastOrder') return a === 'delivery' ? 'Last delivery order' : 'Last order';
  const nth = ORDINAL[Number(a)] ?? '';
  return `${b === 'close' ? 'Closes' : 'Opens'}${nth}`;
}

export function HoursSection({ doc, onChange, issues }: SectionProps) {
  const readOnly = useEditorReadOnly();
  const [confirmOff, setConfirmOff] = useState(false);
  const on = hasHours(doc.hours);
  const notes = hoursNotes(doc.hours, doc.lastOrder);
  const setHours = (hours: typeof doc.hours) => {
    onChange({ ...doc, hours });
  };
  const problemsOf = (day: DayOfWeek) =>
    issues.all.filter(
      (i) => i.path.startsWith(`hours.${day}`) || i.path.startsWith(`lastOrder.${day}`),
    );

  return (
    <div className="section" id={rowDomId('hours')}>
      <h2>Store hours</h2>
      <p className="help">
        When the shop is open, and the last time an order is taken each night. Outside the opening
        hours, and after the last order, the website and the phone agent take no orders. The counter
        always can: the order screen shows a warning.
      </p>
      <p className="help">
        A closing time after midnight belongs to that night: 01:00 is 1 am. A blank last order is no
        limit; a blank last delivery order is the same as the last order.
      </p>
      <Toggle
        label="The shop has opening hours"
        offLabel="No opening hours"
        checked={on}
        disabled={readOnly}
        onChange={(next) => {
          if (next) setHours(setHoursOn(doc.hours, true));
          else setConfirmOff(true);
        }}
      />
      {!on && (
        <p className="help">
          With no opening hours the website and the phone agent take orders at any hour (until a
          day&rsquo;s last order, if one is set below).
        </p>
      )}
      {confirmOff && on && (
        <div className="confirm-row" role="group" aria-label="Remove all opening hours?">
          <p>
            Without opening hours the website and the phone agent take orders at any hour. The
            last-order times stay.
          </p>
          <button
            type="button"
            className="btn btn-danger"
            onClick={() => {
              setHours(setHoursOn(doc.hours, false));
              setConfirmOff(false);
            }}
          >
            Remove all opening hours
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setConfirmOff(false);
            }}
          >
            Keep the hours
          </button>
        </div>
      )}
      {notes.length > 0 && (
        <ul className="hours-notes" role="status">
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}

      {WEEK.map(({ day, name }) => {
        const openings = doc.hours[day] ?? [];
        const open = openings.length > 0;
        const last = doc.lastOrder[day];
        const problems = problemsOf(day);
        return (
          <fieldset key={day} className="hours-day" aria-label={name}>
            <legend>{name}</legend>
            {problems.length > 0 && (
              <ul className="row-issues" role="alert">
                {problems.map((p) => (
                  <li key={p.path}>{fieldName(p.path)}: enter a time (like 11:00 or 22:30).</li>
                ))}
              </ul>
            )}
            {on && (
              <Toggle
                label={`Open on ${name}`}
                offLabel="Closed"
                checked={open}
                disabled={readOnly}
                onChange={(next) => {
                  setHours(setDayOpen(doc.hours, day, next));
                }}
              />
            )}
            {on &&
              openings.map((o, i) => (
                <div className="hours-opening" key={i}>
                  <TimeField
                    label={`Opens${ORDINAL[i] ?? ''}`}
                    value={o.open}
                    disabled={readOnly}
                    onChange={(value) => {
                      setHours(setOpening(doc.hours, day, i, { open: value }));
                    }}
                  />
                  <TimeField
                    label={`Closes${ORDINAL[i] ?? ''}`}
                    value={o.close}
                    disabled={readOnly}
                    onChange={(value) => {
                      setHours(setOpening(doc.hours, day, i, { close: value }));
                    }}
                  />
                  {!readOnly && openings.length > 1 && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      aria-label={`Remove the ${NTH[i] ?? ''} opening on ${name}`}
                      onClick={() => {
                        setHours(removeOpening(doc.hours, day, i));
                      }}
                    >
                      Remove
                    </button>
                  )}
                </div>
              ))}
            {on && open && !readOnly && openings.length < MAX_OPENINGS && (
              <button
                type="button"
                className="btn btn-add"
                aria-label={`Add another opening on ${name}`}
                onClick={() => {
                  setHours(addOpening(doc.hours, day));
                }}
              >
                Add another opening
              </button>
            )}
            <div className="hours-opening">
              <TimeField
                label="Last order"
                value={last?.allOrders ?? ''}
                disabled={readOnly}
                onChange={(value) => {
                  onChange({
                    ...doc,
                    lastOrder: setLastOrder(doc.lastOrder, day, { allOrders: value }),
                  });
                }}
              />
              <TimeField
                label="Last delivery order"
                value={last?.delivery ?? ''}
                disabled={readOnly || last === undefined}
                onChange={(value) => {
                  onChange({
                    ...doc,
                    lastOrder: setLastOrder(doc.lastOrder, day, { delivery: value }),
                  });
                }}
              />
            </div>
          </fieldset>
        );
      })}
    </div>
  );
}
