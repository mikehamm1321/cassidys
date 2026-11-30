import { useEffect, useMemo, useRef, useState } from 'react';
import { IdHistory } from '../model/document';
import { rowDomId, rowPathOf, sectionOf, type EditorSection } from '../model/issues';
import { useMenuEditor, type Source } from '../state/useMenuEditor';
import { useStaffSession } from '../state/useStaffSession';
import { useIdleWatch } from '../state/useIdleWatch';
import { idleTimes } from '../state/idle';
import { UnsavedChangesProvider, useUnsavedChanges, useUnsavedWork } from '../state/unsaved';
import { page, usePageOutdated } from '../state/outdatedPage';
import type { StaffPrincipal } from '../api/auth';
import { SignIn } from './SignIn';
import { TimedOutDialog } from './TimedOutDialog';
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
import { SupportTab } from './SupportTab';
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
  | 'activity'
  | 'support';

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
  { title: 'Shop', ids: ['settings', 'activity', 'support'] },
];

/**
 * The views this person may use, from the session's permissions (the hub's route checks are
 * the source; it still refuses anything not allowed, this only stops offering it):
 * the menu editor for MENU_VIEW (read only without MENU_EDIT); Changes for MENU_EDIT (its
 * Publish button only with MENU_PUBLISH); Versions for MENU_VIEW. Reports (M9-T07b), the time clock
 * (M9-T08e) and pay rates (M9-T09) only for staff who may use them.
 */
function tabsFor(principal: StaffPrincipal): { id: Tab; label: string }[] {
  const can = (p: string) => principal.permissions.includes(p);
  return [
    ...(can('MENU_VIEW') ? [{ id: 'editor' as const, label: 'Editor' }] : []),
    // Changes is for anyone who edits the menu: the Publish button only with MENU_PUBLISH.
    ...(can('MENU_EDIT') || can('MENU_PUBLISH')
      ? [{ id: 'changes' as const, label: 'Changes' }]
      : []),
    ...(can('MENU_VIEW') ? [{ id: 'versions' as const, label: 'Versions' }] : []),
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
    // Support S0: screen crashes and freezes, failing hub checks (staff who manage devices).
    ...(can('DEVICE_REGISTER') ? [{ id: 'support' as const, label: 'Support' }] : []),
  ];
}

/** Focus is in a box that takes typing: its own undo belongs to the browser. */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (!(target instanceof HTMLInputElement)) return false;
  return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file'].includes(
    target.type,
  );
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
  return (
    <UnsavedChangesProvider>
      <SignedIn />
    </UnsavedChangesProvider>
  );
}

function SignedIn() {
  const auth = useStaffSession();
  const unsaved = useUnsavedChanges();
  const { gate } = auth;
  const idle = useIdleWatch({
    enabled: gate.status === 'ready',
    idleSeconds: auth.idleSeconds,
    keepAlive: auth.keepAlive,
    onExpire: auth.timeOut,
  });
  if (gate.status !== 'ready' && gate.status !== 'timed-out') return <SignIn auth={auth} />;
  const timedOut = gate.status === 'timed-out';
  const signOut = () => {
    unsaved.leave('app', () => {
      void auth.signOut();
    });
  };
  return (
    <>
      {/* Kept mounted while timed out, so every form keeps what was typed; unreachable behind
          the dialog. */}
      <div className="layer" inert={timedOut}>
        <EditorApp key={auth.generation} principal={gate.principal} onSignOut={signOut} />
      </div>
      {idle.warning && !timedOut && (
        <IdleNotice seconds={idleTimes(auth.idleSeconds).warnMs / 1000} onStay={idle.stay} />
      )}
      {timedOut && (
        <TimedOutDialog
          name={gate.principal.employee.displayName}
          busy={auth.busy}
          error={auth.error}
          onPin={(pin) => {
            void auth.resume(pin, () => unsaved.confirmLeave('app'));
          }}
          onSignOut={signOut}
        />
      )}
    </>
  );
}

function IdleNotice({ seconds, onStay }: { seconds: number; onStay: () => void }) {
  return (
    <div className="idle-notice" role="status">
      <span>You will be signed out in {Math.round(seconds)} seconds.</span>
      <button type="button" className="btn" onClick={onStay}>
        Stay signed in
      </button>
    </div>
  );
}

