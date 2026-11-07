import { useMemo, useState } from 'react';
import type { MenuDocument } from '@cassidys/contracts';
import type { PublishResponse, PublishedMenuResponse } from '../api/menu-admin';
import { diffMenus, type MenuChange } from '../model/diff';
import { SECTION_LABELS, type IssueIndex } from '../model/issues';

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
}

const KIND_ICON: Record<MenuChange['kind'], string> = { added: '+', removed: '−', changed: '→' };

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
  const [notes, setNotes] = useState('');
  const changes = useMemo(() => diffMenus(published?.document, draft), [published, draft]);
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
        {dirty && (
          <p className="help">
            You have unsaved edits.{' '}
            <button type="button" className="btn btn-small" onClick={onSave}>
              Save draft
            </button>
          </p>
        )}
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
          disabled={publishBlocker !== undefined || busy}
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
        {lastPublished !== undefined && (
          <p className="published-ok" role="status">
            Published version {lastPublished.version} at{' '}
            {new Date(lastPublished.publishedAt).toLocaleString()}.
          </p>
        )}
      </aside>
    </div>
  );
}
