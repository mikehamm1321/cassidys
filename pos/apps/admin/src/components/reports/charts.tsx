import {
  useEffect,
  useId,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type { ReportCompare, SummaryChange } from '@cassidys/contracts';
import { cents as asCents, formatCents } from '@cassidys/domain';
import { DEFINITIONS, type DefinitionKey } from './definitions';
import { describeRange } from './dates';
import './charts.css';

/**
 * The Reports view's chart kit (wave 10). Every report section draws with these and only
 * these, so the page reads as one system:
 * - one hue (the shop's maroon) for the numbers of the chosen dates;
 * - a neutral grey for the dates they are compared with;
 * - the heat grid is that same maroon from faint to full;
 * - each chart has the same numbers in a table or in its tip, never colour alone.
 * A chart's tip opens on hover, on a tap, and when the chart has the keyboard (arrow keys
 * step through it). No chart library: plain HTML and CSS, so it works offline and prints
 * (print.css outlines and hatches what the screen fills).
 */

/**
 * A small (i) beside a heading. Tap or press it (or hover with a mouse) to read what the
 * figure means; Escape or moving away closes it. The glyph is drawn by CSS, so the heading's
 * own text stays exactly what it was.
 */
export function InfoTip({ term, define }: { term: string; define: DefinitionKey }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <span
      className="rc-info"
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse') setOpen(true);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === 'mouse') setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') setOpen(false);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        type="button"
        className="rc-info-btn"
        aria-label={`What ${term} means`}
        aria-expanded={open}
        aria-describedby={open ? id : undefined}
        onClick={() => {
          setOpen((was) => !was);
        }}
      />
      {open && (
        <span role="tooltip" id={id} className="rc-info-pop">
          {DEFINITIONS[define]}
        </span>
      )}
    </span>
  );
}

/** A report panel with its heading, an optional note under it and optional actions. */
export function Panel({
  id,
  title,
  note,
  define,
  actions,
  children,
}: {
  id: string;
  title: string;
  note?: string | undefined;
  /** The (i) beside the title: what this panel's figures mean (definitions.ts). */
  define?: DefinitionKey | undefined;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="reports-section" aria-labelledby={id}>
      <div className="reports-section-head">
        <h3 id={id}>{title}</h3>
        {define !== undefined && <InfoTip term={title} define={define} />}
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
export function Stat({
  label,
  value,
  foot,
  define,
  lead = false,
}: {
  label: string;
  value: string;
  foot?: ReactNode;
  /** The (i) beside the label: what the figure means (definitions.ts). */
  define?: DefinitionKey | undefined;
  /** One of the first row: a larger figure. */
  lead?: boolean;
}) {
  return (
    <div className={`reports-figure rc-stat${lead ? ' rc-stat-lead' : ''}`}>
      <dt>
        {label}
        {define !== undefined && <InfoTip term={label} define={define} />}
      </dt>
      <dd>{value}</dd>
      {foot !== undefined && <dd className="rc-stat-foot">{foot}</dd>}
    </div>
  );
}

/**
 * Which mark of a chart shows its tip. One tab stop for the whole chart: a tap on a mark,
 * or the arrow keys once the chart has the keyboard, choose it; Escape, or leaving the
 * chart, closes it. `perRow` is how many marks one row of a grid has (up and down move by it).
 */
export function useTipNav(count: number, perRow = count) {
  const [active, setActive] = useState<number | undefined>(undefined);
  const group = {
    tabIndex: 0,
    onFocus: () => {
      setActive((was) => was ?? 0);
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setActive(undefined);
    },
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      const at = active ?? 0;
      const move = (to: number) => {
        event.preventDefault();
        setActive(Math.min(count - 1, Math.max(0, to)));
      };
      switch (event.key) {
        case 'ArrowRight':
          move(at + 1);
          break;
        case 'ArrowLeft':
          move(at - 1);
          break;
        case 'ArrowDown':
          if (perRow < count) move(at + perRow);
          break;
        case 'ArrowUp':
          if (perRow < count) move(at - perRow);
          break;
        case 'Home':
          move(0);
          break;
        case 'End':
          move(count - 1);
          break;
        case 'Escape':
          setActive(undefined);
          break;
        default:
      }
    },
  };
  /** Put on each mark: it shows its tip when it is the chosen one, and a tap chooses it. */
  const mark = (index: number) => ({
    'data-active': active === index ? 'true' : undefined,
    onClick: () => {
      setActive(index);
    },
  });
  return { active, group, mark };
}

export interface ColumnPoint {
  /** Under the column, e.g. "Mon 9" or "6 PM". Keep it short. */
  label: string;
  value: number;
  /** The same point in the dates compared with (drawn as a grey column behind). */
  before?: number | undefined;
  /** RPT-R56: a second series drawn as a short dark bar across the column (a rolling average). */
  line?: number | undefined;
  /** The tip text: say the label and the figures in words. */
  tip: string;
}

/** How the y-axis writes a value: dollars (the values are cents), a count, or minutes. */
export type AxisFormat = 'money' | 'count' | 'minutes';

const STEPS = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10] as const;