function EditorApp({ principal, onSignOut }: { principal: StaffPrincipal; onSignOut: () => void }) {
  const editor = useMenuEditor();
  const unsaved = useUnsavedChanges();
  const outdated = usePageOutdated();
  const tabs = tabsFor(principal);
  const can = (p: string) => principal.permissions.includes(p);
  const canEdit = can('MENU_EDIT');
  // The back office opens on the numbers for anyone who may see them, else on the menu.
  const [tab, setTab] = useState<Tab | undefined>(
    () =>
      tabs.find((t) => t.id === 'reports')?.id ??
      tabs.find((t) => t.id === 'editor')?.id ??
      tabs[0]?.id,
  );
  const shown = tabs.find((t) => t.id === tab);
  // Only a view this person may open is drawn (permissions can change at a new sign-in).
  const view = shown?.id;
  const onMenu = tab === 'editor' || tab === 'changes' || tab === 'versions';
  const [section, setSection] = useState<EditorSection>('items');
  // The menu draft lives here, above the views: changing view keeps it, signing out does not.
  useUnsavedWork(editor.dirty ? 'the menu draft' : undefined, { keepsAcrossViews: true });

  // A keyboard or screen-reader user lands on the new view's heading.
  const heading = useRef<HTMLHeadingElement>(null);
  const firstView = useRef(true);
  useEffect(() => {
    if (firstView.current) {
      firstView.current = false;
      return;
    }
    heading.current?.focus({ preventScroll: true });
  }, [tab]);

  // Ctrl+Z / Ctrl+Y (and Ctrl+Shift+Z) undo and redo the draft in the editor, except while
  // typing in a box (the browser's own undo of the typing works there) or a question is up.
  const { undo, redo } = editor;
  useEffect(() => {
    if (!canEdit || view !== 'editor') return;
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.defaultPrevented) return;
      const key = event.key.toLowerCase();
      const isUndo = key === 'z' && !event.shiftKey;
      const isRedo = key === 'y' || (key === 'z' && event.shiftKey);
      if (!isUndo && !isRedo) return;
      if (isTyping(event.target) || document.querySelector('[aria-modal="true"]') !== null) return;
      event.preventDefault();
      if (isUndo) undo();
      else redo();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [canEdit, view, undo, redo]);

  const go = (next: Tab) => {
    if (next === tab) return;
    unsaved.leave('view', () => {
      setTab(next);
    });
  };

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

  const { state } = editor;
  const livePublished = editor.published?.document;
  const savedDraft = state?.baseline;
  const ids = useMemo(
    () => new IdHistory(livePublished, savedDraft, !editor.publishedKnown),
    [livePublished, savedDraft, editor.publishedKnown],
  );
  const group = GROUPS.find((g) => tab !== undefined && g.ids.includes(tab))?.title;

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
        {/* Plain navigation (not tabs): one button per view, the current one marked. */}
        <nav className="tabs side-nav" aria-label="Back office">
          {GROUPS.map((g) => {
            const mine = g.ids.flatMap((id) => tabs.filter((t) => t.id === id));
            if (mine.length === 0) return null;
            return (
              <div key={g.title} className="side-group" role="group" aria-label={g.title}>
                <p className="side-group-title" aria-hidden="true">
                  {g.title}
                </p>
                {mine.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    aria-current={tab === t.id ? 'page' : undefined}
                    className={`tab${tab === t.id ? ' tab-active' : ''}`}
                    onClick={() => {
                      go(t.id);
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
      <main className="shell-body">
        <header className="topbar">
          <div className="topbar-title">
            {/* Where you are: the area, then the view. Focused when the view changes. */}
            <h2
              ref={heading}
              className="crumbs crumbs-heading"
              tabIndex={-1}
              aria-label={shown === undefined ? undefined : `${group ?? ''}: ${shown.label}`}
            >
              <span>{group}</span>
              <span aria-hidden="true">/</span>
              <strong>{shown?.label}</strong>
            </h2>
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
            {onMenu && canEdit && !editor.dirty && state?.revision !== undefined && (
              <span className="saved-ok" role="status">
                All changes saved
              </span>
            )}
            {/* Undo and Redo for the draft (Ctrl+Z, Ctrl+Y outside a text box). */}
            {canEdit && view === 'editor' && (
              <>
                <button
                  type="button"
                  className="btn"
                  aria-keyshortcuts="Control+Z"
                  title="Undo (Ctrl+Z)"
                  disabled={!editor.canUndo}
                  onClick={editor.undo}
                >
                  Undo
                </button>
                <button
                  type="button"
                  className="btn"
                  aria-keyshortcuts="Control+Y"
                  title="Redo (Ctrl+Y)"
                  disabled={!editor.canRedo}
                  onClick={editor.redo}
                >
                  Redo
                </button>
              </>
            )}
            {/* The menu draft's Save belongs to the menu views; elsewhere it shows only while
              there is something unsaved, so it can never be forgotten. */}
            {canEdit && (onMenu || editor.dirty) && (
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

        {outdated && (
          <div className="banner banner-error" role="alert">
            <strong>Saved, but this page is older than the hub.</strong> The hub was upgraded after
            this page was opened, so the page cannot show what was saved. Reload it before you
            change anything else.
            <button
              type="button"
              className="btn"
              onClick={() => {
                page.reload();
              }}
            >
              Reload this page
            </button>
          </div>
        )}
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
            {editor.notice.undo === true && (
              <button type="button" className="btn btn-small" onClick={editor.undo}>
                Undo
              </button>
            )}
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

        <div className="main">
          {(view === 'editor' || view === 'changes') && editor.loading && (
            <p className="loading">Loading the menu from the hub…</p>
          )}
          {(view === 'editor' || view === 'changes') && editor.loadError !== undefined && (
            <div className="banner banner-error" role="alert">
              Could not load the menu: {editor.loadError}
              <button type="button" className="btn" onClick={editor.retryLoad}>
                Try again
              </button>
            </div>
          )}
          {view === undefined && (
            <p className="banner banner-info">
              There is nothing in the back office for your role. Ask the owner if you need something
              here.
            </p>
          )}
          {state !== undefined && view === 'editor' && !canEdit && (
            <p className="banner banner-info view-only-note">
              You can look, but only a manager can change the menu.
            </p>
          )}
          {state !== undefined && view === 'editor' && (
            <Editor
              doc={state.document}
              onChange={editor.setDocument}
              issues={editor.issues}
              section={section}
              onSectionChange={setSection}
              readOnly={!canEdit}
              ids={ids}
            />
          )}
          {state !== undefined && view === 'changes' && (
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
              canPublish={can('MENU_PUBLISH')}
            />
          )}
          {view === 'versions' && <VersionsTab />}
          {view === 'reports' && (
            <ReportsTab
              showLabor={principal.permissions.includes('PAY_RATES_MANAGE')}
              showTime={principal.permissions.includes('TIME_MANAGE')}
              showCustomers={principal.permissions.includes('CUSTOMER_VIEW')}
            />
          )}
          {view === 'time-clock' && <TimeClockTab />}
          {view === 'daily-close' && (
            <DailyCloseTab
              canClose={principal.permissions.includes('DAY_CLOSE')}
              canCorrect={
                principal.permissions.includes('PAYMENT_RECORD') &&
                principal.permissions.includes('REFUND')
              }
            />
          )}
          {view === 'pay-rates' && <PayRatesTab />}
          {view === 'customers' && <CustomersTab />}
          {view === 'schedule' && <ShiftPlanTab />}
          {view === 'settlement' && (
            <SettlementTab canEnter={principal.permissions.includes('DAY_CLOSE')} />
          )}
          {view === 'ai-calls' && (
            <AiReviewTab canChangeSettings={principal.permissions.includes('CUSTOMER_PRIVACY')} />
          )}
          {view === 'loyalty' && <LoyaltyTab />}
          {view === 'settings' && <StoreSettingsTab />}
          {view === 'staff' && <StaffTab selfId={principal.employee.id} />}
          {view === 'activity' && (
            // Staff, PIN and role entries are the owner's alone (the server decides; this only
            // keeps filters that would find nothing off a manager's screen).
            <ActivityTab canSeeStaff={principal.employee.roleId === 'OWNER'} />
          )}
          {view === 'support' && <SupportTab />}
        </div>
      </main>
    </div>
  );
}
