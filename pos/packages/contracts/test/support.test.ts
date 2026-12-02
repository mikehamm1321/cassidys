import { describe, expect, it } from 'vitest';
import {
  CLIENT_ERROR_BATCH_MAX,
  CLIENT_ERROR_MESSAGE_MAX,
  ClientErrorBatchSchema,
  ClientErrorReportSchema,
  ScreenCheckInSchema,
  SupportIncidentActionSchema,
  SupportIncidentListQuerySchema,
} from '../src';

const report = {
  app: 'POS',
  appVersion: '0.0.1',
  kind: 'CRASH',
  message: "Cannot read properties of undefined (reading 'lines')",
  occurredAt: '2026-11-16T18:30:00-08:00',
};

describe('support contracts (S0)', () => {
  it('accepts a crash report and counts it once by default', () => {
    expect(ClientErrorReportSchema.parse(report).count).toBe(1);
  });

  it('refuses anything a screen has no business sending', () => {
    // Order contents, typed text and URLs never travel in a report: unknown fields are refused.
    for (const extra of [{ url: 'http://hub/pos/orders/1' }, { order: {} }, { customer: 'Dana' }])
      expect(ClientErrorReportSchema.safeParse({ ...report, ...extra }).success).toBe(false);
  });

  it('names a screen in short plain words, never a path', () => {
    expect(ClientErrorReportSchema.safeParse({ ...report, screen: 'order' }).success).toBe(true);
    for (const screen of ['/pos/orders/123', 'Order Screen', 'order?id=1'])
      expect(ClientErrorReportSchema.safeParse({ ...report, screen }).success).toBe(false);
  });

  it('holds the sender to the size limits', () => {
    const long = 'x'.repeat(CLIENT_ERROR_MESSAGE_MAX + 1);
    expect(ClientErrorReportSchema.safeParse({ ...report, message: long }).success).toBe(false);
    const many = Array.from({ length: CLIENT_ERROR_BATCH_MAX + 1 }, () => report);
    expect(ClientErrorBatchSchema.safeParse({ reports: many }).success).toBe(false);
    expect(ClientErrorBatchSchema.safeParse({ reports: [] }).success).toBe(false);
  });

  it('takes a freeze with how long the page did not respond', () => {
    const freeze = { ...report, kind: 'FREEZE', message: '', frozenMs: 12_000 };
    expect(ClientErrorReportSchema.safeParse(freeze).success).toBe(true);
    expect(ClientErrorReportSchema.safeParse({ ...freeze, frozenMs: 0 }).success).toBe(false);
  });

  it('a check-in is not a closing one unless it says so', () => {
    expect(ScreenCheckInSchema.parse({ app: 'KDS', appVersion: '0.0.1' }).closing).toBe(false);
    expect(ScreenCheckInSchema.safeParse({ app: 'WEBSITE', appVersion: '1' }).success).toBe(false);
  });

  it('lists open incidents by default and bounds a note', () => {
    expect(SupportIncidentListQuerySchema.parse({}).status).toBe('open');
    expect(SupportIncidentActionSchema.safeParse({ note: 'x'.repeat(301) }).success).toBe(false);
    expect(SupportIncidentActionSchema.safeParse({ note: 'reloaded', by: 'me' }).success).toBe(
      false,
    );
  });
});