/**
 * Round axis values for a chart whose biggest value is `max`: about four steps of a round
 * size (1, 2, 2.5, 5 and so on times a power of ten), never below `unit` (100 for cents, so
 * a dollar axis is whole dollars; 1 for counts). `top` is the last tick: at least `max`.
 */
export function niceAxis(max: number, unit = 1): { ticks: number[]; top: number } {
  if (!(max > 0)) return { ticks: [0, unit], top: unit };
  const raw = max / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const factor = STEPS.find((s) => s * power >= raw) ?? 10;
  const step = Math.max(unit, Math.ceil((factor * power) / unit) * unit);
  const count = Math.max(1, Math.ceil(max / step));
  return { ticks: Array.from({ length: count + 1 }, (_, i) => i * step), top: count * step };
}

/** One tick value as the axis writes it: "$50", "$1,200", "8", "15 min". */
export function axisText(value: number, format: AxisFormat): string {
  if (format === 'money') return `$${(value / 100).toLocaleString('en-US')}`;
  if (format === 'minutes') return `${String(Math.round(value * 10) / 10)} min`;
  return String(Math.round(value * 10) / 10);
}

/**
 * Columns over time (days or hours): thin maroon columns rounded at the top on faint lines,
 * with the values on the y-axis; an optional grey column behind each for the dates before.
 * The tip opens on hover, on a tap, and on the arrow keys. Always put the same numbers in
 * a table beside it.
 */
