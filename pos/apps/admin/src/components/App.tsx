import { useEffect, useState } from 'react';
import { rowDomId, rowPathOf, sectionOf, type EditorSection } from '../model/issues';
import { useMenuEditor, type Source } from '../state/useMenuEditor';
import { useStaffSession } from '../state/useStaffSession';
import type { StaffPrincipal } from '../api/auth';
import { SignIn } from './SignIn';
import { ChangesTab } from './ChangesTab';
import { Editor } from './Editor';
import { VersionsTab } from './VersionsTab';
import { ReportsTab } from './ReportsTab';
import { DailyCloseTab } from './DailyCloseTab';
import { TimeClockTab } from './TimeClockTab';
import { PayRatesTab } from './PayRatesTab';
import { CustomersTab } from './CustomersTab';
import { ShiftPlanTab } from './ShiftPlanTab';
import { SettlementTab } from './SettlementTab';
import { AiReviewTab } from './AiReviewTab';
import { LoyaltyTab } from './LoyaltyTab';
import { StoreSettingsTab } from './StoreSettingsTab';
import { StaffTab } from './StaffTab';
import { ActivityTab } from './ActivityTab';

type Tab =
  | 'editor'
  | 'changes'
  | 'versions'
  | 'reports'
  | 'daily-close'
  | 'time-clock'
  | 'pay-rates'
  | 'customers'
  | 'schedule'
  | 'settlement'
  | 'ai-calls'
  | 'loyalty'
  | 'settings'
  | 'staff'
  | 'activity';

const MENU_TABS: { id: Tab; label: string }[] = [
  { id: 'editor', label: 'Editor' },
  { id: 'changes', label: 'Changes' },
  { id: 'versions', label: 'Versions' },
];
/** Reports (M9-T07b), the time clock (M9-T08e) and pay rates (M9-T09) only for staff who may use them. */
function tabsFor(principal: StaffPrincipal): { id: Tab; label: string }[] {
  const can = (p: string) => principal.permissions.includes(p);
  return [
    ...MENU_TABS,
    ...(can('REPORTS_VIEW') ? [{ id: 'reports' as const, label: 'Reports' }] : []),
    ...(can('REPORTS_VIEW') ? [{ id: 'daily-close' as const, label: 'Daily close' }] : []),
    ...(can('TIME_MANAGE') ? [{ id: 'time-clock' as const, label: 'Time clock' }] : []),
    ...(can('PAY_RATES_MANAGE') ? [{ id: 'pay-rates' as const, label: 'Pay rates' }] : []),
    // M10-T08: export or erase a customer (owner and managers).
    ...(can('CUSTOMER_PRIVACY') && can('CUSTOMER_VIEW')
      ? [{ id: 'customers' as const, label: 'Customers' }]
      : []),
    ...(can('TIME_MANAGE') ? [{ id: 'schedule' as const, label: 'Schedule' }] : []),
    ...(can('REPORTS_VIEW') ? [{ id: 'settlement' as const, label: 'Card settlement' }] : []),
    // M7-T11: AI phone orders, what staff changed, redacted call transcripts.
    ...(can('REPORTS_VIEW') ? [{ id: 'ai-calls' as const, label: 'AI calls' }] : []),
    ...(can('CUSTOMER_VIEW') && can('REPORTS_VIEW')
      ? [{ id: 'loyalty' as const, label: 'Loyalty' }]
      : []),
    ...(can('DELIVERY_RUN_MANAGE') || can('TIME_MANAGE') || can('CUSTOMER_PRIVACY')
      ? [{ id: 'settings' as const, label: 'Settings' }]
      : []),
    ...(can('STAFF_MANAGE') ? [{ id: 'staff' as const, label: 'Staff' }] : []),
    // M6-T10: the audit log, read-only (the hub keeps staff entries for the owner).
    ...(can('CUSTOMER_PRIVACY') ? [{ id: 'activity' as const, label: 'Activity' }] : []),
  ];
}

function sourceLabel(source: Source): string {
  switch (source.kind) {
    case 'draft':
      return `Editing draft revision ${source.revision}`;
    case 'published':
      return `Starting from published version ${source.version} (no draft yet)`;
    case 'empty':
      return 'Starting a new menu (nothing published yet)';
  }
}

/** Sign-in gate first (M3-T02); the editor only mounts once the hub knows who is here. */
export function App() {
  const auth = useStaffSession();
  if (auth.gate.status !== 'ready') return <SignIn auth={auth} />;
  return (
    <EditorApp
      principal={auth.gate.principal}
      onSignOut={() => {
        void auth.signOut();
      }}
    />
  );
}

