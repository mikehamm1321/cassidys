import { createHash } from 'node:crypto';
import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import {
  AI_REVIEW_MAX_DAYS,
  AI_REVIEW_MAX_ROWS,
  AiOrderReviewQuerySchema,
  AiTranscriptSettingsSchema,
  AiTranscriptSubmitSchema,
  type AiOrderReviewDetail,
  type AiOrderReviewList,
  type AiOrderReviewRow,
  type AiTranscriptReceipt,
  type AiTranscriptSettings,
} from '@cassidys/contracts';
import {
  AiOrderRequestStore,
  AiTranscriptCallerGoneError,
  AiTranscriptOwnerOnlyError,
  AiTranscriptStore,
  type AiReviewSource,
} from '@cassidys/database';
import { compareAiOrder, redactTranscript, reviewLines } from '@cassidys/domain';
import { requireIntegration, requireStaff } from '../auth/plugin';
import { ApiError, parseWith } from '../errors';

/**
 * M7-T11: AI call transcripts and the review of AI orders.
 *
 * The phone agent sends a call's transcript once the call ended; the hub keeps it only when
 * the owner switched transcripts on (off by default: recording calls needs the owner's
 * consent decision), and only after removing card, bank and ID numbers, phone numbers,
 * emails and street addresses (packages/domain ai/redaction). The text as sent is never
 * stored, logged or sent back, not even in an error: these routes parse their own JSON so a
 * malformed body is refused without quoting it.
 *
 * Managers (REPORTS_VIEW) see AI orders with what staff changed before sending them, and one
 * order's redacted transcript; each transcript read is on the audit log. The switch and the
 * retention are a privacy setting (CUSTOMER_PRIVACY: the owner and managers); switching it on
 * or keeping transcripts longer is for the owner's role alone.
 */
const agentAuth = { mode: 'integration', scope: 'ai-orders' } as const;
const DAY_MS = 86_400_000;
const SWEEP_EVERY_MS = 86_400_000;
const SWEEP_FIRST_MS = 90_000;
/** Room for the largest transcript in JSON; anything bigger is refused before it is read. */
const BODY_LIMIT = 256 * 1024;

const ParamsSchema = z.object({ orderId: z.uuid() }).strict();

