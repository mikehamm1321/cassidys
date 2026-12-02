import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import {
  AutoDispatchSettingsInputSchema,
  AutoDispatchSettingsSchema,
  OrderTextsSettingsInputSchema,
  ReportTargetsSettingsInputSchema,
  RouteSuggestionSettingsInputSchema,
  RouteSuggestionSettingsSchema,
  SETTINGS_CHANGED,
  StaffingSettingsInputSchema,
  StaffingSettingsSchema,
  type Permission,
  type ReportTargetsSetting,
  type StoreSettings,
} from '@cassidys/contracts';
import type { MessageProvider } from '@cassidys/domain';
import {
  LaborTargetOwnerOnlyError,
  OrderTextsOwnerOnlyError,
  ReportDaypartsOrderError,
  SettingsChangedError,
  StoreSettingsStore,
  type StoreSettingsActor,
  type StoredReportTargets,
  type StoredStoreSettings,
} from '@cassidys/database';
import { requireStaff, type StaffPrincipal } from '../auth';
import { ApiError, parseWith } from '../errors';
import { messageProviderName } from '../messages/provider';

/**
 * Shop settings managers can change from the admin Settings tab. Each section has its own
 * PUT that replaces one key inside `locations.settings` and leaves the others untouched;
 * every change is on the audit log with before and after.
 *
 * Each section needs the right of the screen it changes:
 * - route suggestions (M5-T13): the right that manages delivery runs on the dispatch board,
 *   where they show; a manager right drivers do not have.
 * - staffing suggestions (M9-T11): the right that plans the Schedule tab, where they show.
 * - order texts: the privacy right (customers' phone numbers go to the text provider), and
 *   switching them on is for the owner's role alone, as call transcripts are.
 *
 * Every save sends the section's `expectedRevision` (from the GET or the last save): when
 * someone else saved that section since, it is refused with 409 SETTINGS_CHANGED, checked
 * under the same row lock as the write. A save without one comes from a page opened before
 * revisions existed; it is saved as before and counted in the hub log, so an open page does
 * not break during an upgrade.
 */
const SECTION_RIGHTS = {
  routeSuggestions: 'DELIVERY_RUN_MANAGE',
  autoDispatch: 'DELIVERY_RUN_MANAGE',
  staffing: 'TIME_MANAGE',
  orderTexts: 'CUSTOMER_PRIVACY',
} as const satisfies Record<keyof StoreSettings, Permission>;

/**
 * Only the owner switches order texts on: the OWNER role itself, not a right (the owner may
 * hand STAFF_MANAGE to another role; that must not hand over this decision too).
 */
const isOwner = (staff: StaffPrincipal): boolean => staff.employee.roleId === 'OWNER';

export interface StoreSettingsRouteOptions {
  /** The hub's order-text provider (`messageProviderFor`); only its name is ever shown. */
  messageProvider?: MessageProvider | null;
}

/** Split the revision off a save body; the rest is the setting itself. */
function splitRevision<T extends { expectedRevision?: string | undefined }>(
  input: T,
): { expectedRevision: string | undefined; value: Omit<T, 'expectedRevision'> } {
  const { expectedRevision, ...value } = input;
  return { expectedRevision, value };
}

