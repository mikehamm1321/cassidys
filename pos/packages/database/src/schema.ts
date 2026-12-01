import type { ColumnType, Generated, JSONColumnType } from 'kysely';
import type { PrinterHealthState, MoneyAccount, LedgerPost } from '@cassidys/contracts';

/**
 * Kysely table types for the hub database. Mirrors the migrations in
 * `migrations/`; update both together. Money columns are BIGINT cents and
 * surface as `number` after the pg type parser in db.ts (safe-integer checked).
 *
 * Groups follow BLUEPRINT §10. This file holds group A (business config) and
 * group J (reliability) foundations; later milestones add the rest.
 */

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type GeneratedTimestamp = ColumnType<Date, Date | string | undefined, Date | string>;
/** Arbitrary JSON: read as unknown, written as a JSON string (callers JSON.stringify). */
type JsonColumn = ColumnType<unknown, string, string>;

// ---- A. Business configuration --------------------------------------------

export interface LocationsTable {
  id: string;
  slug: string;
  name: string;
  /** IANA time zone, e.g. America/Los_Angeles. */
  timezone: string;
  /** Local time of day when the business day rolls over (Q-14). */
  business_day_cutoff: string;
  currency: string;
  settings: JSONColumnType<Record<string, unknown>>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export type DeviceKind = 'TERMINAL' | 'KDS' | 'DISPATCH' | 'HUB' | 'PRINT_AGENT';

export interface DevicesTable {
  id: string;
  location_id: string;
  kind: DeviceKind;
  name: string;
  /** SHA-256 of the device token; the token itself is never stored. */
  token_hash: string | null;
  registered_at: GeneratedTimestamp;
  last_seen_at: Timestamp | null;
  revoked_at: Timestamp | null;
  /** PIN-only login counts failures per device (M3-T02). */
  failed_pin_attempts: Generated<number>;
  locked_until: Timestamp | null;
  /** When the current wrong-PIN window began (M10-T01); null = no window open. */
  pin_window_started_at: ColumnType<
    Date | null,
    Date | string | null | undefined,
    Date | string | null
  >;
  /** M6-T11: the printer this terminal's cash drawer is plugged into; null: no drawer here. */
  drawer_printer_id: Generated<string | null>;
}

// ---- G. Staff (M3-T02) -------------------------------------------------------------

export interface RolesTable {
  /** CASHIER | COOK | DRIVER | MANAGER | OWNER */
  id: string;
  name: string;
  /** Permission keys (contracts PermissionSchema) as a JSON array. */
  permissions: JSONColumnType<string[]>;
  updated_at: GeneratedTimestamp;
}

export interface EmployeesTable {
  id: string;
  location_id: string;
  display_name: string;
  role_id: string;
  /** scrypt hash; the PIN itself is never stored. */
  pin_hash: string;
  active: boolean;
  failed_pin_attempts: number;
  locked_until: Timestamp | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface DevicePairingCodesTable {
  id: string;
  location_id: string;
  code_hash: string;
  created_by_employee_id: string | null;
  created_at: Timestamp;
  expires_at: Timestamp;
  used_at: Timestamp | null;
  used_by_device_id: string | null;
}

export interface StaffSessionsTable {
  id: string;
  location_id: string;
  employee_id: string;
  device_id: string;
  token_hash: string;
  created_at: Timestamp;
  last_seen_at: Timestamp;
  expires_at: Timestamp;
  idle_timeout_seconds: number;
  revoked_at: Timestamp | null;
  revoke_reason: string | null;
}

export interface ManagerOverridesTable {
  id: string;
  location_id: string;
  approved_by_employee_id: string;
  requested_by_session_id: string | null;
  device_id: string;
  permission: string;
  reason: string;
  created_at: Timestamp;
  expires_at: Timestamp;
  consumed_at: Timestamp | null;
  /** M6-T10d: hash of the change this approval is for (spent only by that change). */
  challenge: string | null;
}

// ---- J. Reliability and integrations ----------------------------------------

export interface AuditLogsTable {
  id: string;
  location_id: string;
  occurred_at: GeneratedTimestamp;
  actor_employee_id: string | null;
  device_id: string | null;
  /** e.g. ORDER_VOIDED, REFUND_ISSUED, NO_SALE, MENU_PUBLISHED. */
  action: string;
  target_type: string | null;
  target_id: string | null;
  reason: string | null;
  details: JSONColumnType<Record<string, unknown>>;
  request_id: string | null;
}

export interface IdempotencyKeysTable {
  /** Namespace, e.g. the route or integration: "POST /v1/orders", "ai-orders". */
  scope: string;
  key: string;
  /** SHA-256 of the canonical request body; a reuse with a different hash is rejected. */
  request_hash: string;
  response_status: number | null;
  response_body: JsonColumn | null;
  created_at: GeneratedTimestamp;
  expires_at: Timestamp;
}

export interface OutboxEventsTable {
  id: string;
  location_id: string;
  /** Realtime topic or integration channel, e.g. orders.loc_main, cloud.sync, print.queue. */
  topic: string;
  event_type: string;
  payload: JsonColumn;
  created_at: GeneratedTimestamp;
  available_at: GeneratedTimestamp;
  attempts: Generated<number>;
  last_error: string | null;
  locked_by: string | null;
  locked_at: Timestamp | null;
  published_at: Timestamp | null;
  /** Set when the worker gives up (dead letter); surfaced in the manager console. */
  dead_at: Timestamp | null;
}

// ---- B. Menu (ADR-0010: versioned documents) ---------------------------------

export interface MenuDraftsTable {
  location_id: string;
  document: JsonColumn;
  revision: Generated<number>;
  updated_at: GeneratedTimestamp;
  updated_by: string | null;
}

export interface MenuVersionsTable {
  id: string;
  location_id: string;
  version: number;
  document: JsonColumn;
  checksum: string;
  published_at: GeneratedTimestamp;
  published_by: string | null;
  notes: string | null;
}

// ---- D. Orders (ADR-0005, M3-T01) ---------------------------------------------

export interface OrdersTable {
  id: string;
  location_id: string;
  display_number: number | null;
  /** YYYY-MM-DD in the location's calendar (Q-14); null until allocated. */
  business_date: ColumnType<string | null, string | null, string | null>;
  channel: string;
  fulfillment_type: string;
  fulfillment_status: string;
  payment_status: string;
  customer_id: string | null;
  scheduled_at: Timestamp | null;
  promised_at: Timestamp | null;
  /** Optimistic lock: the number of accepted revise calls, starting at 1. */
  revision: number;
  menu_version_id: string;
  subtotal_cents: number | null;
  discount_cents: number | null;
  fee_cents: number | null;
  tax_cents: number | null;
  total_cents: number | null;
  created_device_id: string;
  created_employee_id: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface OrderRevisionsTable {
  order_id: string;
  revision: number;
  /** OrderSnapshot as JSON. */
  snapshot: JsonColumn;
  device_id: string;
  employee_id: string | null;
  created_at: Timestamp;
  /** Hash of the idempotency scope and key of the request that wrote it (R-10); null for older rows. */
  request_key: ColumnType<string | null, string | null | undefined, never>;
}

export interface OrderEventsTable {
  id: string;
  order_id: string;
  location_id: string;
  revision: number;
  seq: number;
  type: string;
  /** OrderEventBody as JSON. */
  payload: JsonColumn;
  device_id: string;
  employee_id: string | null;
  occurred_at: Timestamp;
  recorded_at: Timestamp;
}

export interface OrderLinesTable {
  order_id: string;
  line_id: string;
  sort: number;
  menu_item_id: string;
  variant_id: string;
  name_snapshot: string;
  variant_name: string;
  quantity: number;
  unit_cents: number;
  extended_cents: number;
  discount_cents: number;
  taxable_cents: number;
  tax_category_id: string;
  components: JsonColumn;
  kitchen: JsonColumn;
  note: string | null;
}

export interface OrderLineModifiersTable {
  order_id: string;
  line_id: string;
  seq: number;
  modifier_id: string;
  name_snapshot: string;
  portion: string;
  action: string;
  price_delta_cents: number;
}

export interface OrderAdjustmentsTable {
  order_id: string;
  adjustment_id: string;
  kind: string;
  label: string;
  cents: number;
  line_ids: JsonColumn;
  requires_manager: boolean;
}

export interface OrderCountersTable {
  location_id: string;
  /** YYYY-MM-DD, or the sentinel 0001-01-01 for continuous numbering (Q-15). */
  business_date: string;
  last_number: number;
}

// ---- H. Production (M4-T01) ------------------------------------------------

export interface PrintersTable {
  id: string;
  location_id: string;
  name: string;
  profile: 'escpos' | 'star-line' | 'starprnt' | 'star-graphic';
  transport: 'TCP' | 'WINDOWS';
  host: string | null;
  port: Generated<number>;
  queue_name: string | null;
  columns: Generated<number>;
  width_dots: Generated<number>;
  /** Per-printer drawer pulse, cut, feed and status check (`PrinterSettings`); {} = defaults. */
  settings: ColumnType<unknown, string | undefined, string>;
  enabled: Generated<boolean>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface KitchenStationsTable {
  id: string;
  location_id: string;
  name: string;
  mode: Generated<'PAPER' | 'KDS' | 'BOTH'>;
  primary_printer_id: string | null;
  backup_printer_id: string | null;
  enabled: Generated<boolean>;
  sort: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface RoutingRulesTable {
  id: string;
  location_id: string;
  station_id: string;
  target_type: 'ITEM' | 'CATEGORY' | 'ALL';
  /** IDs belong to immutable menu documents, not a relational item table. */
  target_id: string | null;
  priority: Generated<number>;
  enabled: Generated<boolean>;
  created_at: GeneratedTimestamp;
}

export interface ProductionTicketsTable {
  purpose: Generated<'PRODUCTION' | 'SCHEDULED_PAPER' | 'ADVANCE_NOTICE'>;
  id: string;
  location_id: string;
  order_id: string;
  order_revision: number;
  station_id: string;
  kind: 'ORIGINAL' | 'MODIFIED' | 'CANCELLED';
  status: Generated<'QUEUED' | 'IN_PROGRESS' | 'DONE' | 'CANCELLED'>;
  version: Generated<number>;
  promised_at: Timestamp | null;
  fired_at: GeneratedTimestamp;
  completed_at: Timestamp | null;
  updated_at: GeneratedTimestamp;
}

export interface ProductionItemsTable {
  ticket_id: string;
  line_id: string;
  position: number;
  quantity: number;
  action: Generated<'ADD' | 'CHANGE' | 'REMOVE'>;
  /** Durable kitchen snapshot; never FK to the mutable current order_lines. */
  kitchen: JsonColumn;
}

export interface ProductionEventsTable {
  id: string;
  location_id: string;
  ticket_id: string;
  seq: number;
  type: 'FIRED' | 'STARTED' | 'BUMPED' | 'RECALLED' | 'CANCELLED';
  payload: JsonColumn;
  idempotency_key: string;
  device_id: string;
  employee_id: string | null;
  occurred_at: GeneratedTimestamp;
}

export interface PrintJobsTable {
  id: string;
  location_id: string;
  printer_id: string;
  ticket_id: string | null;
  job_key: string;
  document: JsonColumn;
  /** SENT is transport completion. UNKNOWN requires reconciliation, not blind replay. */
  status: Generated<'QUEUED' | 'SENDING' | 'SENT' | 'FAILED' | 'UNKNOWN'>;
  attempts: Generated<number>;
  available_at: GeneratedTimestamp;
  locked_by: string | null;
  locked_at: Timestamp | null;
  last_error: string | null;
  sent_at: Timestamp | null;
  reprint_of: string | null;
  reprint_reason: string | null;
  requested_by_employee_id: string | null;
  requested_by_device_id: string | null;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
  /** A manager's paper check of a FAILED or UNKNOWN job (2026110909). */
  checked_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  checked_outcome: Generated<'PRINTED' | 'NOT_NEEDED' | 'REPRINTED' | null>;
  checked_by_employee_id: Generated<string | null>;
}

/** M6-T11: the register log and the hardware service's queue of drawer openings. */
export interface DrawerOpensTable {
  id: string;
  location_id: string;
  printer_id: string;
  reason: 'NO_SALE' | 'CASH_PAYMENT' | 'CREDIT_PAYMENT' | 'CASH_RETURNED';
  payment_id: string | null;
  employee_id: string;
  device_id: string;
  approved_by_employee_id: string | null;
  note: string | null;
  request_key: string;
  requested_at: Timestamp;
  /** Sent before this or never: a drawer does not open late. */
  expires_at: Timestamp;
  status: Generated<'QUEUED' | 'SENDING' | 'SENT' | 'EXPIRED' | 'FAILED' | 'UNKNOWN'>;
  attempts: Generated<number>;
  locked_by: Generated<string | null>;
  locked_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  last_error: Generated<string | null>;
  sent_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

export interface CustomersTable {
  id: string;
  location_id: string;
  name: string;
  notes: Generated<string>;
  version: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}
export interface CustomerContactsTable {
  id: string;
  location_id: string;
  customer_id: string;
  kind: 'PHONE';
  value: string;
  label: Generated<string>;
  is_primary: Generated<boolean>;
}
export interface CustomerAddressesTable {
  id: string;
  location_id: string;
  customer_id: string;
  label: Generated<string>;
  line1: string;
  line2: Generated<string>;
  city: string;
  region: string;
  postal_code: string;
  country: string;
  instructions: Generated<string>;
  is_primary: Generated<boolean>;
}
export interface CustomerPreferencesTable {
  customer_id: string;
  location_id: string;
  vip: Generated<boolean>;
  no_delivery: Generated<boolean>;
}

export interface Database {
  business_days: {
    id: string;
    location_id: string;
    business_date: string;
    closed_at: Timestamp;
    actor_id: string;
    device_id: string;
    employee_name: string;
    command_key: string;
    command_hash: string;
    report: JsonColumn;
    created_txid: Generated<string>;
  };
  /** M10-T08 (ADR-0013): customers erased on request; no personal data, append-only. */
  privacy_erasures: {
    id: string;
    location_id: string;
    customer_id: string;
    reason: 'CUSTOMER_REQUEST' | 'OWNER_DECISION';
    orders_redacted: number;
    device_id: string;
    employee_id: string;
    erased_at: Timestamp;
  };
  /** R-09: one hub process at a time runs a hub-wide job; the newest takes over. */
  hub_leases: {
    name: string;
    holder: string;
    expires_at: Timestamp;
    taken_at: Timestamp;
  };
  /** M9-T09: hourly pay rates as history; the newest entry for a date wins. */
  employee_pay_rates: {
    id: string;
    location_id: string;
    employee_id: string;
    hourly_cents: number;
    /** YYYY-MM-DD business date it takes effect. */
    effective_from: ColumnType<string, string, string>;
    set_by: string;
    reason: string;
    created_at: Timestamp;
  };
  /** M9-T08b: one row per shift; at most one open shift per employee. */
  time_entries: {
    id: string;
    location_id: string;
    employee_id: string;
    clock_in_at: Timestamp;
    clock_out_at: Timestamp | null;
    clock_in_device_id: string | null;
    clock_out_device_id: string | null;
    revision: Generated<number>;
    created_at: Timestamp;
    updated_at: Timestamp;
  };
  /** M9-T08b: breaks within a shift (MEAL unpaid, REST paid); at most one open. */
  time_breaks: {
    id: string;
    entry_id: string;
    kind: 'MEAL' | 'REST';
    start_at: Timestamp;
    end_at: Timestamp | null;
  };
  /** M9-T08c: every manager edit of a shift, with the reason and before/after. */
  time_entry_edits: {
    id: string;
    entry_id: string;
    edited_by: string;
    reason: string;
    before: unknown;
    after: unknown;
    created_at: Timestamp;
  };
  /** M7-T03b: one row per AI phone order (key, agent id, request hash, caller). */
  ai_order_requests: {
    order_id: string;
    location_id: string;
    /** The integration key that sent it; null for an order from the shop's website (M8-T02). */
    key_id: string | null;
    external_order_id: string;
    request_hash: string;
    caller_name: string | null;
    caller_phone: string | null;
    /** M8-T06a: the delivery address typed on the website; cleared with name and phone. */
    caller_address: JsonColumn | null;
    /** M8-T06a: the total the website quoted the customer (web orders only). */
    quoted_total_cents: number | null;
    created_at: Timestamp;
  };
  /** M7-T03a: integration API keys (hash and prefix only). */
  integration_keys: {
    id: string;
    location_id: string;
    name: string;
    scope: 'ai-orders' | 'web-orders';
    key_prefix: string;
    key_hash: string;
    created_at: Timestamp;
    revoked_at: Timestamp | null;
    last_used_at: Timestamp | null;
  };
  checkout_observations: {
    id: string;
    location_id: string;
    attempt_id: string;
    attempt_version: number;
    ordinal: number;
    observation_key: string;
    result: JsonColumn;
    recorded_at: Timestamp;
    /** Highest observation ordinal when the provider read began (0821); null for receipts. */
    observed_after: number | null;
  };
  checkout_reader_claims: {
    attempt_id: string;
    location_id: string;
    provider_name: string;
    provider_environment: 'TEST' | 'LIVE';
    provider_account_id: string;
    reader_id: string;
    acquired_at: Timestamp;
    release_observation_id: string | null;
  };
  /** M6-T10b: a manager released this attempt's reader on a fresh idle reading. */
  checkout_reader_releases: {
    attempt_id: string;
    location_id: string;
    observation_id: string;
    released_by: string;
    device_id: string;
    recorded_at: Timestamp;
  };
  checkout_cancel_requests: {
    attempt_id: string;
    location_id: string;
    request_key: string;
    actor: JsonColumn;
    recorded_at: Timestamp;
  };
  checkout_presentation_requests: {
    attempt_id: string;
    location_id: string;
    generation: number;
    request_key: string;
    actor: JsonColumn;
    reader_observation_id: string;
    intent_observation_id: string;
    recorded_at: Timestamp;
  };
  payment_operation_blocks: {
    operation_id: string;
    reason: 'EXPIRED' | 'CLOCK_REGRESSION' | 'MANAGER_STOPPED';
    recorded_at: Timestamp;
  };
  payment_operations: {
    id: string;
    location_id: string;
    attempt_id: string;
    kind: 'CREATE' | 'PROCESS' | 'CAPTURE' | 'CANCEL_READER' | 'CANCEL_INTENT';
    operation_key: string;
    command: JsonColumn;
    created_at: Timestamp;
  };
  payment_operation_sends: {
    id: string;
    operation_id: string;
    ordinal: number;
    sent_at: Timestamp;
    lease_until: Timestamp;
    retry_before: Timestamp;
  };
  payment_operation_responses: {
    send_id: string;
    operation_id: string;
    result: JsonColumn;
    recorded_at: Timestamp;
  };
  /** M6-T09: card refunds, reserved against their payment, resolved from Stripe receipts. */
  card_refunds: {
    id: string;
    location_id: string;
    order_id: string;
    payment_id: string;
    amount_cents: number;
    reason: 'CUSTOMER_COMPLAINT' | 'WRONG_ORDER' | 'ORDER_CANCELLED' | 'CHARGED_TWICE' | 'OTHER';
    note: string | null;
    request_key: string;
    request_hash: string;
    command: JsonColumn;
    requested_by: string;
    approved_by: string;
    override_id: string | null;
    device_id: string;
    state: 'REQUESTED' | 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
    failure: 'PROVIDER_FAILED' | 'REFUSED' | 'NOT_CREATED' | null;
    provider_refund_id: string | null;
    journal_id: string | null;
    order_revision: number | null;
    created_at: Timestamp;
    updated_at: Timestamp;
    resolved_at: Timestamp | null;
  };
  card_refund_sends: {
    id: string;
    refund_id: string;
    ordinal: number;
    sent_at: Timestamp;
    lease_until: Timestamp;
    retry_before: Timestamp;
  };
  card_refund_observations: {
    id: string;
    refund_id: string;
    source: 'SEND' | 'POLL';
    send_id: string | null;
    result: JsonColumn;
    recorded_at: Timestamp;
  };
  card_refund_blocks: {
    refund_id: string;
    reason: 'EXPIRED' | 'CLOCK_REGRESSION';
    recorded_at: Timestamp;
  };
  payment_attempts: {
    id: string;
    location_id: string;
    order_id: string;
    request_key: string;
    request_hash: string;
    intent: JsonColumn;
    actor: JsonColumn;
    base_cents: number;
    tip_cents: number;
    provider_name: string;
    provider_environment: 'TEST' | 'LIVE';
    provider_account_id: string;
    state: 'RESERVED' | 'CANCELLED' | 'CAPTURED';
    version: number;
    provider_ref: string | null;
    payment_id: string | null;
    created_at: Timestamp;
    updated_at: Timestamp;
  };
  payment_attempt_events: {
    id: string;
    location_id: string;
    attempt_id: string;
    version: number;
    event_key: string;
    type: 'RESERVED' | 'REFERENCE_BOUND' | 'CANCELLED' | 'CAPTURED';
    payload: JsonColumn;
    recorded_at: Timestamp;
  };
  verified_card_inbox: {
    id: string;
    location_id: string;
    provider_name: string;
    provider_environment: 'TEST' | 'LIVE';
    provider_account_id: string;
    source: 'WEBHOOK' | 'POLL' | 'OPERATION';
    event_ref: string;
    observation_hash: string;
    observation: JsonColumn;
    state: 'PENDING' | 'APPLIED' | 'EXCEPTION';
    result: JsonColumn;
    failure_code: string | null;
    recorded_at: Timestamp;
    finished_at: Timestamp | null;
  };
  driver_tip_allocations: {
    location_id: string;
    shift_id: string;
    payout_entry_id: string;
    tip_entry_id: string;
    amount_cents: number;
  };
  driver_settlements: {
    id: string;
    location_id: string;
    shift_id: string;
    command_id: string;
    journal_id: string | null;
    summary: JsonColumn;
    settled_at: Timestamp;
    created_txid: Generated<string>;
  };
  tender_refunds: {
    id: string;
    location_id: string;
    order_id: string;
    payment_id: string;
    command_id: string;
    journal_id: string;
    order_revision: number;
    tender: 'CASH' | 'CREDIT';
    amount_cents: number;
    recorded_at: Timestamp;
    created_txid: Generated<string>;
  };
  tender_corrections: {
    id: string;
    location_id: string;
    order_id: string;
    payment_id: string;
    command_id: string;
    journal_id: string;
    order_revision: number;
    from_tender: 'CASH' | 'CREDIT';
    to_tender: 'CASH' | 'CREDIT';
    amount_cents: number;
    recorded_at: Timestamp;
    created_txid: Generated<string>;
  };
  payments: {
    id: string;
    location_id: string;
    order_id: string;
    shift_id: string | null;
    command_id: string;
    journal_id: string;
    /** CUSTOMER_CREDIT (ADR-0019): paid from the credit on the customer's file. */
    tender_type: 'CASH' | 'CARD_PRESENT' | 'CARD_EXTERNAL' | 'CUSTOMER_CREDIT';
    state: 'CAPTURED';
    amount_cents: number;
    tendered_cents: number | null;
    change_cents: number | null;
    tip_cents: Generated<number>;
    provider_account_id: Generated<string | null>;
    provider_ref: Generated<string | null>;
    provider_name: Generated<string | null>;
    provider_environment: Generated<'TEST' | 'LIVE' | null>;
    attempt_id: Generated<string | null>;
    /** M6-T06b: this row takes back that recorded payment (amount negative). */
    reverses_payment_id: Generated<string | null>;
    order_revision: number;
    captured_at: Timestamp;
    created_txid: Generated<string>;
  };
  delivery_runs: {
    id: string;
    location_id: string;
    shift_id: string;
    employee_id: string;
    version: number;
    status: 'DEPARTED' | 'RETURNED';
    departed_at: Timestamp;
    returned_at: Timestamp | null;
  };
  delivery_run_stops: {
    location_id: string;
    run_id: string;
    order_id: string;
    position: number;
    delivered_at: Timestamp | null;
    active: boolean;
    failed_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
    failure_reason: Generated<string | null>;
    resolved_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
    resolution: Generated<'RETRY' | 'CANCEL' | null>;
    resolution_reason: Generated<string | null>;
    resolved_snapshot: ColumnType<unknown, string | undefined, string>;
  };
  delivery_events: {
    id: string;
    location_id: string;
    run_id: string;
    version: number;
    command_key: string;
    command_hash: string;
    event_type:
      'DEPART' | 'DELIVER' | 'RETURN' | 'REPORT_FAILURE' | 'RESOLVE_RETRY' | 'RESOLVE_CANCEL';
    recorded_at: Timestamp;
    device_id: string;
    employee_id: string;
    snapshot: JsonColumn;
  };
  /** Automatic assignment (migration 2026111403): one planned run per driver shift. */
  delivery_plans: {
    location_id: string;
    shift_id: string;
    employee_id: string;
    version: number;
    locked: Generated<boolean>;
    wait_minutes: Generated<number>;
    reason: Generated<string>;
    updated_at: Timestamp;
  };
  delivery_plan_stops: {
    location_id: string;
    shift_id: string;
    order_id: string;
    position: number;
  };
  delivery_plan_holds: {
    location_id: string;
    order_id: string;
    held_by: string;
    held_at: Timestamp;
  };
  delivery_plan_events: {
    id: string;
    location_id: string;
    event_type:
      | 'PLANNED'
      | 'ASSIGN'
      | 'HOLD'
      | 'RELEASE'
      | 'REORDER'
      | 'LOCK'
      | 'UNLOCK'
      | 'START'
      | 'REPLAN';
    shift_id: string | null;
    order_id: string | null;
    command_key: string | null;
    command_hash: string | null;
    device_id: string | null;
    employee_id: string | null;
    /** Ids, positions and versions only: never customer data. */
    detail: JsonColumn;
    recorded_at: Timestamp;
  };
  driver_shifts: {
    id: string;
    location_id: string;
    employee_id: string;
    bank_cents: number;
    status: 'OPEN' | 'CLOSED';
    availability: 'AVAILABLE' | 'UNAVAILABLE';
    version: number;
    opened_at: Timestamp;
    closed_at: Timestamp | null;
  };
  driver_shift_events: {
    id: string;
    location_id: string;
    shift_id: string;
    version: number;
    command_key: string;
    command_hash: string;
    event_type: 'OPEN' | 'AVAILABILITY' | 'CLOSE';
    recorded_at: Timestamp;
    device_id: string;
    employee_id: string;
    snapshot: JsonColumn;
  };
  incoming_calls: {
    id: string;
    location_id: string;
    source: 'SIMULATOR';
    external_id: string;
    line_label: string;
    occurred_at: Timestamp;
    received_at: Timestamp;
    caller: JsonColumn;
    device_id: string;
    employee_id: string | null;
  };
  geocode_cache: {
    location_id: string;
    address_hash: string;
    provider: string;
    storage_policy: string;
    looked_up_at: Timestamp;
    fresh_until: Timestamp;
    result: JsonColumn;
  };
  /** Wave 11 (w46): recipe ounces per pizza and size, in thousandths of an ounce. */
  recipe_portions: {
    location_id: string;
    /** A menu item id, or `byo`. */
    recipe_key: string;
    /** A menu modifier id where one exists, else a plain name such as Dough. */
    ingredient_key: string;
    size_key: string;
    position: number;
    milli_ounces: number;
  };
  customers: CustomersTable;
  customer_contacts: CustomerContactsTable;
  customer_addresses: CustomerAddressesTable;
  customer_preferences: CustomerPreferencesTable;
  printer_health: {
    printer_id: string;
    location_id: string;
    health: PrinterHealthState;
    checked_at: Timestamp;
  };
  kitchen_day_openings: {
    location_id: string;
    calendar_date: string;
    opened_at: Timestamp;
    device_id: string;
    employee_id: string | null;
  };
  cash_drawers: {
    id: string;
    location_id: string;
    name: string;
    active: Generated<boolean>;
    created_at: GeneratedTimestamp;
  };
  driver_cash_states: {
    shift_id: string;
    location_id: string;
    version: number;
    settled_at: Timestamp | null;
  };
  money_commands: {
    created_txid: Generated<string>;
    id: string;
    location_id: string;
    shift_id: string | null;
    command_key: string;
    command_hash: string;
    type: string;
    request: JsonColumn;
    result: JsonColumn;
    actor_id: string;
    device_id: string;
    recorded_at: Timestamp;
  };
  driver_cash_movements: {
    payment_id: Generated<string | null>;
    sequence: Generated<number>;
    id: string;
    location_id: string;
    shift_id: string;
    driver_id: string;
    command_id: string;
    payload: JsonColumn;
    drawer_id: string | null;
    journal_id: string | null;
    recorded_at: Timestamp;
  };
  money_accounts: {
    id: string;
    location_id: string;
    kind: MoneyAccount['kind'];
    drawer_id: string | null;
    shift_id: string | null;
    created_at: GeneratedTimestamp;
  };
  journal_transactions: {
    id: string;
    location_id: string;
    command_key: string;
    command_hash: string;
    source_type: LedgerPost['sourceType'];
    source_id: string;
    reason: string;
    business_date: string;
    recorded_at: Timestamp;
    actor_id: string;
    created_txid: Generated<number>;
    device_id: string;
  };
  journal_postings: {
    transaction_id: string;
    location_id: string;
    position: number;
    account_id: string;
    delta_cents: number;
  };
  printers: PrintersTable;
  kitchen_stations: KitchenStationsTable;
  routing_rules: RoutingRulesTable;
  production_tickets: ProductionTicketsTable;
  production_items: ProductionItemsTable;
  production_events: ProductionEventsTable;
  print_jobs: PrintJobsTable;
  drawer_opens: DrawerOpensTable;
  order_counters: OrderCountersTable;
  roles: RolesTable;
  employees: EmployeesTable;
  device_pairing_codes: DevicePairingCodesTable;
  staff_sessions: StaffSessionsTable;
  manager_overrides: ManagerOverridesTable;
  orders: OrdersTable;
  order_revisions: OrderRevisionsTable;
  order_events: OrderEventsTable;
  order_lines: OrderLinesTable;
  order_line_modifiers: OrderLineModifiersTable;
  order_adjustments: OrderAdjustmentsTable;
  locations: LocationsTable;
  devices: DevicesTable;
  audit_logs: AuditLogsTable;
  idempotency_keys: IdempotencyKeysTable;
  outbox_events: OutboxEventsTable;
  menu_drafts: MenuDraftsTable;
  menu_versions: MenuVersionsTable;
  /** M9-T09a: advance shift planning (a plan only: never time clock, payroll or labor). */
  planned_shifts: {
    id: string;
    location_id: string;
    employee_id: string;
    work_date: ColumnType<string, string, string>;
    start_time: string;
    end_time: string;
    role: string | null;
    note: string | null;
    state: Generated<'DRAFT' | 'PUBLISHED'>;
    revision: Generated<number>;
    created_by: string;
    created_at: Timestamp;
    updated_at: Timestamp;
    deleted_at: Timestamp | null;
    deleted_by: string | null;
  };
  planned_shift_weeks: {
    location_id: string;
    week_start: ColumnType<string, string, string>;
    published_at: Timestamp;
    published_by: string;
    publish_count: Generated<number>;
  };
  employee_unavailability: {
    id: string;
    location_id: string;
    employee_id: string;
    weekday: number | null;
    on_date: ColumnType<string | null, string | null, string | null>;
    start_time: string | null;
    end_time: string | null;
    note: string | null;
    created_by: string;
    created_at: Timestamp;
  };
  shift_plan_edits: {
    id: string;
    location_id: string;
    subject: 'SHIFT' | 'AVAILABILITY' | 'WEEK';
    subject_id: string;
    action: 'CREATE' | 'CHANGE' | 'DELETE' | 'SET' | 'PUBLISH';
    edited_by: string;
    before: JsonColumn;
    after: JsonColumn;
    created_at: Timestamp;
  };
  /** M6-T13: processor batch totals entered per business day; append-only revisions. */
  card_settlements: {
    id: string;
    location_id: string;
    business_date: string;
    revision: number;
    source: 'MANUAL' | 'synthetic-batch-v1';
    file_digest: string | null;
    batches: JsonColumn;
    reason: string | null;
    employee_id: string;
    device_id: string;
    employee_name: string;
    entered_at: Timestamp;
    command_key: string;
    command_hash: string;
    created_txid: Generated<string>;
  };
  /** M7-T11: one redacted AI call transcript per AI order; the original is never stored. */
  ai_transcripts: {
    order_id: string;
    location_id: string;
    lines: JsonColumn;
    content_hash: string;
    removed: JsonColumn;
    stored_at: Timestamp;
    delete_after: Timestamp;
  };
  /** M8-T10a: each recorded loyalty yes (JOIN) or no (LEAVE); append-only. */
  loyalty_memberships: {
    id: string;
    location_id: string;
    customer_id: string;
    action: 'JOIN' | 'LEAVE';
    employee_id: string;
    device_id: string;
    recorded_at: Timestamp;
    seq: Generated<number>;
  };
  /** M8-T10a: the loyalty points ledger (EARN, REVERSE, ADJUST); append-only. */
  loyalty_entries: {
    id: string;
    location_id: string;
    customer_id: string;
    kind: 'EARN' | 'REVERSE' | 'ADJUST';
    points: number;
    order_id: string | null;
    refund_id: string | null;
    reason: string | null;
    employee_id: string | null;
    device_id: string | null;
    base_cents: number | null;
    points_per_dollar: number | null;
    refund_cents: number | null;
    order_total_cents: number | null;
    clamped_points: Generated<number>;
    request_key: string | null;
    created_at: Timestamp;
    seq: Generated<number>;
  };
  /** ADR-0019: the customer credit ledger (GRANT, REMOVE, USE, RETURN); append-only. */
  customer_credit_entries: {
    id: string;
    location_id: string;
    customer_id: string;
    kind: 'GRANT' | 'REMOVE' | 'USE' | 'RETURN';
    /** Signed whole cents (bigint in the database: read through `Number`). */
    cents: number;
    order_id: string | null;
    /** USE: the payment row. RETURN: the payment row that takes it back. */
    payment_id: string | null;
    reason: string | null;
    employee_id: string | null;
    approved_by_employee_id: string | null;
    override_id: string | null;
    device_id: string | null;
    request_key: string | null;
    created_at: Timestamp;
    seq: Generated<number>;
  };
  /** M8-T07: order texts to a customer, one per (order, kind); a durable send queue. */
  customer_messages: {
    id: string;
    location_id: string;
    order_id: string;
    kind: 'ACCEPTED_PICKUP' | 'ACCEPTED_DELIVERY' | 'ACCEPTED_LATER' | 'NOT_TAKEN';
    /** Null once the customer was erased. */
    phone: string | null;
    body: string | null;
    opt_in: boolean;
    status: Generated<'QUEUED' | 'SENDING' | 'SENT' | 'FAILED' | 'EXPIRED'>;
    attempts: Generated<number>;
    next_try_at: Timestamp;
    queued_at: Timestamp;
    expires_at: Timestamp;
    locked_by: string | null;
    locked_at: Timestamp | null;
    sent_at: Timestamp | null;
    provider_message_id: string | null;
    error_code: string | null;
    updated_at: Timestamp;
  };
  /** Support S0: one row per distinct screen or monitor problem (2026112301). */
  support_incidents: {
    id: string;
    location_id: string;
    fingerprint: string;
    source: 'SCREEN' | 'MONITOR';
    kind: string;
    severity: 'warning' | 'critical';
    status: 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED';
    title: string;
    detail: string;
    app: 'POS' | 'KDS' | 'ADMIN' | 'DRIVER' | null;
    app_version: string | null;
    screen: string | null;
    stack: string | null;
    component_stack: string | null;
    frozen_ms: number | null;
    first_at: Timestamp;
    last_at: Timestamp;
    count: number;
    acknowledged_at: Timestamp | null;
    acknowledged_by: string | null;
    resolved_at: Timestamp | null;
    resolved_by: string | null;
    /** The transaction that last reopened it (an xid8, as text). */
    reopened_xact: string | null;
  };
  /** Support S0: an incident's history; append-only (pruned with its resolved incident). */
  support_incident_events: {
    id: string;
    location_id: string;
    incident_id: string;
    at: Timestamp;
    type: 'OPENED' | 'SEEN' | 'ACKNOWLEDGED' | 'RESOLVED' | 'REOPENED';
    by: string | null;
    device_id: string | null;
    count: number | null;
    note: string | null;
    seq: Generated<number>;
  };
  /** Support S0: which paired devices saw an incident, and the SEEN-event throttle. */
  support_incident_devices: {
    incident_id: string;
    device_id: string;
    location_id: string;
    first_at: Timestamp;
    last_at: Timestamp;
    count: number;
    seen_event_at: Timestamp;
    seen_xact: string | null;
    last_freeze_at: Timestamp | null;
    last_freeze_ms: number | null;
  };
  /** Support S0: the latest "this screen is running" per paired device. */
  screen_check_ins: {
    device_id: string;
    location_id: string;
    app: 'POS' | 'KDS' | 'ADMIN' | 'DRIVER';
    app_version: string;
    last_at: Timestamp;
    closed_at: Timestamp | null;
  };
  /** ADR-0020: actual ingredient usage brought in from ProfitPlus, one row per period and ingredient. */
  usage_actuals: {
    location_id: string;
    /** Business dates (YYYY-MM-DD), inclusive. */
    period_from: string;
    period_to: string;
    /** A `recipe_portions` ingredient key: a menu modifier id, or a plain name such as Dough. */
    ingredient_key: string;
    ingredient_name: string;
    /** Thousandths of an ounce (bigint in the database: read through `Number`). */
    actual_milli_ounces: number;
    cost_cents_per_lb: number | null;
    source: 'CSV' | 'TYPED';
    imported_by_employee_id: string | null;
    imported_at: Timestamp;
    batch_id: string;
  };
  /** RPT-S4: a business day's opening and closing till (2026120101). */
  business_day_tills: {
    location_id: string;
    /** YYYY-MM-DD. */
    business_date: string;
    /** bigint in the database (db.ts reads INT8 as a safe number). */
    opening_cents: number | null;
    closing_cents: number | null;
    version: number;
    updated_by_employee_id: string;
    updated_at: Timestamp;
  };
}
