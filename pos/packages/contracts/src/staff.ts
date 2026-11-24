import { z } from 'zod';

/**
 * Staff, roles, permissions, devices and sessions (BLUEPRINT §10 group G,
 * §11.1 auth, §14 security; M3-T02). PINs travel only in the login body over
 * the shop LAN and are stored hashed; session and device tokens are opaque
 * random strings shown once and stored hashed.
 */

export const RoleIdSchema = z.enum(['CASHIER', 'COOK', 'DRIVER', 'MANAGER', 'OWNER']);
export type RoleId = z.infer<typeof RoleIdSchema>;

export const PermissionSchema = z.enum([
  'MENU_VIEW',
  'MENU_EDIT',
  'MENU_PUBLISH',
  'ORDER_CREATE',
  'ORDER_EDIT',
  /** Void a line after it was sent to the kitchen (Q-07). */
  'ORDER_VOID_SENT',
  'ORDER_CANCEL',
  /** Manual discount above the policy threshold (Q-07). */
  'DISCOUNT_OVER_LIMIT',
  'PRICE_OVERRIDE',
  'REFUND',
  'NO_SALE',
  'KITCHEN_BUMP',
  'DELIVERY_DISPATCH',
  'REPORTS_VIEW',
  'DEVICE_REGISTER',
  'STAFF_MANAGE',
  'PRINT_MANAGE',
  'CUSTOMER_VIEW',
  'CUSTOMER_EDIT',
  'DRIVER_SHIFT_MANAGE',
  'DELIVERY_RUN_MANAGE',
  'CASH_COLLECT',
  'CASH_MANAGE',
  /** Take card payments on a reader (M6-T05; Q-39 default: cashier, manager, owner). */
  'CARD_COLLECT',
  /** See card payments that need a manager (M6-T10a; read-only). */
  'PAYMENT_REVIEW',
  /** See everyone's time clock, fix punches with a reason, export payroll (M9-T08). */
  'TIME_MANAGE',
  /** See and set hourly pay rates (M9-T09); the owner only, by default. */
  'PAY_RATES_MANAGE',
  /** Export a customer's data and erase a customer (M10-T08; owner and managers). */
  'CUSTOMER_PRIVACY',
  /** Record how an order was paid: cash, or a card on the shop's own terminal (M6-T06). */
  'PAYMENT_RECORD',
  /** Freeze one reviewed business day (M6-T12). */
  'DAY_CLOSE',
  /** Add or change a line once the kitchen has the order (owner, 2026-11-14, Q-73). */
  'ORDER_EDIT_SENT',
  /**
   * Give credit to a customer's file, take it back, or put it on an order (ADR-0019; owner,
   * 2026-11-24). The hub asks for a holder's PIN every time, whoever is signed in.
   */
  'CUSTOMER_CREDIT',
]);
export type Permission = z.infer<typeof PermissionSchema>;
export const ALL_PERMISSIONS: readonly Permission[] = PermissionSchema.options;

export const DeviceKindSchema = z.enum(['TERMINAL', 'KDS', 'DISPATCH', 'HUB', 'PRINT_AGENT']);

export type DeviceKind = z.infer<typeof DeviceKindSchema>;

/** What an integration API key may do (M7-T03a; BLUEPRINT §11.1). */
export const IntegrationScopeSchema = z.enum(['ai-orders', 'web-orders']);
export type IntegrationScope = z.infer<typeof IntegrationScopeSchema>;

/** GET /v1/integrations/whoami: which key the caller is using (never the key). */
export const IntegrationWhoamiSchema = z
  .object({ name: z.string().min(1), scope: IntegrationScopeSchema, keyPrefix: z.string().min(1) })
  .strict();
export type IntegrationWhoami = z.infer<typeof IntegrationWhoamiSchema>;

/** 4–6 digits (pizza-pos-domain skill). */
export const PinSchema = z.string().regex(/^\d{4,6}$/, 'PIN is 4 to 6 digits');

const IsoDateTime = z.iso.datetime({ offset: true });

