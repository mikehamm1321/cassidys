import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getVersion, listVersions } from '../api/menu-admin';
import { NO_ISSUES, type EditorSection } from '../model/issues';
import { describeError } from '../state/useMenuEditor';
import { formatShopDateTime } from '../model/shop-time';
import { useShopTime } from '../api/reports';
import { Editor } from './Editor';

/** Published versions from the hub; pick one to read it (nothing here can be edited). */
export function VersionsTab() {
  const versions = useQuery({ queryKey: ['menu-versions'], queryFn: listVersions, retry: false });
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [section, setSection] = useState<EditorSection>('items');
  const shop = useShopTime();
  const detail = useQuery({
    queryKey: ['menu-version', selected],
    queryFn: () => getVersion(selected ?? ''),
    enabled: selected !== undefined,
    retry: false,
  });

  if (selected !== undefined) {
    return (
      <div className="versions">
        <div className="versions-head">
          <button
            type="button"
            className="btn"
            onClick={() => {
              setSelected(undefined);
            }}
          >
            ← All versions
          </button>
          {detail.data !== undefined && (
            <h2>
              Version {detail.data.version} · published{' '}
              {formatShopDateTime(detail.data.publishedAt, shop.timeZone)} · read only
            </h2>
          )}
        </div>
        {detail.isPending && <p className="loading">Loading version…</p>}
        {detail.error !== null && (
          <div className="banner banner-error" role="alert">
            {describeError(detail.error)}
          </div>
        )}
        {detail.data !== undefined && (
          <Editor
            doc={detail.data.document}
            onChange={() => undefined}
            issues={NO_ISSUES}
            section={section}
            onSectionChange={setSection}
            readOnly
            version
          />
        )}
      </div>
    );
  }

  return (
    <div className="versions">
      <h2>Published versions</h2>
      {versions.isPending && <p className="loading">Loading versions…</p>}
      {versions.error !== null && (
        <div className="banner banner-error" role="alert">
          {describeError(versions.error)}
        </div>
      )}
      {versions.data?.length === 0 && (
        <p className="help">
          Nothing has been published yet. Save a draft, check the Changes tab, then publish.
        </p>
      )}
      {versions.data !== undefined && versions.data.length > 0 && (
        <table className="grid-table versions-table">
          <thead>
            <tr>
              <th>Version</th>
              <th>Published</th>
              <th>Notes</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {versions.data.map((v) => (
              <tr key={v.menuVersionId}>
                <td>
                  <strong>v{v.version}</strong>
                </td>
                <td>{formatShopDateTime(v.publishedAt, shop.timeZone)}</td>
                <td>{v.notes ?? <span className="muted">—</span>}</td>
                <td>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      setSelected(v.menuVersionId);
                    }}
                  >
                    View
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
