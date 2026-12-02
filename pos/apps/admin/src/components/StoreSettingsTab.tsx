import { useQuery } from '@tanstack/react-query';
import { getStoreSettings, STORE_SETTINGS_QUERY_KEY } from '../api/store-settings';
import { describeError } from '../state/useMenuEditor';
import { AutoDispatchSection } from './settings/AutoDispatchSection';
import { ElsewhereSection } from './settings/ElsewhereSection';
import { OrderTextsSection } from './settings/OrderTextsSection';
import { ReportTargetsSection } from './settings/ReportTargetsSection';
import { RouteSuggestionsSection } from './settings/RouteSuggestionsSection';
import { StaffingSection } from './settings/StaffingSection';

/**
 * Shop settings managers change (kept in `locations.settings`). One component per section
 * under `settings/`, each saving only its own part; the hub sends only the sections this
 * person has the right to, so a section that is not sent is not shown.
 */
export function StoreSettingsTab() {
  const query = useQuery({ queryKey: STORE_SETTINGS_QUERY_KEY, queryFn: getStoreSettings });
  if (query.isPending)
    return (
      <p className="loading" role="status">
        Loading settings…
      </p>
    );
  if (query.isError)
    return (
      <div className="banner banner-error" role="alert">
        Settings could not be loaded. {describeError(query.error)}{' '}
        <button
          type="button"
          className="btn"
          onClick={() => {
            void query.refetch();
          }}
        >
          Try again
        </button>
      </div>
    );
  const { routeSuggestions, autoDispatch, staffing, orderTexts } = query.data;
  return (
    <div className="settings">
      <h2>Settings</h2>
      {routeSuggestions !== undefined && <RouteSuggestionsSection settings={routeSuggestions} />}
      {autoDispatch !== undefined && <AutoDispatchSection settings={autoDispatch} />}
      {staffing !== undefined && <StaffingSection settings={staffing} />}
      {orderTexts !== undefined && <OrderTextsSection settings={orderTexts} />}
      <ReportTargetsSection />
      <ElsewhereSection />
    </div>
  );
}
