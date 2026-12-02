import { sql } from 'kysely';
import {
  AiTranscriptSettingsSchema,
  DEFAULT_AI_TRANSCRIPT_SETTINGS,
  OrderSnapshotSchema,
  type AiTranscriptSettings,
  type AiTranscriptSpeaker,
  type OrderSnapshot,
} from '@cassidys/contracts';
import type { Db } from '../db';

/** The key in `locations.settings` that holds the transcript switch and retention. */
const SETTINGS_KEY = 'aiTranscripts';
const DAY_MS = 86_400_000;

export interface StoredLine {
  speaker: AiTranscriptSpeaker;
  text: string;
}

export interface AiTranscriptRow {
  orderId: string;
  lines: StoredLine[];
  contentHash: string;
  removed: Record<string, number>;
  storedAt: Date;
  deleteAfter: Date;
}

/** Only already-redacted lines reach this store; it never sees the agent's original text. */
export interface RedactedTranscriptWrite {
  orderId: string;
  lines: StoredLine[];
  contentHash: string;
  removed: Record<string, number>;
}

/** Who changed the setting, for the audit log. */
export interface SettingsActor {
  auditId: string;
  employeeId: string;
  deviceId: string | null;
  requestId: string | null;
}

/** One AI phone order for the review list (M7-T11), oldest call last. */
export interface AiReviewSource {
  orderId: string;
  externalOrderId: string;
  displayNumber: number | null;
  calledAt: Date;
  hasTranscript: boolean;
  /** The order as the agent last left it. */
  agent: OrderSnapshot;
  end:
    | { kind: 'WAITING' }
    | { kind: 'SENT'; sent: OrderSnapshot }
    | { kind: 'REJECTED' }
    | { kind: 'CANCELLED_BY_CALLER' };
}

/**
 * Refused: someone other than the owner tried to switch transcripts on or keep them longer.
 * Thrown under the row lock, so the check and the write see the same stored value.
 */
export class AiTranscriptOwnerOnlyError extends Error {
  override readonly name = 'AiTranscriptOwnerOnlyError';
  constructor() {
    super('Only the owner can switch call transcripts on or keep them longer');
  }
}

/** Refused: not an AI order, or its caller's details were cleared (erasure, the caller sweep). */
export class AiTranscriptCallerGoneError extends Error {
  override readonly name = 'AiTranscriptCallerGoneError';
  constructor() {
    super('No AI order with caller details to keep a transcript for');
  }
}

async function readTranscript(
  db: Db,
  locationId: string,
  orderId: string,
): Promise<AiTranscriptRow | undefined> {
  const row = await db
    .selectFrom('ai_transcripts')
    .selectAll()
    .where('location_id', '=', locationId)
    .where('order_id', '=', orderId)
    .executeTakeFirst();
  if (row === undefined) return undefined;
  return {
    orderId: row.order_id,
    lines: row.lines as StoredLine[],
    contentHash: row.content_hash,
    removed: row.removed as Record<string, number>,
    storedAt: row.stored_at,
    deleteAfter: row.delete_after,
  };
}

export function transcriptSettingsFrom(settings: Record<string, unknown>): AiTranscriptSettings {
  const parsed = AiTranscriptSettingsSchema.safeParse(settings[SETTINGS_KEY]);
  // Anything unreadable is the safe default: off.
  return parsed.success ? parsed.data : { ...DEFAULT_AI_TRANSCRIPT_SETTINGS };
}

/**
 * M7-T11: redacted AI call transcripts, their switch and retention (kept with the location),
 * and what the AI order review reads.
 */
export class AiTranscriptStore {
  constructor(private readonly db: Db) {}

  async settings(locationId: string): Promise<AiTranscriptSettings> {
    const row = await this.db
      .selectFrom('locations')
      .select('settings')
      .where('id', '=', locationId)
      .executeTakeFirst();
    return transcriptSettingsFrom(row?.settings ?? {});
  }