export const EmployeeSummarySchema = z.object({
  id: z.uuid(),
  displayName: z.string().min(1).max(64),
  roleId: RoleIdSchema,
});
export type EmployeeSummary = z.infer<typeof EmployeeSummarySchema>;

export const EmployeeSchema = EmployeeSummarySchema.extend({
  active: z.boolean(),
  lockedUntil: IsoDateTime.nullable(),
  createdAt: IsoDateTime,
});
export type Employee = z.infer<typeof EmployeeSchema>;

export const StaffSessionSchema = z.object({
  id: z.uuid(),
  employee: EmployeeSummarySchema,
  permissions: z.array(PermissionSchema),
  deviceId: z.uuid(),
  issuedAt: IsoDateTime,
  /** Absolute end of the session. */
  expiresAt: IsoDateTime,
  /** Seconds of inactivity after which the session is over (BLUEPRINT §14: default 120 on shared terminals). */
  idleTimeoutSeconds: z.number().int().min(10),
});
export type StaffSession = z.infer<typeof StaffSessionSchema>;

export const DeviceSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  kind: DeviceKindSchema,
  registeredAt: IsoDateTime,
  lastSeenAt: IsoDateTime.nullable(),
  revokedAt: IsoDateTime.nullable(),
  lockedUntil: IsoDateTime.nullable(),
});
export type Device = z.infer<typeof DeviceSchema>;

// ---- Requests / responses ------------------------------------------------------

export const PinLoginRequestSchema = z.object({
  pin: PinSchema,
  /** When the terminal shows a staff picker first; otherwise the PIN alone identifies the employee. */
  employeeId: z.uuid().optional(),
});
export type PinLoginRequest = z.infer<typeof PinLoginRequestSchema>;

export const PinLoginResponseSchema = z.object({
  /** Bearer token, shown once. */
  token: z.string().min(32),
  session: StaffSessionSchema,
});
export type PinLoginResponse = z.infer<typeof PinLoginResponseSchema>;

export const RegisterDeviceRequestSchema = z.object({
  /** Six digits printed by `pnpm hub:pair` (or issued by a manager); single use, short-lived. */
  pairingCode: z.string().regex(/^\d{6}$/),
  name: z.string().min(1).max(64),
  kind: DeviceKindSchema.default('TERMINAL'),
});
export type RegisterDeviceRequest = z.infer<typeof RegisterDeviceRequestSchema>;

export const RegisterDeviceResponseSchema = z.object({
  device: DeviceSchema,
  /** Sent as `X-Device-Token` on every request from this device, shown once. */
  deviceToken: z.string().min(32),
});
export type RegisterDeviceResponse = z.infer<typeof RegisterDeviceResponseSchema>;

export const PairingCodeResponseSchema = z.object({
  pairingCode: z.string().regex(/^\d{6}$/),
  expiresAt: IsoDateTime,
});
export type PairingCodeResponse = z.infer<typeof PairingCodeResponseSchema>;

export const ManagerOverrideRequestSchema = z.object({
  pin: PinSchema,
  permission: PermissionSchema,
  reason: z.string().min(1).max(200),
  /**
   * M6-T10d: the challenge from the refusal (403 PERMISSION_DENIED details.challenge). An
   * order change spends the approval only when it is that same change, from this session.
   * An approval without a challenge can never be spent by an order change; any later
   * approval flow (refunds, no-sale) must bind to its change the same way.
   */
  challenge: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export type ManagerOverrideRequest = z.infer<typeof ManagerOverrideRequestSchema>;

export const ManagerOverrideResponseSchema = z.object({
  overrideId: z.uuid(),
  approvedBy: EmployeeSummarySchema,
  permission: PermissionSchema,
  expiresAt: IsoDateTime,
});
export type ManagerOverrideResponse = z.infer<typeof ManagerOverrideResponseSchema>;

export const CreateEmployeeRequestSchema = z.object({
  displayName: z.string().min(1).max(64),
  roleId: RoleIdSchema,
  pin: PinSchema,
});
export type CreateEmployeeRequest = z.infer<typeof CreateEmployeeRequestSchema>;

export const SetPinRequestSchema = z.object({ pin: PinSchema });
export type SetPinRequest = z.infer<typeof SetPinRequestSchema>;
