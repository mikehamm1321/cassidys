import { useEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import {
  AUDIT_ACTION_LABELS,
  AUDIT_MAX_DAYS,
  isOwnerOnlyAuditEntry,
  type AuditLogEntry,
} from '@cassidys/contracts';
import { getActivity, getActivityEntry, type ActivityFilter } from '../api/audit';
import { addDays, businessDate } from '../api/reports';
import { describeError } from '../state/useMenuEditor';

/** Groups of actions by the start of their code (the hub matches `CODE_*` as a prefix). */
const GROUPS: { prefix: string; label: string; ownerOnly?: boolean }[] = [
  { prefix: 'TENDER_', label: 'All payment changes' },
  { prefix: 'CARD_', label: 'All card actions' },
  { prefix: 'CUSTOMER_', label: 'All customer actions' },
  { prefix: 'MENU_', label: 'All menu changes' },
  { prefix: 'PRINT_', label: 'All printing' },
  { prefix: 'DEVICE_', label: 'All device actions' },
  { prefix: 'STAFF_', label: 'All staff changes', ownerOnly: true },
];

const SELECT_STYLE = { minHeight: 44, font: 'inherit', padding: '0 8px' } as const;

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });

const target = (e: AuditLogEntry) =>
  e.targetType === null ? '—' : `${e.targetType}${e.targetId === null ? '' : ` ${e.targetId}`}`;

