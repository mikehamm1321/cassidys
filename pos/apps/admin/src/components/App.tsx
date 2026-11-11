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
import { NavIcon } from './NavIcon';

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

/**
 * The side menu's groups, in the order an owner uses them: the numbers first, then the menu,
 * the people, the customers and the shop's own settings. A group with no view the person
 * may open is not shown.
 */
const GROUPS: { title: string; ids: Tab[] }[] = [
  { title: 'Sales', ids: ['reports', 'daily-close', 'settlement'] },
  { title: 'Menu', ids: ['editor', 'changes', 'versions'] },
  { title: 'Staff', ids: ['schedule', 'time-clock', 'pay-rates', 'staff'] },
  { title: 'Customers', ids: ['customers', 'loyalty', 'ai-calls'] },
  { title: 'Shop', ids: ['settings', 'activity'] },
];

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
  const tabs = tabsFor(principal);
  // The back office opens on the numbers for anyone who may see them, else on the menu.
  const [tab, setTab] = useState<Tab>(() =>
    tabs.some((t) => t.id === 'reports') ? 'reports' : 'editor',
  );
  const onMenu = tab === 'editor' || tab === 'changes' || tab === 'versions';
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
    <div className="app shell">
      <aside className="side">
        <div className="side-brand">
          <span className="side-mark" aria-hidden="true">
            C
          </span>
          <h1>
            Cassidy&rsquo;s Pizza <span>Back office</span>
          </h1>
        </div>
        <nav
          className="tabs side-nav"
          role="tablist"
          aria-orientation="vertical"
          aria-label="Back office views"
        >
          {GROUPS.map((group) => {
            const mine = group.ids.flatMap((id) => tabs.filter((t) => t.id === id));
            if (mine.length === 0) return null;
            return (
              <div key={group.title} className="side-group" role="presentation">
                <p className="side-group-title" role="presentation">
                  {group.title}
                </p>
                {mine.map((t) => (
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
                    <NavIcon id={t.id} />
                    {t.label}
                  </button>
                ))}
              </div>
            );
          })}
        </nav>
        <div className="side-foot">
          <span className="who">{principal.employee.displayName}</span>
          <button type="button" className="btn btn-small side-signout" onClick={onSignOut}>
            Sign out
          </button>
        </div>
      </aside>
      <div className="shell-body">
        <header className="topbar">
          <div className="topbar-title">
            {/* Where you are: the area, then the view. */}
            <p className="crumbs">
              <span>{GROUPS.find((g) => g.ids.includes(tab))?.title}</span>
              <span aria-hidden="true">/</span>
              <strong>{tabs.find((t) => t.id === tab)?.label}</strong>
            </p>
            {onMenu && state !== undefined && (
              <span className="source">{sourceLabel(state.source)}</span>
            )}
          </div>
          <div className="topbar-actions">
            {editor.dirty && (
              <span className="unsaved" role="status">
                ● Unsaved changes
              </span>
            )}
            {onMenu && !editor.dirty && state?.revision !== undefined && (
              <span className="saved-ok" role="status">
                All changes saved
              </span>
            )}
            {/* The menu draft's Save belongs to the menu views; elsewhere it shows only while
              there is something unsaved, so it can never be forgotten. */}
            {(onMenu || editor.dirty) && (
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
            )}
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
            <ReportsTab
              showLabor={principal.permissions.includes('PAY_RATES_MANAGE')}
              showCustomers={principal.permissions.includes('CUSTOMER_VIEW')}
            />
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
    </div>
  );
}
