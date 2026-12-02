import { useMemo, useState } from 'react';
import type { MenuDocument } from '@cassidys/contracts';
import type { PublishResponse, PublishedMenuResponse } from '../api/menu-admin';
import { useShopTime } from '../api/reports';
import { diffMenus, type MenuChange } from '../model/diff';
import { SECTION_LABELS, type IssueIndex } from '../model/issues';
import { fieldLabel } from '../model/labels';
import { dollars } from '../model/money';
import { formatShopDateTime } from '../model/shop-time';
import { usePublishConflict } from '../state/useMenuEditor';

interface Props {
  draft: MenuDocument;
  published: PublishedMenuResponse | undefined;
  liveIssues: IssueIndex;
  publishBlocker: string | undefined;
  busy: boolean;
  dirty: boolean;
  lastPublished: PublishResponse | undefined;
  onPublish: (notes: string) => void;
  onSave: () => void;
  /**
   * May put the menu live (MENU_PUBLISH). Without it the changes and the prices to check are
   * shown, to look over before asking someone who may publish; there is no Publish button.
   */
  canPublish?: boolean;
}

export const PUBLISH_NOT_YOURS =
  'Only someone who may publish can put these changes live. Save the draft and ask them to publish it.';

const KIND_ICON: Record<MenuChange['kind'], string> = { added: '+', removed: '−', changed: '→' };

/**
 * A price over this is listed for a second look before publishing ($200.00). Only a warning:
 * any price can still be published. The owner may change this number.
 */
export const PRICE_CHECK_OVER_CENTS = 20_000;
/** A price that moves by more than this factor either way is listed too (1250 for 12.50). */
export const PRICE_CHECK_FACTOR = 5;

export interface PriceToCheck {
  /** Dotted path with ids, as in the Changes list. */
  path: string;
  /** "Cheese › Large price". */
  label: string;
  /** Undefined for a price that is not on the live menu yet. */
  oldCents: number | undefined;
  newCents: number;
  why: string;
}

type Dict = Record<string, unknown>;
const isDict = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);
const nameOf = (e: Dict): string => {
  for (const key of ['name', 'code', 'id']) {
    const v = e[key];
    if (typeof v === 'string' && v !== '') return v;
  }
  return '?';
};