export function ColumnChart({
  points,
  height = 200,
  legend,
  format = 'count',
  label = 'Chart',
  lineLegend,
  onChoose,
}: {
  points: readonly ColumnPoint[];
  height?: number;
  /** Names the two series when `before` is used, e.g. ["These dates", "The 7 days before"]. */
  legend?: readonly [string, string] | undefined;
  /** How the y-axis writes its values. */
  format?: AxisFormat;
  /** Names the chart for screen readers and keyboard users. */
  label?: string;
  /** RPT-R56: names the `line` series in the legend, e.g. "7-day average". */
  lineLegend?: string | undefined;
  /** RPT-R56: told which column was chosen (a tap, or the arrow keys). */
  onChoose?: ((index: number) => void) | undefined;
}) {
  const max = Math.max(0, ...points.map((p) => Math.max(p.value, p.before ?? 0, p.line ?? 0)));
  const { ticks, top } = niceAxis(max, format === 'money' ? 100 : 1);
  // With many columns, label every nth so the labels never collide.
  const every = Math.max(1, Math.ceil(points.length / 16));
  const nav = useTipNav(points.length);
  const shown = nav.active === undefined ? undefined : points[nav.active];
  const chosen = nav.active;
  useEffect(() => {
    // Only when the chosen column changes (a new callback each render is not a new choice).
    if (chosen !== undefined) onChoose?.(chosen);
  }, [chosen]);
  return (
    <div className="rc-columns-wrap">
      {(legend !== undefined || lineLegend !== undefined) && (
        <p className="rc-legend" aria-hidden="true">
          {legend !== undefined && (
            <>
              <span className="rc-key rc-key-now" /> {legend[0]}
              <span className="rc-key rc-key-before" /> {legend[1]}
            </>
          )}
          {lineLegend !== undefined && (
            <>
              <span className="rc-key-line" /> {lineLegend}
            </>
          )}
        </p>
      )}
      <div className="rc-plot" style={{ height: `${String(height)}px` }}>
        <div className="rc-axis" aria-hidden="true">
          <div className="rc-axis-inner">
            {ticks.map((t) => (
              <span
                key={t}
                className="rc-axis-tick"
                style={{ bottom: `${String((t / top) * 100)}%` }}
              >
                {axisText(t, format)}
              </span>
            ))}
          </div>
        </div>
        <div
          className="rc-columns"
          role="group"
          aria-label={`${label}. The same numbers are in the table. Arrow keys step through the columns.`}
          {...nav.group}
        >
          <div className="rc-grid" aria-hidden="true">
            {ticks.map((t) => (
              <span
                key={t}
                className="rc-grid-line"
                style={{ bottom: `${String((t / top) * 100)}%` }}
              />
            ))}
          </div>
          {points.map((p, i) => (
            <div
              key={`${p.label}-${String(i)}`}
              className={`rc-column${tipEnd(i, points.length) ? ' rc-tip-end' : ''}`}
              data-tip={p.tip}
              aria-hidden="true"
              {...nav.mark(i)}
            >
              {p.before !== undefined && (
                <span
                  className="rc-column-before"
                  style={{ height: `${String((p.before / top) * 100)}%` }}
                />
              )}
              <span
                className="rc-column-now"
                style={{ height: `${String((p.value / top) * 100)}%` }}
              />
              {p.line !== undefined && (
                <span
                  className="rc-column-line"
                  style={{ bottom: `${String((p.line / top) * 100)}%` }}
                />
              )}
              {i % every === 0 && <span className="rc-column-label">{p.label}</span>}
            </div>
          ))}
        </div>
      </div>
      <span className="rc-sr" aria-live="polite">
        {shown?.tip}
      </span>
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
 * its figure for screen readers, shows it as a tip (hover, tap, or the arrow keys) and, on
 * paper, as a printed figure.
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
  const nav = useTipNav(rows.length * columns.length, columns.length);
  return (
    <div
      className="rc-heat-wrap"
      role="group"
      aria-label={`${caption}. Arrow keys step through the cells.`}
      {...nav.group}
    >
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
          {rows.map((r, row) => (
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
                    {...nav.mark(row * columns.length + i)}
                  >
                    <span className="rc-sr">{c.tip}</span>
                    {c.value > 0 && (
                      <span className="rc-heat-figure" aria-hidden="true">
                        {c.value}
                      </span>
                    )}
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
 * A mark in the right half of a chart opens its tip leftward (`rc-tip-end`), one in the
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

/** Integer cents as "$1,234.56" ("-$5.00" when negative): `formatCents`, as everywhere else. */
export function dollarsText(cents: number): string {
  return formatCents(asCents(cents));
}

/** Basis points as "12.4%"; a missing figure as a dash. */
export function percentText(bps: number | null): string {
  return bps === null ? '—' : `${(bps / 100).toFixed(1)}%`;
}

/**
 * RPT-R56 (G8): what a report's figures were compared with, in words, for every delta label:
 * "the day before", "the 7 days before", "the same weekday over the last 4 weeks (average of
 * 3)", "the same weekday last year, Fri 28 Nov 2025". `days` is the length of the chosen range.
 */
export function comparedWithText(compare: ReportCompare | undefined, days: number): string {
  const one = days === 1;
  if (compare?.mode === 'weekday4') {
    const what = one
      ? 'the same weekday over the last 4 weeks'
      : 'the same weekdays over the last 4 weeks';
    return compare.used > 0 && compare.used < 4
      ? `${what} (average of ${String(compare.used)})`
      : what;
  }
  if (compare?.mode === 'lastYear') {
    const range = compare.ranges[0];
    const when = range === undefined ? '' : `, ${describeRange(range.from, range.to)}`;
    return `${one ? 'the same weekday' : 'the same weekdays'} last year${when}`;
  }
  return one ? 'the day before' : `the ${String(days)} days before`;
}

/**
 * RPT-R56: a count's earlier figure as text: "2.3" when it is an average of weeks (tenths),
 * else the whole number.
 */
export function countBeforeText(c: SummaryChange): string {
  return c.beforeTenths === undefined ? String(c.before) : (c.beforeTenths / 10).toFixed(1);
}
