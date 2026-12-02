import type { ReactNode } from 'react';
import { cx, targetClass } from '../internal/cx';
import './status.css';

export type StatusState = 'ok' | 'degraded' | 'down' | 'unknown';

export const STATUS_TEXT: Readonly<Record<StatusState, string>> = {
  ok: 'OK',
  degraded: 'Degraded',
  down: 'Down',
  unknown: 'Unknown',
};

/* Colour alone is not enough under kitchen lighting; each state has a glyph too. */
const STATUS_GLYPH: Readonly<Record<StatusState, string>> = {
  ok: '✓',
  degraded: '!',
  down: '✕',
  unknown: '?',
};

export interface StatusLightProps {
  /** Stable key, e.g. "hub" | "internet" | "printer" | "reader". */
  id: string;
  label: string;
  state: StatusState;
  /** Jobs waiting behind this device (queued tickets, unsent orders). */
  queued?: number | undefined;
  /** One line of detail, e.g. "Kitchen printer offline since 6:12". */
  detail?: string | undefined;
  /** Makes the light a button (opens the print manager, reader setup, ...). */
  onPress?: (() => void) | undefined;
}

export function StatusLight({ id, label, state, queued, detail, onPress }: StatusLightProps) {
  const hasQueue = queued !== undefined && queued > 0;
  const spoken = [
    `${label}: ${STATUS_TEXT[state]}`,
    hasQueue ? `${queued} queued` : null,
    detail ?? null,
  ]
    .filter((part): part is string => part !== null)
    .join(', ');
  const content = (
    <>
      <span className={`ui-light-dot ui-light-dot-${state}`} aria-hidden="true">
        {STATUS_GLYPH[state]}
      </span>
      <span className="ui-light-label" aria-hidden="true">
        {label}
      </span>
      {hasQueue && (
        <span className="ui-light-queue" aria-hidden="true">
          {queued}
        </span>
      )}
      <span className="ui-sr-only">{spoken}</span>
    </>
  );
  const className = cx('ui-light', `ui-light-${state}`, targetClass());
  if (onPress === undefined) {
    return (
      <div className={className} data-light={id} data-state={state}>
        {content}
      </div>
    );
  }
  return (
    <button
      type="button"
      className={cx(className, 'ui-light-pressable')}
      data-light={id}
      data-state={state}
      onClick={() => {
        onPress();
      }}
    >
      {content}
    </button>
  );
}

export interface StatusHeaderProps {
  locationName: string;
  /** The brand mark at the very left (the POS shows the Cassidy's logo). */
  logo?: ReactNode;
  /** Null/undefined shows "Not signed in". */
  employeeName?: string | null | undefined;
  /** Centre slot: ticket number, order type, customer. */
  title?: ReactNode;
  lights: readonly StatusLightProps[];
  /** Right slot: clock, buttons. */
  children?: ReactNode;
}

/** The always-visible top bar (BLUEPRINT §13.1 #4: always show system state). */
export function StatusHeader({
  locationName,
  logo,
  employeeName,
  title,
  lights,
  children,
}: StatusHeaderProps) {
  return (
    <header className="ui-status-header">
      {logo !== undefined && <div className="ui-status-logo">{logo}</div>}
      <div className="ui-status-identity">
        <span className="ui-status-location">{locationName}</span>
        <span className="ui-status-employee">{employeeName ?? 'Not signed in'}</span>
      </div>
      {title !== undefined && <div className="ui-status-title">{title}</div>}
      <div className="ui-lights" role="group" aria-label="System status">
        {lights.map((light) => (
          <StatusLight key={light.id} {...light} />
        ))}
      </div>
      {children !== undefined && <div className="ui-status-right">{children}</div>}
    </header>
  );
}
