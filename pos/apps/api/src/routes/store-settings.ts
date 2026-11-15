import type { FastifyPluginCallback } from 'fastify';
import {
  AutoDispatchSettingsInputSchema,
  AutoDispatchSettingsSchema,
  OrderTextsSettingsInputSchema,
  RouteSuggestionSettingsInputSchema,
  RouteSuggestionSettingsSchema,
  StaffingSettingsInputSchema,
  StaffingSettingsSchema,
  type Permission,
  type StoreSettings,
} from '@cassidys/contracts';
import type { MessageProvider } from '@cassidys/domain';
import {
  OrderTextsOwnerOnlyError,
  StoreSettingsStore,
  type StoreSettingsActor,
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
      const input = parseWith(RouteSuggestionSettingsInputSchema, request.body, 'body');
      // The same check the dispatch board reads the setting with, so a saved value is one
      // the board can use.
      const value = parseWith(RouteSuggestionSettingsSchema, input, 'body');
      return visibleTo(
        staff,
        await store().saveRouteSuggestions(
          app.locationId,
          value,
          actor(staff, request.id),
          app.clock.now(),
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
      const input = parseWith(AutoDispatchSettingsInputSchema, request.body, 'body');
      // The same check the planner reads the setting with.
      const value = parseWith(AutoDispatchSettingsSchema, input, 'body');
      return visibleTo(
        staff,
        await store().saveAutoDispatch(
          app.locationId,
          value,
          actor(staff, request.id),
          app.clock.now(),
        ),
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
      const input = parseWith(StaffingSettingsInputSchema, request.body, 'body');
      // The same check the Schedule tab reads the setting with.
      const value = parseWith(StaffingSettingsSchema, input, 'body');
      return visibleTo(
        staff,
        await store().saveStaffing(
          app.locationId,
          value,
          actor(staff, request.id),
          app.clock.now(),
        ),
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
      const value = parseWith(OrderTextsSettingsInputSchema, request.body, 'body');
      // Texting customers is the owner's decision: only the owner switches texts on.
      // Anyone with the privacy right may switch them off. Checked under the row lock.
      try {
        return visibleTo(
          staff,
          await store().saveOrderTexts(
            app.locationId,
            value,
            actor(staff, request.id),
            app.clock.now(),
            { mayEnable: isOwner(staff) },
          ),
        );
      } catch (error) {
        if (error instanceof OrderTextsOwnerOnlyError)
          throw new ApiError(403, 'OWNER_ONLY', 'Only the owner can switch order texts on');
        throw error;
      }
    },
  );

  done();
};