  /**
   * Change the setting; the change and who made it go on the audit log together.
   * `owner`: the person is the owner (role OWNER). Keeping what callers say is the owner's
   * decision, so anyone else is refused (`AiTranscriptOwnerOnlyError`) switching it on or
   * keeping transcripts longer; they may switch it off or shorten the retention. Decided
   * against the row read under its lock, so a stale "on" cannot undo the owner's "off".
   */
  async saveSettings(
    locationId: string,
    next: AiTranscriptSettings,
    actor: SettingsActor,
    now: Date,
    options: { owner: boolean },
  ): Promise<AiTranscriptSettings> {
    const value = AiTranscriptSettingsSchema.parse(next);
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('locations')
        .select('settings')
        .where('id', '=', locationId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      // An unreadable stored value reads as the default (off), so it cannot be switched on.
      const before = transcriptSettingsFrom(row.settings);
      if (
        !options.owner &&
        // A longer retention is refused even while transcripts are off: it would otherwise
        // wait there for the day the owner switches them on.
        ((value.enabled && !before.enabled) || value.retentionDays > before.retentionDays)
      )
        throw new AiTranscriptOwnerOnlyError();
      if (before.enabled === value.enabled && before.retentionDays === value.retentionDays)
        return before;
      await trx
        .updateTable('locations')
        .set({
          settings: sql`settings || ${JSON.stringify({ [SETTINGS_KEY]: value })}::jsonb`,
          updated_at: now,
        })
        .where('id', '=', locationId)
        .execute();
      await trx
        .insertInto('audit_logs')
        .values({
          id: actor.auditId,
          location_id: locationId,
          occurred_at: now,
          actor_employee_id: actor.employeeId,
          device_id: actor.deviceId,
          action: 'AI_TRANSCRIPT_SETTINGS_CHANGED',
          target_type: 'location',
          target_id: locationId,
          reason: null,
          details: JSON.stringify({ before, after: value }),
          request_id: actor.requestId,
        })
        .execute();
      return value;
    });
  }

  /**
   * Keep one transcript for an AI order. A second write for the same order keeps the first;
   * `created` says which happened and `row` is what is stored.
   *
   * Refused (`AiTranscriptCallerGoneError`, nothing stored) when the order is not an AI order
   * or its caller's name and number are both gone (erasure, the caller sweep): clearing them
   * deletes the transcript (trigger `ai_transcripts_follow_caller`), and a late one must not
   * come back. The AI order's row is share-locked until the insert commits, so a clearing
   * running at the same time waits for it and its trigger then removes what was stored.
   */
  async store(
    locationId: string,
    write: RedactedTranscriptWrite,
    now: Date,
    retentionDays: number,
  ): Promise<{ created: boolean; row: AiTranscriptRow }> {
    return this.db.transaction().execute(async (trx) => {
      const caller = await trx
        .selectFrom('ai_order_requests')
        .select(['caller_name', 'caller_phone'])
        .where('location_id', '=', locationId)
        .where('order_id', '=', write.orderId)
        .forShare()
        .executeTakeFirst();
      if (caller === undefined || (caller.caller_name === null && caller.caller_phone === null))
        throw new AiTranscriptCallerGoneError();
      const inserted = await trx
        .insertInto('ai_transcripts')
        .values({
          order_id: write.orderId,
          location_id: locationId,
          lines: JSON.stringify(write.lines),
          content_hash: write.contentHash,
          removed: JSON.stringify(write.removed),
          stored_at: now,
          delete_after: new Date(now.getTime() + retentionDays * DAY_MS),
        })
        .onConflict((oc) => oc.column('order_id').doNothing())
        .returning('order_id')
        .executeTakeFirst();
      const row = await readTranscript(trx, locationId, write.orderId);
      if (row === undefined) throw new Error('AI transcript missing right after it was stored');
      return { created: inserted !== undefined, row };
    });
  }

  async get(locationId: string, orderId: string): Promise<AiTranscriptRow | undefined> {
    return readTranscript(this.db, locationId, orderId);
  }

  /**
   * The retention sweep: transcripts past their delete date, and those older than the
   * location's retention now (so shortening it takes effect at once). Safe to run often and
   * from two hubs at once.
   */
  async sweep(now: Date): Promise<number> {
    const result = await sql`
      DELETE FROM ai_transcripts t USING locations l
      WHERE l.id = t.location_id
        AND (t.delete_after < ${now}
          OR t.stored_at < ${now}::timestamptz - make_interval(days => CASE
            WHEN (l.settings -> 'aiTranscripts' ->> 'retentionDays') ~ '^[0-9]{1,2}$'
              THEN LEAST(GREATEST((l.settings -> 'aiTranscripts' ->> 'retentionDays')::int, 1), 90)
            ELSE 30 END))`.execute(this.db);
    return Number(result.numAffectedRows ?? 0n);
  }

  /**
   * AI phone orders called in on business dates `from`–`to` (the shop's day runs to its
   * cutoff), newest first, at most `limit` (one more tells the caller there were more).
   */
  async reviewSources(
    locationId: string,
    from: string,
    to: string,
    limit: number,
  ): Promise<AiReviewSource[]> {
    const rows = await sql<{
      order_id: string;
      key_id: string;
      external_order_id: string;
      display_number: number | null;
      created_at: Date;
      has_transcript: boolean;
    }>`
      SELECT a.order_id, a.key_id, a.external_order_id, o.display_number, a.created_at,
             EXISTS (SELECT 1 FROM ai_transcripts t WHERE t.order_id = a.order_id) AS has_transcript
      FROM ai_order_requests a
      JOIN orders o ON o.id = a.order_id AND o.location_id = a.location_id
      JOIN locations l ON l.id = a.location_id
      WHERE a.location_id = ${locationId}
        AND a.key_id IS NOT NULL
        AND o.channel = 'AI_PHONE'
        AND ((a.created_at AT TIME ZONE l.timezone) - l.business_day_cutoff::text::interval)::date
            BETWEEN ${from}::date AND ${to}::date
      ORDER BY a.created_at DESC, a.order_id
      LIMIT ${limit}`.execute(this.db);
    return this.withSnapshots(rows.rows);
  }

  /** One AI phone order for the review detail, or undefined (a web order, another shop). */
  async reviewSource(locationId: string, orderId: string): Promise<AiReviewSource | undefined> {
    const rows = await sql<{
      order_id: string;
      key_id: string;
      external_order_id: string;
      display_number: number | null;
      created_at: Date;
      has_transcript: boolean;
    }>`
      SELECT a.order_id, a.key_id, a.external_order_id, o.display_number, a.created_at,
             EXISTS (SELECT 1 FROM ai_transcripts t WHERE t.order_id = a.order_id) AS has_transcript
      FROM ai_order_requests a
      JOIN orders o ON o.id = a.order_id AND o.location_id = a.location_id
      WHERE a.location_id = ${locationId} AND a.order_id = ${orderId}
        AND a.key_id IS NOT NULL AND o.channel = 'AI_PHONE'`.execute(this.db);
    return (await this.withSnapshots(rows.rows))[0];
  }

  private async withSnapshots(
    rows: readonly {
      order_id: string;
      key_id: string;
      external_order_id: string;
      display_number: number | null;
      created_at: Date;
      has_transcript: boolean;
    }[],
  ): Promise<AiReviewSource[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.order_id);
    // How each order ended: the first send to the kitchen, else the cancel and who did it.
    const ends = await this.db
      .selectFrom('order_events')
      .select(['order_id', 'type', 'revision', 'device_id', 'seq'])
      .where('order_id', 'in', ids)
      .where('type', 'in', ['OrderSubmitted', 'OrderCancelled'])
      .orderBy('seq')
      .execute();
    const endOf = new Map<string, { type: string; revision: number; deviceId: string }>();
    for (const e of ends) {
      const seen = endOf.get(e.order_id);
      // A send wins over a later cancel: the order did reach the kitchen as staff sent it.
      if (seen === undefined || (seen.type === 'OrderCancelled' && e.type === 'OrderSubmitted'))
        endOf.set(e.order_id, { type: e.type, revision: e.revision, deviceId: e.device_id });
    }
    const revisions = await this.db
      .selectFrom('order_revisions')
      .select(['order_id', 'revision', 'device_id', 'snapshot'])
      .where('order_id', 'in', ids)
      .orderBy('revision')
      .execute();
    const byOrder = new Map<string, typeof revisions>();
    for (const r of revisions) {
      const list = byOrder.get(r.order_id) ?? [];
      list.push(r);
      byOrder.set(r.order_id, list);
    }
    const out: AiReviewSource[] = [];
    for (const row of rows) {
      const list = byOrder.get(row.order_id) ?? [];
      const end = endOf.get(row.order_id);
      const agentDevice = `integration:${row.key_id}`;
      const sentAt = end?.type === 'OrderSubmitted' ? end.revision : undefined;
      // The agent's last word before staff sent it (the agent cannot change it after).
      const agentRev = list
        .filter((r) => r.device_id === agentDevice && (sentAt === undefined || r.revision < sentAt))
        .at(-1);
      const agentRow = agentRev ?? list[0];
      if (agentRow === undefined) continue;
      const agent = OrderSnapshotSchema.parse(agentRow.snapshot);
      let ending: AiReviewSource['end'];
      if (sentAt !== undefined) {
        const sentRow = list.find((r) => r.revision === sentAt);
        if (sentRow === undefined) continue;
        ending = { kind: 'SENT', sent: OrderSnapshotSchema.parse(sentRow.snapshot) };
      } else if (end?.type === 'OrderCancelled')
        ending = { kind: end.deviceId === agentDevice ? 'CANCELLED_BY_CALLER' : 'REJECTED' };
      else ending = { kind: 'WAITING' };
      out.push({
        orderId: row.order_id,
        externalOrderId: row.external_order_id,
        displayNumber: row.display_number,
        calledAt: row.created_at,
        hasTranscript: row.has_transcript,
        agent,
        end: ending,
      });
    }
    return out;
  }
}
