import type { ReactNode } from 'react';
import './charts.css';

/**
 * The Reports view's chart kit (wave 10). Every report section draws with these and only
 * these, so the page reads as one system:
 * - one hue (the shop's maroon) for the numbers of the chosen dates;
 * - a neutral grey for the dates they are compared with;
 * - the heat grid is that same maroon from faint to full;
 * - each chart has the same numbers in a table or in its hover text, never colour alone.
 * No chart library: plain HTML and CSS, so it works offline and prints.
 */

/** A report panel with its heading, an optional note under it and optional actions. */
export function Panel({
  id,
  title,
  note,
  actions,
  children,
}: {
  id: string;
  title: string;
  note?: string | undefined;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="reports-section" aria-labelledby={id}>
      <div className="reports-section-head">
        <h3 id={id}>{title}</h3>
        {actions}
      </div>
      {note !== undefined && <p className="muted rc-note">{note}</p>}
      {children}
    </section>
  );
}

/**
 * How a figure moved against the dates before: "+12.4%" in green, "−3.1%" in red, with the
 * word, so it never rests on colour. `goodWhenUp` false turns it round (a cancellation rate
 * going up is bad). `null` (nothing to compare with) shows a dash.
 */
export function Delta({
  now,
  before,
  goodWhenUp = true,
  label = 'against the dates before',
}: {
  now: number;
  before: number | null;
  goodWhenUp?: boolean;
  label?: string;
}) {
  if (before === null || before === 0)
    return (
      <span className="rc-delta rc-delta-flat" title={`Nothing to compare ${label}`}>
        —
      </span>
    );
  // Against the size of the earlier figure, as the hub does: up from a negative is still up.
  const change = (now - before) / Math.abs(before);
  const up = change > 0;
  const flat = Math.abs(change) < 0.0005;
  const good = flat ? undefined : up === goodWhenUp;
  const text = `${up ? '+' : flat ? '' : '−'}${(Math.abs(change) * 100).toFixed(1)}%`;
  return (
    <span
      className={`rc-delta ${good === undefined ? 'rc-delta-flat' : good ? 'rc-delta-good' : 'rc-delta-bad'}`}
      title={`${flat ? 'No change' : up ? 'Up' : 'Down'} ${label}`}
    >
      <span aria-hidden="true">{flat ? '→' : up ? '▲' : '▼'}</span> {text}
      <span className="rc-sr">
        {flat ? ' no change' : up ? ' up' : ' down'} {label}
      </span>
    </span>
  );
}

/** A headline figure: label, a large value, and under it a comparison or a short note. */
export function Stat({ label, value, foot }: { label: string; value: string; foot?: ReactNode }) {
  return (
    <div className="reports-figure rc-stat">
      <dt>{label}</dt>
      <dd>{value}</dd>
      {foot !== undefined && <dd className="rc-stat-foot">{foot}</dd>}
    </div>
  );
}

export interface ColumnPoint {
  /** Under the column, e.g. "Mon 9" or "6 PM". Keep it short. */
  label: string;
  value: number;
  /** The same point in the dates compared with (drawn as a grey column behind). */
  before?: number | undefined;
  /** The hover and focus text: say the label and the figures in words. */
  tip: string;
}

/**
 * Columns over time (days or hours): thin maroon columns rounded at the top on faint
 * quarter lines; an optional grey column behind each for the dates before. Decorative for
 * screen readers (aria-hidden): always put the same numbers in a table beside it.
 */