function daysBetween(from: string, to: string): number {
  return (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000;
}

/**
 * M6-T10: who did what in the shop, from the hub's audit log. Filters by business date,
 * action, person and target; newest first, 50 at a time. One entry's stored details (names,
 * old and new values) load only when someone opens it. Staff, PIN and role entries reach
 * the owner only: the hub leaves them out for everyone else.
 */
export function ActivityTab({
  now = () => new Date(),
  canSeeStaff = false,
}: {
  now?: () => Date;
  /** STAFF_MANAGE: the owner's staff entries are in the list, so offer them as filters. */
  canSeeStaff?: boolean;
}) {
  const today = businessDate(now());
  const initial: ActivityFilter = {
    from: addDays(today, -6),
    to: today,
    action: '',
    employeeId: '',
    targetType: '',
    targetId: '',
  };
  const [draft, setDraft] = useState<ActivityFilter>(initial);
  const [applied, setApplied] = useState<ActivityFilter>(initial);
  const [open, setOpen] = useState<string | undefined>(undefined);
  // Everyone seen in the results so far, for the "Who" filter (managers cannot list staff).
  const [people, setPeople] = useState<ReadonlyMap<string, string>>(new Map());

  const problem =
    draft.from === '' || draft.to === ''
      ? 'Choose both dates.'
      : draft.from > draft.to
        ? 'The start date must be on or before the end date.'
        : daysBetween(draft.from, draft.to) >= AUDIT_MAX_DAYS
          ? `Choose at most ${String(AUDIT_MAX_DAYS)} days.`
          : undefined;

  const list = useInfiniteQuery({
    queryKey: ['activity', applied],
    queryFn: ({ pageParam }) => getActivity(applied, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    retry: false,
  });
  const entries = list.data?.pages.flatMap((p) => p.entries) ?? [];

  useEffect(() => {
    const found = new Map(people);
    for (const e of list.data?.pages.flatMap((p) => p.entries) ?? [])
      if (e.employeeId !== null && e.employeeName !== null) found.set(e.employeeId, e.employeeName);
    if (found.size !== people.size) setPeople(found);
  }, [list.data, people]);

  const set = (key: keyof ActivityFilter) => (value: string) => {
    setDraft((d) => ({ ...d, [key]: value }));
  };
  const actions = Object.entries(AUDIT_ACTION_LABELS)
    .filter(([code]) => canSeeStaff || !isOwnerOnlyAuditEntry(code, null))
    .sort((a, b) => a[1].localeCompare(b[1]));

  return (
    <section className="reports" aria-labelledby="activity-title">
      <div className="reports-head">
        <h2 id="activity-title">Activity</h2>
        <p className="muted">
          Who did what, newest first: refunds, voids, menu changes, settings and more, by business
          date.
        </p>
      </div>
      <form
        className="reports-range"
        aria-label="Search the activity"
        onSubmit={(e) => {
          e.preventDefault();
          if (problem !== undefined) return;
          setOpen(undefined);
          setApplied({ ...draft, targetId: draft.targetId.trim() });
        }}
      >
        <label className="reports-date">
          From
          <input
            type="date"
            value={draft.from}
            max={draft.to}
            onChange={(e) => {
              set('from')(e.target.value);
            }}
          />
        </label>
        <label className="reports-date">
          To
          <input
            type="date"
            value={draft.to}
            min={draft.from}
            onChange={(e) => {
              set('to')(e.target.value);
            }}
          />
        </label>
        <label className="reports-date">
          What
          <select
            aria-label="What"
            style={SELECT_STYLE}
            value={draft.action}
            onChange={(e) => {
              set('action')(e.target.value);
            }}
          >
            <option value="">Anything</option>
            {GROUPS.filter((g) => canSeeStaff || g.ownerOnly !== true).map((g) => (
              <option key={g.prefix} value={`${g.prefix}*`}>
                {g.label}
              </option>
            ))}
            {actions.map(([code, label]) => (
              <option key={code} value={code}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="reports-date">
          Who
          <select
            aria-label="Who"
            style={SELECT_STYLE}
            value={draft.employeeId}
            onChange={(e) => {
              set('employeeId')(e.target.value);
            }}
          >
            <option value="">Anyone</option>
            {[...people.entries()]
              .sort((a, b) => a[1].localeCompare(b[1]))
              .map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
          </select>
        </label>
        <label className="reports-date">
          About
          <select
            aria-label="About"
            style={SELECT_STYLE}
            value={draft.targetType}
            onChange={(e) => {
              set('targetType')(e.target.value);
            }}
          >
            <option value="">Anything</option>
            <option value="order">An order</option>
            <option value="customer">A customer</option>
            <option value="menu_item">A menu item</option>
            <option value="device">A device</option>
            <option value="location">Shop settings</option>
            {canSeeStaff && <option value="employee">A staff member</option>}
          </select>
        </label>
        <label className="reports-date">
          Id (optional)
          <input
            type="text"
            value={draft.targetId}
            maxLength={200}
            onChange={(e) => {
              set('targetId')(e.target.value);
            }}
          />
        </label>
        <button type="submit" className="btn btn-primary" disabled={problem !== undefined}>
          Search
        </button>
      </form>
      {problem !== undefined && (
        <div className="banner banner-error" role="alert">
          {problem}
        </div>
      )}
      {list.isPending && <p className="loading">Loading activity…</p>}
      {list.error !== null && (
        <div className="banner banner-error" role="alert">
          Could not load the activity: {describeError(list.error)}
        </div>
      )}
      {list.data !== undefined &&
        (entries.length === 0 ? (
          <p className="muted">Nothing found for this search.</p>
        ) : (
          <div className="table-scroll">
            <table className="grid-table reports-table" aria-label="Activity">
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">What</th>
                  <th scope="col">Who</th>
                  <th scope="col">Device</th>
                  <th scope="col">About</th>
                  <th scope="col">Reason</th>
                  <th scope="col">Details</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((e) => (
                  <tr key={e.id}>
                    <td>{when(e.occurredAt)}</td>
                    <td>{e.label}</td>
                    <td>{e.employeeName ?? (e.employeeId === null ? 'The system' : 'Unknown')}</td>
                    <td>{e.deviceName ?? '—'}</td>
                    <td>{target(e)}</td>
                    <td>{e.reason ?? '—'}</td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-small"
                        aria-expanded={open === e.id}
                        aria-label={`Details of ${e.label} at ${when(e.occurredAt)}`}
                        onClick={() => {
                          setOpen(open === e.id ? undefined : e.id);
                        }}
                      >
                        {open === e.id ? 'Close' : 'Details'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      {list.hasNextPage && (
        <button
          type="button"
          className="btn"
          disabled={list.isFetchingNextPage}
          onClick={() => {
            void list.fetchNextPage();
          }}
        >
          {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
        </button>
      )}
      {open !== undefined && (
        <ActivityEntry
          id={open}
          onClose={() => {
            setOpen(undefined);
          }}
        />
      )}
    </section>
  );
}

function show(value: unknown): string {
  if (value === null) return '—';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

function ActivityEntry({ id, onClose }: { id: string; onClose: () => void }) {
  // Not kept after the panel closes: the details can hold personal data.
  const entry = useQuery({
    queryKey: ['activity-entry', id],
    queryFn: () => getActivityEntry(id),
    retry: false,
    gcTime: 0,
  });
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (entry.data !== undefined) heading.current?.focus();
  }, [entry.data]);
  return (
    <section className="reports-section" aria-label="Activity details">
      {entry.isPending && <p className="loading">Loading the entry…</p>}
      {entry.error !== null && (
        <div className="banner banner-error" role="alert">
          Could not load the entry: {describeError(entry.error)}
        </div>
      )}
      {entry.data !== undefined && (
        <>
          <div className="reports-section-head">
            <h3 ref={heading} tabIndex={-1}>
              {entry.data.entry.label}
            </h3>
            <button type="button" className="btn btn-small" onClick={onClose}>
              Close
            </button>
          </div>
          <dl aria-label="Entry">
            <dt>When</dt>
            <dd>{when(entry.data.entry.occurredAt)}</dd>
            <dt>Action code</dt>
            <dd>{entry.data.entry.action}</dd>
            <dt>Who</dt>
            <dd>{entry.data.entry.employeeName ?? entry.data.entry.employeeId ?? 'The system'}</dd>
            <dt>Device</dt>
            <dd>{entry.data.entry.deviceName ?? entry.data.entry.deviceId ?? '—'}</dd>
            <dt>About</dt>
            <dd>{target(entry.data.entry)}</dd>
            <dt>Reason</dt>
            <dd>{entry.data.entry.reason ?? '—'}</dd>
          </dl>
          <h4>What was recorded</h4>
          {Object.keys(entry.data.details).length === 0 ? (
            <p className="muted">Nothing more was recorded.</p>
          ) : (
            <dl aria-label="What was recorded">
              {Object.entries(entry.data.details).map(([key, value]) => (
                <div key={key}>
                  <dt>{key}</dt>
                  <dd>
                    <code>{show(value)}</code>
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {entry.data.withheld.length > 0 && (
            <p className="banner banner-info" role="status">
              Not shown because it looks like a PIN, key or code: {entry.data.withheld.join(', ')}.
            </p>
          )}
        </>
      )}
    </section>
  );
}
