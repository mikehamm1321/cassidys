import type { ReportComparison } from '@cassidys/contracts';
import { Delta } from './charts';

/**
 * Wave 16 (w53): a report's headline figures against the same number of days just before,
 * as the hub compared them (`comparison`, the summary's one comparison). One line under the
 * figures: each one's change with its arrow and word, never colour alone. A figure the hub
 * could not measure on either side is left out.
 */
export function Compared({
  comparison,
  items,
}: {
  comparison: ReportComparison | undefined;
  items: readonly { key: string; label: string; goodWhenUp?: boolean }[];
}) {
  if (comparison === undefined) return null;
  const { from, to } = comparison.previous;
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
  const before = days === 1 ? 'the day before' : `the ${String(days)} days before`;
  if (!comparison.hadPrevious)
    return (
      <p className="muted rc-compared" role="status">
        No earlier orders to compare with {before}.
      </p>
    );
  const shown = items.flatMap((item) => {
    const c = comparison.figures[item.key];
    return c === undefined || c === null ? [] : [{ ...item, c }];
  });
  if (shown.length === 0) return null;
  return (
    <ul className="muted rc-compared" aria-label={`Against ${before}`}>
      {shown.map((item) => (
        <li key={item.key}>
          {item.label}{' '}
          {item.c.changeBps === null ? (
            // Nothing before to take a percent of: say so in words.
            <span className="rc-delta rc-delta-flat">none {before}</span>
          ) : (
            <Delta
              now={item.c.now}
              before={item.c.before}
              goodWhenUp={item.goodWhenUp ?? true}
              label={`against ${before}`}
            />
          )}
        </li>
      ))}
    </ul>
  );
}