export function ColumnChart({
  points,
  height = 200,
  legend,
}: {
  points: readonly ColumnPoint[];
  height?: number;
  /** Names the two series when `before` is used, e.g. ["These dates", "The 7 days before"]. */
  legend?: readonly [string, string] | undefined;
}) {
  const max = Math.max(1, ...points.map((p) => Math.max(p.value, p.before ?? 0)));
  // With many columns, label every nth so the labels never collide.
  const every = Math.max(1, Math.ceil(points.length / 16));
  return (
    <div className="rc-columns-wrap" aria-hidden="true">
      {legend !== undefined && (
        <p className="rc-legend">
          <span className="rc-key rc-key-now" /> {legend[0]}
          <span className="rc-key rc-key-before" /> {legend[1]}
        </p>
      )}
      <div className="rc-columns" style={{ height: `${String(height)}px` }}>
        {points.map((p, i) => (
          <div
            key={`${p.label}-${String(i)}`}
            className={`rc-column${tipEnd(i, points.length) ? ' rc-tip-end' : ''}`}
            data-tip={p.tip}
          >
            {p.before !== undefined && (
              <span
                className="rc-column-before"
                style={{ height: `${String((p.before / max) * 100)}%` }}
              />
            )}
            <span
              className="rc-column-now"
              style={{ height: `${String((p.value / max) * 100)}%` }}
            />
            {i % every === 0 && <span className="rc-column-label">{p.label}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}

export interface RankRow {
  key: string;
  label: string;
  /** Sets the bar's length against the longest row. */
  value: number;
  /** The figure shown at the right, already formatted ("$412.50", "38"). */
  text: string;
  /** A second, quieter figure ("41 orders", "12.4%"). */
  detail?: string | undefined;
}

/**
 * A ranking: one row per thing, a bar as long as its value, the figure at the right. A real
 * list for screen readers. Use for top items, toppings, categories, employees, drivers.
 */
export function RankBars({ rows, label }: { rows: readonly RankRow[]; label: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ol className="rc-rank" aria-label={label}>
      {rows.map((r) => (
        <li key={r.key} className="rc-rank-row">
          <span className="rc-rank-label">{r.label}</span>
          <span className="rc-rank-track" aria-hidden="true">
            <span className="rc-rank-bar" style={{ width: `${String((r.value / max) * 100)}%` }} />
          </span>
          <span className="rc-rank-text">
            {r.text}
            {r.detail !== undefined && <small> {r.detail}</small>}
          </span>
        </li>
      ))}
    </ol>
  );
}

/**
 * Busy times: a grid of rows (days of the week) by columns (hours), each cell the shop's
 * maroon from faint to full by its share of the busiest cell. A real table: each cell holds
 * its figure for screen readers and shows it on hover.
 */
export function HeatGrid({
  caption,
  columns,
  rows,
}: {
  caption: string;
  columns: readonly string[];
  rows: readonly { label: string; cells: readonly { value: number; tip: string }[] }[];
}) {
  const max = Math.max(1, ...rows.flatMap((r) => r.cells.map((c) => c.value)));
  return (
    <div className="rc-heat-wrap">
      <table className="rc-heat">
        <caption className="rc-sr">{caption}</caption>
        <thead>
          <tr>
            <td />
            {columns.map((c) => (
              <th key={c} scope="col">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label}>
              <th scope="row">{r.label}</th>
              {r.cells.map((c, i) => {
                const share = c.value / max;
                const classes = [
                  share > 0.55 ? 'rc-heat-strong' : '',
                  tipEnd(i, r.cells.length) ? 'rc-tip-end' : '',
                ].filter(Boolean);
                return (
                  <td
                    key={columns[i] ?? String(i)}
                    className={classes.length === 0 ? undefined : classes.join(' ')}
                    style={{
                      // The chart colour from faint to full (tokens.css), by share of the busiest.
                      background:
                        c.value === 0
                          ? undefined
                          : `color-mix(in srgb, var(--chart-now) ${String(Math.round((0.08 + share * 0.92) * 100))}%, var(--chart-track))`,
                    }}
                    data-tip={c.tip}
                  >
                    <span className="rc-sr">{c.tip}</span>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * A mark in the right half of a chart opens its hover tip leftward (`rc-tip-end`), one in the
 * left half rightward, so a tip never reaches past the chart and widens the page.
 */
export function tipEnd(index: number, count: number): boolean {
  return index >= count / 2;
}

/** Minutes as "12 min" or "1 h 05"; a missing figure as a dash. */
export function minutesText(minutes: number | null): string {
  if (minutes === null) return '—';
  const whole = Math.round(minutes);
  return whole < 60
    ? `${String(whole)} min`
    : `${String(Math.floor(whole / 60))} h ${String(whole % 60).padStart(2, '0')}`;
}

/** Integer cents as "$1,234.56" (a minus sign for a negative amount). */
export function dollarsText(cents: number): string {
  const abs = Math.abs(cents);
  const text = `$${Math.trunc(abs / 100).toLocaleString('en-US')}.${String(abs % 100).padStart(2, '0')}`;
  return cents < 0 ? `−${text}` : text;
}

/** Basis points as "12.4%"; a missing figure as a dash. */
export function percentText(bps: number | null): string {
  return bps === null ? '—' : `${(bps / 100).toFixed(1)}%`;
}