export const storeSettingsRoutes: FastifyPluginCallback<StoreSettingsRouteOptions> = (
  app,
  options,
  done,
) => {
  const provider = messageProviderName(options.messageProvider);
  const store = () => {
    if (!app.db) throw ApiError.unavailable('Shop settings need the hub database');
    return new StoreSettingsStore(app.db);
  };
  const actor = (staff: StaffPrincipal, requestId: string): StoreSettingsActor => ({
    auditId: app.idGen.next(),
    employeeId: staff.employee.id,
    deviceId: staff.deviceId,
    requestId,
  });
  // Saves without a revision since the hub started (an older page still open), for the log.
  let withoutRevision = 0;

  /** Only the sections this person has the right to; the others are left out, not refused. */
  function visibleTo(staff: StaffPrincipal, all: StoredStoreSettings): StoreSettings {
    const can = (section: keyof StoreSettings) =>
      staff.permissions.includes(SECTION_RIGHTS[section]);
    return {
      ...(can('routeSuggestions') ? { routeSuggestions: all.routeSuggestions } : {}),
      ...(can('autoDispatch') ? { autoDispatch: all.autoDispatch } : {}),
      ...(can('staffing') ? { staffing: all.staffing } : {}),
      ...(can('orderTexts')
        ? {
            orderTexts: {
              ...all.orderTexts,
              provider,
              canSwitchOn: isOwner(staff),
            },
          }
        : {}),
    };
  }

  /**
   * One section's save: note a save with no revision in the log, and turn a stale revision
   * into the 409 the screen shows ("Someone else changed these settings...").
   */
  async function saving(
    request: FastifyRequest,
    section: keyof StoreSettings,
    expectedRevision: string | undefined,
    write: () => Promise<StoredStoreSettings>,
  ): Promise<StoreSettings> {
    const staff = requireStaff(request);
    if (expectedRevision === undefined) {
      withoutRevision += 1;
      request.log.info(
        { section, savesWithoutRevision: withoutRevision },
        'store settings saved without a revision (a page opened before the upgrade)',
      );
    }
    try {
      return visibleTo(staff, await write());
    } catch (error) {
      if (error instanceof SettingsChangedError)
        throw ApiError.conflict(
          SETTINGS_CHANGED,
          'These settings were changed by someone else after you opened them',
          { details: { section: error.section, actualRevision: error.actualRevision } },
        );
      throw error;
    }
  }

  // Any signed-in person may ask; the answer holds only the sections they have the right
  // to, and someone with none of the rights is refused as a permission route would be.
  app.get('/store-settings', { config: { auth: {} } }, async (request): Promise<StoreSettings> => {
    const staff = requireStaff(request);
    const rights = Object.values(SECTION_RIGHTS);
    if (!rights.some((p) => staff.permissions.includes(p)))
      throw new ApiError(403, 'PERMISSION_DENIED', 'A manager needs to approve this', {
        details: { permission: rights.join(' or ') },
      });
    return visibleTo(staff, await store().read(app.locationId));
  });

  app.put(
    '/store-settings/route-suggestions',
    {
      config: {
        auth: { permission: SECTION_RIGHTS.routeSuggestions },
        // One Save press is one change, however often the screen resends it.
        idempotency: {},
      },
    },
    async (request): Promise<StoreSettings> => {
      const staff = requireStaff(request);
      const input = splitRevision(
        parseWith(RouteSuggestionSettingsInputSchema, request.body, 'body'),
      );
      // The same check the dispatch board reads the setting with, so a saved value is one
      // the board can use.
      const value = parseWith(RouteSuggestionSettingsSchema, input.value, 'body');
      return saving(request, 'routeSuggestions', input.expectedRevision, () =>
        store().saveRouteSuggestions(
          app.locationId,
          value,
          actor(staff, request.id),
          app.clock.now(),
          { expectedRevision: input.expectedRevision },
        ),
      );
    },
  );

  app.put(
    '/store-settings/auto-dispatch',
    {
      config: {
        auth: { permission: SECTION_RIGHTS.autoDispatch },
        // One Save press is one change, however often the screen resends it.
        idempotency: {},
      },
    },
    async (request): Promise<StoreSettings> => {
      const staff = requireStaff(request);
      const input = splitRevision(parseWith(AutoDispatchSettingsInputSchema, request.body, 'body'));
      // The same check the planner reads the setting with.
      const value = parseWith(AutoDispatchSettingsSchema, input.value, 'body');
      return saving(request, 'autoDispatch', input.expectedRevision, () =>
        store().saveAutoDispatch(app.locationId, value, actor(staff, request.id), app.clock.now(), {
          expectedRevision: input.expectedRevision,
        }),
      );
    },
  );

  app.put(
    '/store-settings/staffing',
    {
      config: {
        auth: { permission: SECTION_RIGHTS.staffing },
        // One Save press is one change, however often the screen resends it.
        idempotency: {},
      },
    },
    async (request): Promise<StoreSettings> => {
      const staff = requireStaff(request);
      const input = splitRevision(parseWith(StaffingSettingsInputSchema, request.body, 'body'));
      // The same check the Schedule tab reads the setting with.
      const value = parseWith(StaffingSettingsSchema, input.value, 'body');
      return saving(request, 'staffing', input.expectedRevision, () =>
        store().saveStaffing(app.locationId, value, actor(staff, request.id), app.clock.now(), {
          expectedRevision: input.expectedRevision,
        }),
      );
    },
  );

  app.put(
    '/store-settings/order-texts',
    {
      config: {
        auth: { permission: SECTION_RIGHTS.orderTexts },
        // One press is one change, however often the screen resends it.
        idempotency: {},
      },
    },
    async (request): Promise<StoreSettings> => {
      const staff = requireStaff(request);
      const input = splitRevision(parseWith(OrderTextsSettingsInputSchema, request.body, 'body'));
      // Texting customers is the owner's decision: only the owner switches texts on.
      // Anyone with the privacy right may switch them off. Checked under the row lock.
      try {
        return await saving(request, 'orderTexts', input.expectedRevision, () =>
          store().saveOrderTexts(
            app.locationId,
            input.value,
            actor(staff, request.id),
            app.clock.now(),
            { mayEnable: isOwner(staff), expectedRevision: input.expectedRevision },
          ),
        );
      } catch (error) {
        if (error instanceof OrderTextsOwnerOnlyError)
          throw new ApiError(403, 'OWNER_ONLY', 'Only the owner can switch order texts on');
        throw error;
      }
    },
  );

  // ---- RPT-O (2026-11-29): report targets ------------------------------------------------
  //
  // Its own GET and PUT (not in GET /v1/store-settings, so the sections there keep their
  // shape): the labor target, the late-delivery minutes and the daypart starts the reports
  // read. The right of the screens it changes, the reports (REPORTS_VIEW); changing the labor
  // target also needs the owner's pay right (PAY_RATES_MANAGE, Q-45).
  const reportTargetsAccess = { config: { auth: { permission: 'REPORTS_VIEW' } } } as const;
  const shownTargets = (
    staff: StaffPrincipal,
    stored: StoredReportTargets,
  ): ReportTargetsSetting => ({
    ...stored,
    canChangeLaborTarget: staff.permissions.includes('PAY_RATES_MANAGE'),
  });

  app.get(
    '/store-settings/report-targets',
    reportTargetsAccess,
    async (request): Promise<ReportTargetsSetting> =>
      shownTargets(requireStaff(request), await store().readReportTargets(app.locationId)),
  );

  app.put(
    '/store-settings/report-targets',
    {
      config: {
        auth: reportTargetsAccess.config.auth,
        // One Save press is one change, however often the screen resends it.
        idempotency: {},
      },
    },
    async (request): Promise<ReportTargetsSetting> => {
      const staff = requireStaff(request);
      const { expectedRevision, ...value } = parseWith(
        ReportTargetsSettingsInputSchema,
        request.body,
        'body',
      );
      if (expectedRevision === undefined) {
        withoutRevision += 1;
        request.log.info(
          { section: 'reportTargets', savesWithoutRevision: withoutRevision },
          'store settings saved without a revision (a page opened before the upgrade)',
        );
      }
      try {
        return shownTargets(
          staff,
          await store().saveReportTargets(
            app.locationId,
            value,
            actor(staff, request.id),
            app.clock.now(),
            {
              mayChangeLaborTarget: staff.permissions.includes('PAY_RATES_MANAGE'),
              expectedRevision,
            },
          ),
        );
      } catch (error) {
        if (error instanceof SettingsChangedError)
          throw ApiError.conflict(
            SETTINGS_CHANGED,
            'These settings were changed by someone else after you opened them',
            { details: { section: error.section, actualRevision: error.actualRevision } },
          );
        if (error instanceof LaborTargetOwnerOnlyError)
          throw new ApiError(403, 'OWNER_ONLY', 'Only the owner can change the labor target');
        if (error instanceof ReportDaypartsOrderError)
          throw ApiError.badRequest('VALIDATION_FAILED', 'Invalid body', {
            details: {
              issues: [
                {
                  path: 'dayparts',
                  message:
                    'Lunch, afternoon, dinner and late must start in that order through the business day',
                  code: 'custom',
                },
              ],
            },
            path: 'body',
          });
        throw error;
      }
    },
  );

  done();
};
