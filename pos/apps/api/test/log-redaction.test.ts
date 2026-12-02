import { Writable } from 'node:stream';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { loggerOptions, safeErrorLog } from '../src/logging';

/**
 * M10-T02 security review (privacy, BLUEPRINT §14.3): what the hub writes to its log never
 * carries a customer's phone, email or address, nor a PIN or token, even nested two levels
 * down, and a database error's detail text (which quotes the clashing value) is dropped.
 * Uses the hub's own logger settings through Fastify, as the hub does.
 */
function capture(): { log: FastifyBaseLogger; lines: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      chunks.push(chunk.toString());
      done();
    },
  });
  const options = loggerOptions(loadConfig({ NODE_ENV: 'production', LOCATION_ID: 'loc_test' }));
  if (typeof options !== 'object') throw new Error('logger options expected');
  const app = Fastify({ logger: { ...options, level: 'info', stream } });
  return { log: app.log, lines: () => chunks.join('') };
}

describe('log redaction (M10-T02)', () => {
  it('hides private fields one and two levels down', () => {
    const { log, lines } = capture();
    log.info(
      {
        customer: { phone: '+18315550100', email: 'dana@example.com' },
        order: { delivery: { address: '12 Main St', street: 'Main St' }, pin: '1234' },
        staff: { session: { token: 'abc123secret' } }, // fake value; secret-scan: allow
      },
      'saved',
    );
    const out = lines();
    for (const secret of [
      '5550100',
      'dana@example.com',
      '12 Main St',
      'Main St',
      '1234',
      'abc123secret',
    ])
      expect(out, secret).not.toContain(secret);
    expect(out).toContain('[redacted]');
  });

  it('drops the detail of a database error, keeping what is needed to debug it', () => {
    const { log, lines } = capture();
    const err = Object.assign(
      new Error('duplicate key value violates unique constraint "customer_contacts_value"'),
      {
        code: '23505',
        detail: 'Key (value)=(+18315550100) already exists.',
        constraint: 'customer_contacts_value',
        table: 'customer_contacts',
        where: 'SQL statement "INSERT ... +18315550100"',
      },
    );
    log.error({ err }, 'unhandled error');
    const out = lines();
    expect(out).not.toContain('5550100');
    expect(out).toContain('23505');
    expect(out).toContain('customer_contacts_value');
    expect(safeErrorLog(err)).not.toHaveProperty('detail');
  });

  it('hides private fields at the top, three levels down, and under common variant names', () => {
    const { log, lines } = capture();
    log.info({ phone: '+18315550101' }, 'top');
    log.info({ a: { b: { c: { phone: '+18315550102' } } } }, 'deep');
    log.info(
      { call: { callerPhone: '+18315550103', caller_phone: '+18315550104', callerName: 'Dana Q' } },
      'variants',
    );
    log.info({ session: { accessToken: 'tok-secret-1', pinCode: '4321' } }, 'variants 2'); // fake; secret-scan: allow
    const out = lines();
    for (const secret of [
      '5550101',
      '5550102',
      '5550103',
      '5550104',
      'Dana Q',
      'tok-secret-1',
      '4321',
    ])
      expect(out, secret).not.toContain(secret);
  });

  it('removes values a database error quotes in its message, also under `error`', () => {
    const { log, lines } = capture();
    const err = Object.assign(new Error('invalid input syntax for type uuid: "+18315550105"'), {
      code: '22P02',
    });
    log.error({ err }, 'bad id');
    const out = lines();
    expect(out).not.toContain('5550105');
    expect(out).toContain('invalid input syntax for type uuid');
    expect(out).toContain('22P02');
    // Logged under `error` instead of `err`: cleaned the same way, message kept.
    const other = capture();
    const clash = Object.assign(new Error('duplicate key value violates unique constraint "x"'), {
      code: '23505',
      detail: 'Key (value)=(+18315550107) already exists.',
    });
    other.log.error({ error: clash }, 'clash');
    expect(other.lines()).not.toContain('5550107');
    expect(other.lines()).toContain('duplicate key value');
  });

  it('keeps the cause and inner errors that explain a failure, cleaned the same way', () => {
    const { log, lines } = capture();
    const inner = Object.assign(new Error('getaddrinfo ENOTFOUND api.stripe.com'), {
      code: 'ENOTFOUND',
    });
    const fetchFailed = new Error('fetch failed', { cause: inner });
    const db = Object.assign(new Error('duplicate key value violates unique constraint "x"'), {
      code: '23505',
      detail: 'Key (value)=(+18315550106) already exists.',
    });
    log.error({ err: new AggregateError([fetchFailed, db], 'two things failed') }, 'agg');
    const out = lines();
    expect(out).toContain('ENOTFOUND');
    expect(out).toContain('23505');
    expect(out).not.toContain('5550106');
  });
});
