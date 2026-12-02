import { useState, type ReactNode } from 'react';

/**
 * Sort cues for a report table's number columns, in the pattern the Items table set: the
 * column head is a real button with `aria-sort`, the chosen column is marked with an arrow
 * (down is biggest first), and a second press turns it round. Until someone chooses, the rows
 * stay in the order the hub sent them. A row with no figure (null) always goes last.
 */
export function useSort<T>(rows: readonly T[], columns: Record<string, (row: T) => number | null>) {
  const [sort, setSort] = useState<{ key: string; down: boolean } | undefined>(undefined);
  const read = sort === undefined ? undefined : columns[sort.key];
  const sorted =
    sort === undefined || read === undefined
      ? [...rows]
      : [...rows].sort((a, b) => {
          const x = read(a);
          const y = read(b);
          if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
          return sort.down ? y - x : x - y;
        });
  /** A number column's head: `<th class="num">` holding the sort button. */
  const head = (key: string, label: ReactNode): ReactNode => {
    const on = sort?.key === key;
    return (
      <th
        scope="col"
        className="num"
        aria-sort={on ? (sort.down ? 'descending' : 'ascending') : 'none'}
      >
        <button
          type="button"
          className={`summary-sort${on ? ' summary-sort-on' : ''}`}
          onClick={() => {
            setSort(on ? { key, down: !sort.down } : { key, down: true });
          }}
        >
          {label}
        </button>
      </th>
    );
  };
  return { sorted, head };
}