/** Every amount in a menu (fields ending in "Cents", and prices by size), by path. */
function amountsOf(doc: MenuDocument | undefined): Map<string, { label: string; cents: number }> {
  const out = new Map<string, { label: string; cents: number }>();
  const walk = (value: unknown, path: string[], labels: string[], key: string, parent: string) => {
    if (typeof value === 'number') {
      if (key.endsWith('Cents') || parent === 'pricesBySize') {
        const field = parent === 'pricesBySize' ? `${key} price` : fieldLabel(key);
        out.set(path.join('.'), { label: [...labels, field].join(' › '), cents: value });
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((entry, n) => {
        if (isDict(entry) && typeof entry['id'] === 'string') {
          walk(entry, [...path, entry['id']], [...labels, nameOf(entry)], key, parent);
        } else walk(entry, [...path, String(n)], labels, key, parent);
      });
      return;
    }
    if (isDict(value)) {
      for (const [k, v] of Object.entries(value)) walk(v, [...path, k], labels, k, key);
    }
  };
  if (doc !== undefined) walk(doc, [], [], '', '');
  return out;
}

/**
 * Prices the draft changes or adds that look like a slip of the keyboard: more than 5 times
 * or less than a fifth of the live price, or over $200.00. A price that is new (nothing
 * live to compare with, or $0.00 before) is judged by the $200.00 line alone. Unchanged
 * prices are not listed again.
 */
export function pricesToCheck(
  published: MenuDocument | undefined,
  draft: MenuDocument,
): PriceToCheck[] {
  const before = amountsOf(published);
  const out: PriceToCheck[] = [];
  for (const [path, now] of amountsOf(draft)) {
    const old = before.get(path)?.cents;
    if (old === now.cents) continue;
    const reasons: string[] = [];
    if (old !== undefined && old > 0) {
      if (now.cents > old * PRICE_CHECK_FACTOR) reasons.push('more than 5 times the live price');
      else if (now.cents * PRICE_CHECK_FACTOR < old)
        reasons.push('less than a fifth of the live price');
    }
    if (now.cents > PRICE_CHECK_OVER_CENTS) reasons.push(`over ${dollars(PRICE_CHECK_OVER_CENTS)}`);
    if (reasons.length > 0)
      out.push({
        path,
        label: now.label,
        oldCents: old,
        newCents: now.cents,
        why: reasons.join(', '),
      });
  }
  return out;
}

/** What publishing would change versus the live menu, and the Publish button. */
export function ChangesTab(props: Props) {
  const {
    draft,
    published,
    liveIssues,
    publishBlocker,
    busy,
    dirty,
    lastPublished,
    onPublish,
    onSave,
  } = props;
  const canPublish = props.canPublish ?? true;
  const [notes, setNotes] = useState('');
  const shop = useShopTime();
  const { conflict, reload } = usePublishConflict();
  const changes = useMemo(() => diffMenus(published?.document, draft), [published, draft]);
  const toCheck = useMemo(() => pricesToCheck(published?.document, draft), [published, draft]);
  // The tick is for this list: a different list needs a new look.
  const checkKey = JSON.stringify(toCheck.map((p) => [p.path, p.newCents]));
  const [checkedFor, setCheckedFor] = useState<string | undefined>(undefined);
  const pricesChecked = toCheck.length === 0 || checkedFor === checkKey;
  const grouped = useMemo(() => {
    const map = new Map<string, MenuChange[]>();
    for (const c of changes) {
      const list = map.get(c.section);
      if (list === undefined) map.set(c.section, [c]);
      else list.push(c);
    }
    return [...map.entries()];
  }, [changes]);

  const baseLabel =
    published === undefined ? 'nothing published yet' : `published version ${published.version}`;

  return (
    <div className="changes">
      <section className="changes-list">
        <h2>
          Changes versus {baseLabel}
          {dirty && <span className="muted"> (including unsaved edits)</span>}
        </h2>
        {changes.length === 0 ? (
          <p className="help">
            No differences. Publishing now would create a new version identical to the live menu.
          </p>
        ) : (
          <>
            <p className="help">
              {changes.length} change{changes.length === 1 ? '' : 's'}. Read them once more before
              publishing: the terminals, the website and the AI phone agent all switch to the new
              menu.
            </p>
            {grouped.map(([section, list]) => (
              <div key={section} className="change-group">
                <h3>{SECTION_LABELS[section as keyof typeof SECTION_LABELS]}</h3>
                <ul>
                  {list.map((c, n) => (
                    <li key={`${c.path}-${n}`} className={`change change-${c.kind}`}>
                      <span className="change-icon" aria-hidden="true">
                        {KIND_ICON[c.kind]}
                      </span>
                      <span>{c.text}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </>
        )}
      </section>

      <aside className="publish-panel">
        <h2>Publish</h2>
        {!canPublish && <p className="banner banner-info">{PUBLISH_NOT_YOURS}</p>}
        {canPublish && conflict !== null && (
          <div className="banner banner-error" role="alert">
            <p>
              The draft was changed by someone else after you opened it. Reload to see their
              changes, then publish.
            </p>
            <button
              type="button"
              className="btn"
              onClick={() => {
                void reload();
              }}
            >
              Reload draft
            </button>
          </div>
        )}
        {!liveIssues.isEmpty && (
          <div className="banner banner-error" role="alert">
            <strong>
              {liveIssues.all.length} problem{liveIssues.all.length === 1 ? '' : 's'} to fix first.
            </strong>
            <ul className="row-issues">
              {liveIssues.all.slice(0, 8).map((i, n) => (
                <li key={n}>
                  <code>{i.path}</code> {i.message}
                </li>
              ))}
              {liveIssues.all.length > 8 && <li>…and {liveIssues.all.length - 8} more</li>}
            </ul>
          </div>
        )}
        {toCheck.length > 0 && (
          <section className="banner banner-info price-check" aria-labelledby="price-check-title">
            <h3 id="price-check-title">Check these prices before you publish</h3>
            <ul aria-label="Prices to check">
              {toCheck.map((p) => (
                <li key={p.path}>
                  <strong>{p.label}</strong>:{' '}
                  {p.oldCents === undefined
                    ? `new, ${dollars(p.newCents)}`
                    : `was ${dollars(p.oldCents)}, now ${dollars(p.newCents)}`}{' '}
                  <span className="muted">({p.why})</span>
                </li>
              ))}
            </ul>
            {/* The tick is what Publish waits for, so it goes with the Publish button. */}
            {canPublish && (
              <label className="price-check-ok">
                <input
                  type="checkbox"
                  checked={pricesChecked}
                  onChange={(e) => {
                    setCheckedFor(e.target.checked ? checkKey : undefined);
                  }}
                />{' '}
                I checked these prices
              </label>
            )}
          </section>
        )}
        {dirty && (
          <p className="help">
            You have unsaved edits.{' '}
            <button type="button" className="btn btn-small" onClick={onSave}>
              Save draft
            </button>
          </p>
        )}
        {canPublish && (
          <>
            <label className="field">
              <span className="field-label">Notes for this version (optional)</span>
              <textarea
                className="input"
                rows={3}
                value={notes}
                placeholder="e.g. New topping prices from 1 Dec"
                maxLength={500}
                onChange={(e) => {
                  setNotes(e.target.value);
                }}
              />
            </label>
            <button
              type="button"
              className="btn btn-primary btn-big"
              disabled={publishBlocker !== undefined || busy || conflict !== null || !pricesChecked}
              onClick={() => {
                onPublish(notes);
                setNotes('');
              }}
            >
              {busy
                ? 'Publishing…'
                : published === undefined
                  ? 'Publish version 1'
                  : `Publish version ${published.version + 1}`}
            </button>
            {publishBlocker !== undefined && <p className="help">{publishBlocker}.</p>}
            {publishBlocker === undefined && !pricesChecked && (
              <p className="help">Tick “I checked these prices” to publish.</p>
            )}
          </>
        )}
        {lastPublished !== undefined && (
          <p className="published-ok" role="status">
            Published version {lastPublished.version} at{' '}
            {formatShopDateTime(lastPublished.publishedAt, shop.timeZone)}.
          </p>
        )}
      </aside>
    </div>
  );
}