export const aiTranscriptRoutes: FastifyPluginCallback = (app, _opts, done) => {
  // Own JSON parser for this plugin's routes: the default one's error quotes the body.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string', bodyLimit: BODY_LIMIT },
    (_request, body, parsed) => {
      try {
        parsed(null, JSON.parse(body as string) as unknown);
      } catch {
        parsed(new ApiError(400, 'BODY_NOT_JSON', 'The body is not valid JSON'), undefined);
      }
    },
  );

  const database = () => {
    if (app.db === undefined)
      throw new ApiError(503, 'AI_TRANSCRIPTS_UNAVAILABLE', 'Transcripts need the hub database', {
        retryable: true,
      });
    return app.db;
  };
  const store = () => new AiTranscriptStore(database());

  app.post(
    '/integrations/ai-orders/:orderId/transcript',
    { config: { auth: agentAuth }, bodyLimit: BODY_LIMIT },
    async (request, reply) => {
      const who = requireIntegration(request);
      const transcripts = store();
      const settings = await transcripts.settings(app.locationId);
      if (!settings.enabled)
        throw new ApiError(
          403,
          'AI_TRANSCRIPTS_OFF',
          'This shop does not keep call transcripts; do not send them',
        );
      const { orderId } = parseWith(ParamsSchema, request.params, 'params');
      // Only this key's own AI order: never another agent's, a web order or a counter order.
      // Nor one whose caller's details were cleared (erasure, the caller sweep): that took
      // its transcript, and a late post must not bring it back. The store checks again
      // under a lock, for a clearing that lands between this read and the write.
      const saved = await new AiOrderRequestStore(database()).byOrderId(app.locationId, orderId);
      if (saved?.keyId !== who.keyId || (saved.callerName === null && saved.callerPhone === null))
        throw ApiError.notFound('AI order');
      const body = parseWith(AiTranscriptSubmitSchema, request.body, 'body');

      const redacted = redactTranscript(body.lines.map((l) => l.text));
      const lines = body.lines.map((l, i) => ({
        speaker: l.speaker,
        text: redacted.lines[i] ?? '',
      }));
      // A hash of the redacted lines only: one of the original would let someone check a
      // guessed card number against it.
      const contentHash = createHash('sha256').update(JSON.stringify(lines)).digest('hex');
      let stored: Awaited<ReturnType<AiTranscriptStore['store']>>;
      try {
        stored = await transcripts.store(
          app.locationId,
          { orderId, lines, contentHash, removed: redacted.counts },
          app.clock.now(),
          settings.retentionDays,
        );
      } catch (error) {
        if (error instanceof AiTranscriptCallerGoneError) throw ApiError.notFound('AI order');
        throw error;
      }
      const { created, row } = stored;
      if (!created && row.contentHash !== contentHash)
        throw new ApiError(
          409,
          'AI_TRANSCRIPT_EXISTS',
          'This order already has a different transcript; the first one is kept',
        );
      const receipt: AiTranscriptReceipt = {
        orderId,
        storedAt: row.storedAt.toISOString(),
        deleteAfter: row.deleteAfter.toISOString(),
        lineCount: row.lines.length,
        removed: redacted.counts,
      };
      return reply.status(created ? 201 : 200).send(receipt);
    },
  );

  app.get(
    '/ai-transcripts/settings',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (): Promise<AiTranscriptSettings> => store().settings(app.locationId),
  );

  app.put(
    '/ai-transcripts/settings',
    { config: { auth: { permission: 'CUSTOMER_PRIVACY' } } },
    async (request): Promise<AiTranscriptSettings> => {
      const staff = requireStaff(request);
      const body = parseWith(AiTranscriptSettingsSchema, request.body, 'body');
      // Keeping what callers say is the owner's decision (callers must be told, by law in
      // California): only the owner (the OWNER role, not a right the owner can hand to
      // another role) may switch it on or keep transcripts longer. Anyone with the privacy
      // right may switch it off or shorten the retention. Decided under the row lock.
      try {
        return await store().saveSettings(
          app.locationId,
          body,
          {
            auditId: app.idGen.next(),
            employeeId: staff.employee.id,
            deviceId: staff.deviceId,
            requestId: request.id,
          },
          app.clock.now(),
          { owner: staff.employee.roleId === 'OWNER' },
        );
      } catch (error) {
        if (error instanceof AiTranscriptOwnerOnlyError)
          throw new ApiError(
            403,
            'OWNER_ONLY',
            'Only the owner can switch call transcripts on or keep them longer',
          );
        throw error;
      }
    },
  );

  const reviewRow = (source: AiReviewSource) => {
    const comparison = compareAiOrder(source.agent, source.end);
    const counts: AiOrderReviewRow['discrepancyCounts'] = {};
    for (const d of comparison.discrepancies) counts[d.kind] = (counts[d.kind] ?? 0) + 1;
    const sent = source.end.kind === 'SENT' ? source.end.sent : undefined;
    const row: AiOrderReviewRow = {
      orderId: source.orderId,
      externalOrderId: source.externalOrderId,
      displayNumber: source.displayNumber,
      calledAt: source.calledAt.toISOString(),
      outcome: comparison.outcome,
      agentTotalCents: source.agent.quote.ok ? source.agent.quote.totalCents : null,
      sentTotalCents: sent?.quote.ok === true ? sent.quote.totalCents : null,
      discrepancyCounts: counts,
      hasTranscript: source.hasTranscript,
    };
    return { row, comparison, sent };
  };

  app.get(
    '/ai-orders/review',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request): Promise<AiOrderReviewList> => {
      const { from, to } = parseWith(AiOrderReviewQuerySchema, request.query, 'query');
      const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS;
      if (days < 0)
        throw ApiError.badRequest('REVIEW_RANGE_INVALID', 'The start date is after the end date');
      if (days >= AI_REVIEW_MAX_DAYS)
        throw ApiError.badRequest(
          'REVIEW_RANGE_INVALID',
          `Choose at most ${String(AI_REVIEW_MAX_DAYS)} days`,
        );
      const sources = await store().reviewSources(app.locationId, from, to, AI_REVIEW_MAX_ROWS + 1);
      const orders = sources.slice(0, AI_REVIEW_MAX_ROWS).map((s) => reviewRow(s).row);
      const count = (outcome: AiOrderReviewRow['outcome']) =>
        orders.filter((o) => o.outcome === outcome).length;
      return {
        from,
        to,
        counts: {
          acceptedUnchanged: count('ACCEPTED_UNCHANGED'),
          acceptedChanged: count('ACCEPTED_CHANGED'),
          rejected: count('REJECTED'),
          cancelledByCaller: count('CANCELLED_BY_CALLER'),
          waiting: count('WAITING'),
        },
        orders,
        truncated: sources.length > AI_REVIEW_MAX_ROWS,
      };
    },
  );

  app.get(
    '/ai-orders/:orderId/review',
    { config: { auth: { permission: 'REPORTS_VIEW' } } },
    async (request): Promise<AiOrderReviewDetail> => {
      const staff = requireStaff(request);
      const { orderId } = parseWith(ParamsSchema, request.params, 'params');
      const transcripts = store();
      const source = await transcripts.reviewSource(app.locationId, orderId);
      if (source === undefined) throw ApiError.notFound('AI order');
      const { row, comparison, sent } = reviewRow(source);
      const transcript = await transcripts.get(app.locationId, orderId);
      const settings = await transcripts.settings(app.locationId);
      if (transcript !== undefined)
        // Reading a call transcript is on the audit log: who, when, which order.
        await database()
          .insertInto('audit_logs')
          .values({
            id: app.idGen.next(),
            location_id: app.locationId,
            occurred_at: app.clock.now(),
            actor_employee_id: staff.employee.id,
            device_id: staff.deviceId,
            action: 'AI_TRANSCRIPT_READ',
            target_type: 'order',
            target_id: orderId,
            reason: null,
            details: JSON.stringify({ externalOrderId: source.externalOrderId }),
            request_id: request.id,
          })
          .execute();
      return {
        order: row,
        agentLines: reviewLines(source.agent),
        sentLines: sent === undefined ? null : reviewLines(sent),
        agentOrderType: source.agent.fulfillment.type,
        sentOrderType: sent?.fulfillment.type ?? null,
        discrepancies: comparison.discrepancies,
        transcript:
          transcript === undefined
            ? null
            : {
                storedAt: transcript.storedAt.toISOString(),
                // A shortened retention applies to transcripts already kept (the sweep).
                deleteAfter: new Date(
                  Math.min(
                    transcript.deleteAfter.getTime(),
                    transcript.storedAt.getTime() + settings.retentionDays * DAY_MS,
                  ),
                ).toISOString(),
                lines: transcript.lines,
                removed: {
                  CARD: transcript.removed['CARD'] ?? 0,
                  PHONE: transcript.removed['PHONE'] ?? 0,
                  EMAIL: transcript.removed['EMAIL'] ?? 0,
                  ADDRESS: transcript.removed['ADDRESS'] ?? 0,
                  NUMBER: transcript.removed['NUMBER'] ?? 0,
                },
              },
      };
    },
  );

  // Retention sweep: shortly after start, then daily. Idempotent, so two hub processes
  // sweeping is harmless. Off in tests (they call the store's sweep with a fake clock).
  const sweepDb = app.db;
  if (sweepDb !== undefined && app.config.NODE_ENV !== 'test') {
    let timer: NodeJS.Timeout | undefined;
    const sweep = () => {
      new AiTranscriptStore(sweepDb)
        .sweep(app.clock.now())
        .then((deleted) => {
          app.log.info({ deleted }, 'AI transcript retention sweep');
        })
        .catch((error: unknown) => {
          app.log.error({ err: error }, 'AI transcript retention sweep failed');
        });
    };
    app.addHook('onReady', (ready) => {
      timer = setTimeout(function again() {
        sweep();
        timer = setTimeout(again, SWEEP_EVERY_MS).unref();
      }, SWEEP_FIRST_MS).unref();
      ready();
    });
    app.addHook('onClose', (_instance, closed) => {
      if (timer !== undefined) clearTimeout(timer);
      closed();
    });
  }
  done();
};