function EditorApp({ principal, onSignOut }: { principal: StaffPrincipal; onSignOut: () => void }) {
  const editor = useMenuEditor();
  const [tab, setTab] = useState<Tab>('editor');
  const [section, setSection] = useState<EditorSection>('items');

  // After a failed save, jump to the first problem.
  useEffect(() => {
    const first = editor.issues.all[0];
    if (first === undefined) return;
    setTab('editor');
    setSection(sectionOf(first.path));
    const handle = window.setTimeout(() => {
      document
        .getElementById(rowDomId(rowPathOf(first.path)))
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 50);
    return () => {
      window.clearTimeout(handle);
    };
  }, [editor.issues]);

  useEffect(() => {
    if (!editor.dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
    };
  }, [editor.dirty]);

  const { state } = editor;

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-title">
          <h1>Cassidy&rsquo;s Menu Editor</h1>
          {state !== undefined && <span className="source">{sourceLabel(state.source)}</span>}
        </div>
        <div className="topbar-actions">
          {editor.dirty && (
            <span className="unsaved" role="status">
              ● Unsaved changes
            </span>
          )}
          {!editor.dirty && state?.revision !== undefined && (
            <span className="saved-ok" role="status">
              All changes saved
            </span>
          )}
          <span className="who">{principal.employee.displayName}</span>
          <button type="button" className="btn" onClick={onSignOut}>
            Sign out
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={state === undefined || !editor.dirty || editor.busy !== undefined}
            onClick={() => {
              void editor.save();
            }}
          >
            {editor.busy === 'save' ? 'Saving…' : 'Save draft'}
          </button>
        </div>
      </header>

      {editor.conflict !== undefined && (
        <div className="banner banner-error" role="alert">
          <strong>Someone else saved this menu.</strong> Reload to see their changes; your unsaved
          edits here will be lost, so note them down first.
          <button
            type="button"
            className="btn"
            onClick={() => {
              void editor.reload();
            }}
          >
            Reload
          </button>
        </div>
      )}
      {editor.notice !== undefined && (
        <div
          className={`banner banner-${editor.notice.tone}`}
          role={editor.notice.tone === 'error' ? 'alert' : 'status'}
        >
          {editor.notice.text}
          <button
            type="button"
            className="btn btn-small"
            onClick={editor.dismissNotice}
            aria-label="Dismiss"
          >
            ✕
          </button>
        </div>
      )}

      <nav className="tabs" role="tablist" aria-label="Back office views">
        {tabsFor(principal).map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={`tab${tab === t.id ? ' tab-active' : ''}`}
            onClick={() => {
              setTab(t.id);
            }}
          >
            {t.label}
          </button>
        ))}
      </nav>

      <main className="main">
        {(tab === 'editor' || tab === 'changes') && editor.loading && (
          <p className="loading">Loading the menu from the hub…</p>
        )}
        {(tab === 'editor' || tab === 'changes') && editor.loadError !== undefined && (
          <div className="banner banner-error" role="alert">
            Could not load the menu: {editor.loadError}
            <button type="button" className="btn" onClick={editor.retryLoad}>
              Try again
            </button>
          </div>
        )}
        {state !== undefined && tab === 'editor' && (
          <Editor
            doc={state.document}
            onChange={editor.setDocument}
            issues={editor.issues}
            section={section}
            onSectionChange={setSection}
          />
        )}
        {state !== undefined && tab === 'changes' && (
          <ChangesTab
            draft={state.document}
            published={editor.published}
            liveIssues={editor.liveIssues}
            publishBlocker={editor.publishBlocker}
            busy={editor.busy === 'publish'}
            lastPublished={editor.lastPublished}
            onPublish={(notes) => {
              void editor.publish(notes);
            }}
            onSave={() => {
              void editor.save();
            }}
            dirty={editor.dirty}
          />
        )}
        {tab === 'versions' && <VersionsTab />}
        {tab === 'reports' && (
          <ReportsTab showLabor={principal.permissions.includes('PAY_RATES_MANAGE')} />
        )}
        {tab === 'time-clock' && <TimeClockTab />}
        {tab === 'daily-close' && (
          <DailyCloseTab
            canClose={principal.permissions.includes('DAY_CLOSE')}
            canCorrect={
              principal.permissions.includes('PAYMENT_RECORD') &&
              principal.permissions.includes('REFUND')
            }
          />
        )}
        {tab === 'pay-rates' && <PayRatesTab />}
        {tab === 'customers' && <CustomersTab />}
        {tab === 'schedule' && <ShiftPlanTab />}
        {tab === 'settlement' && (
          <SettlementTab canEnter={principal.permissions.includes('DAY_CLOSE')} />
        )}
        {tab === 'ai-calls' && (
          <AiReviewTab canChangeSettings={principal.permissions.includes('CUSTOMER_PRIVACY')} />
        )}
        {tab === 'loyalty' && <LoyaltyTab />}
        {tab === 'settings' && <StoreSettingsTab />}
        {tab === 'staff' && <StaffTab selfId={principal.employee.id} />}
        {tab === 'activity' && (
          // Staff, PIN and role entries are the owner's alone (the server decides; this only
          // keeps filters that would find nothing off a manager's screen).
          <ActivityTab canSeeStaff={principal.employee.roleId === 'OWNER'} />
        )}
      </main>
    </div>
  );
}
