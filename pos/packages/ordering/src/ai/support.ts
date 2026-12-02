import { createHash } from 'node:crypto';
import type { ZodType } from 'zod';

/** An error the AI routes answer on purpose, in the hub's error body shape (apps/api errors.ts). */
export class AiRelayError extends Error {
  readonly retryable: boolean;
  readonly details: unknown;
  readonly path: string | undefined;
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    options: { retryable?: boolean; details?: unknown; path?: string } = {},
  ) {
    super(message);
    this.retryable = options.retryable ?? false;
    this.details = options.details;
    this.path = options.path;
  }
}

/**
 * Validate as the hub's `parseWith` does: 400 VALIDATION_FAILED "Invalid <where>", with
 * every issue as { path, message, code } and `path` naming the part of the request.
 */
export function parseWith<T>(schema: ZodType<T>, value: unknown, where: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.map((i) => ({
    path: i.path.map(String).join('.'),
    message: i.message,
    code: i.code,
  }));
  throw new AiRelayError(400, 'VALIDATION_FAILED', `Invalid ${where}`, {
    details: { issues },
    path: where,
  });
}

/** Deterministic JSON (keys sorted at every level), as the hub's idempotency hash uses. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort())
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

/**
 * The hub's menu checksum (`menuChecksum`, packages/database/src/menu/store.ts), copied
 * because the service never depends on the hub's code: sha256 of the document with its keys
 * sorted. It is part of the menu schema's ETag, so the relay and the hub give one tag for
 * one published menu.
 */
export function menuChecksum(document: unknown): string {
  return createHash('sha256').update(canonical(document)).digest('hex');
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** If-None-Match: `*`, or a comma list of tags, weak or strong (the hub's `matchesEtag`). */
export function matchesEtag(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const tags = (Array.isArray(header) ? header.join(',') : header)
    .split(',')
    .map((tag) => tag.trim().replace(/^W\//, ''));
  return tags.includes('*') || tags.includes(etag);
}

/**
 * The relay's id for one try of one AI order: the same (key, externalOrderId, try) always
 * names the same order, so two copies of one create can only ever store one, and a hub that
 * already made an order under this id never makes a second. UUID version 8 layout.
 */
export function aiRelayOrderId(keyId: string, externalOrderId: string, attempt: number): string {
  const h = createHash('sha256')
    .update(`ai-relay-order:${keyId}:${externalOrderId}:${String(attempt)}`)
    .digest('hex');
  const variant = ((parseInt(h.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * A sliding one-minute window per key (the hub's MinuteLimiter, copied). In memory: with
 * several service instances each counts its own share, so the limit is per instance.
 */
export class MinuteLimiter {
  private readonly hits = new Map<string, number[]>();
  private sweptAt = 0;

  constructor(
    private readonly perMinute: number,
    private readonly now: () => number,
  ) {}

  /** Count one request for `key`; when over the limit, how long until one is allowed. */
  take(key: string): { ok: true } | { ok: false; retryAfterSeconds: number } {
    const blocked = this.blocked(key);
    if (blocked !== undefined) return { ok: false, retryAfterSeconds: blocked };
    this.add(key);
    return { ok: true };
  }

  /** Seconds until `key` may try again, or undefined when it has room. Counts nothing. */
  blocked(key: string): number | undefined {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((at) => at > t - 60_000);
    this.hits.set(key, recent);
    if (recent.length < this.perMinute) return undefined;
    const oldest = recent[0] ?? t;
    return Math.max(1, Math.ceil((oldest + 60_000 - t) / 1000));
  }

  /** Count one for `key`. */
  add(key: string): void {
    const t = this.now();
    if (this.hits.size > 2_000 && t - this.sweptAt > 10_000) {
      this.sweptAt = t;
      for (const [k, v] of this.hits) if (v.every((at) => at <= t - 60_000)) this.hits.delete(k);
    }
    this.hits.set(key, [...(this.hits.get(key) ?? []).filter((at) => at > t - 60_000), t]);
  }
}
