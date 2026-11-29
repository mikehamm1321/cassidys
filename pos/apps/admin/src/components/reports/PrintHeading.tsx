import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ShopTime } from '../../model/shop-time';
import { formatShopDateTime } from '../../model/shop-time';
// The print rules live beside this heading's only consumers' pages; main.tsx is not ours to
// edit, and this module is always loaded with the app, so the rules apply on every page.
import '../../print.css';

/**
 * The top of a printed report: the shop, the report, the business day or range, and when it
 * was printed on the shop's clock. Shown on paper only (print.css).
 */
export function PrintHeading({
  report,
  period,
  detail,
  shop,
  now = () => new Date(),
}: {
  report: string;
  /** "2026-11-14" or "2026-11-08 to 2026-11-14". */
  period: string;
  /** A line under the report: which tab of a report this page is, and the range in words. */
  detail?: string;
  shop: ShopTime;
  now?: () => Date;
}) {
  const [printedAt, setPrintedAt] = useState(() => now());
  useEffect(() => {
    // The time the page is printed, not the time it was opened.
    const update = () => {
      flushSync(() => {
        setPrintedAt(now());
      });
    };
    window.addEventListener('beforeprint', update);
    return () => {
      window.removeEventListener('beforeprint', update);
    };
  }, [now]);
  return (
    <div className="print-only print-heading" data-testid="print-heading">
      {shop.name !== '' && (
        <p>
          <strong>{shop.name}</strong>
        </p>
      )}
      <p>
        {report}: {period}
      </p>
      {detail !== undefined && <p>{detail}</p>}
      <p>Printed {formatShopDateTime(printedAt, shop.timeZone)}</p>
    </div>
  );
}
