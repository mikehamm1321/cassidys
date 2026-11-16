import { MenuDocumentSchema, type MenuDocument } from '@cassidys/contracts';
import { authHeaders, signalSignedOut, staffToken } from './session';

/**
 * Typed client for the hub's menu endpoints (apps/api routes/admin-menu.ts and
 * routes/menu.ts). Every error response is the BLUEPRINT §11.1 envelope
 * `{ error: { code, message, details?, path?, retryable, requestId } }` and
 * surfaces here as an `ApiError` so the UI can branch on `status` and `code`.
 */

export interface ApiIssue {
  /** Dotted path into the document, e.g. `items.3.variants.1.priceCents`. */
  path: string;
  message: string;
}

export class ApiError extends Error {
  override readonly name = 'ApiError';
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly path?: string,
    readonly retryable = false,
  ) {
    super(message);
  }

  /** Issues from a 422 MENU_INVALID (or 400 VALIDATION_FAILED) response. */
  get issues(): ApiIssue[] {
    const details = this.details;
    if (typeof details !== 'object' || details === null || !('issues' in details)) return [];
    const list = details.issues;
    if (!Array.isArray(list)) return [];
    return list.flatMap((entry: unknown): ApiIssue[] => {
      if (typeof entry !== 'object' || entry === null) return [];
      const rec = entry as Record<string, unknown>;
      const path = typeof rec['path'] === 'string' ? rec['path'] : '';
      const message = typeof rec['message'] === 'string' ? rec['message'] : 'Invalid value';
      return [{ path, message }];
    });
  }
}

export interface DraftResponse {
  revision: number;
  updatedAt: string;
  updatedBy: string | null;
  document: MenuDocument;
}

export interface SaveDraftResponse {
  revision: number;
  updatedAt: string;
}

export interface PublishResponse {
  menuVersionId: string;
  version: number;
  checksum: string;
  publishedAt: string;
}

export interface MenuVersionSummary {
  menuVersionId: string;
  version: number;
  publishedAt: string;
  notes: string | null;
}

export interface PublishedMenuResponse {
  menuVersionId: string;
  version: number;
  publishedAt: string;
  checksum: string;
  document: MenuDocument;
}

export interface HealthResponse {
  locationId: string;
}

const ACCEPT_JSON = { accept: 'application/json' };
// Fastify rejects an empty body sent as application/json, so the type is set only with a body.
const SEND_JSON = { 'content-type': 'application/json' };

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function toApiError(response: Response, body: unknown): ApiError {
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const err = body.error;
    if (typeof err === 'object' && err !== null) {
      const rec = err as Record<string, unknown>;
      return new ApiError(
        response.status,
        typeof rec['code'] === 'string' ? rec['code'] : 'UNKNOWN',
        typeof rec['message'] === 'string' ? rec['message'] : response.statusText,
        rec['details'],
        typeof rec['path'] === 'string' ? rec['path'] : undefined,
        rec['retryable'] === true,
      );
    }
  }
  return new ApiError(response.status, 'UNKNOWN', `Request failed (${response.status})`);
}

export async function request<T>(
  method: string,
  url: string,
  init: { body?: string; headers?: Record<string, string> } = {},
): Promise<T> {
  let response: Response;
  const sentToken = staffToken();
  try {
    response = await fetch(url, {
      ...init,
      method,
      headers: {
        ...ACCEPT_JSON,
        ...(init.body === undefined ? {} : SEND_JSON),
        ...authHeaders(),
        ...init.headers,
      },
    });
  } catch (cause) {
    throw new ApiError(0, 'NETWORK', 'Cannot reach the hub. Check the network and try again.', {
      cause: String(cause),
    });
  }
  const body = await parseBody(response);
  if (!response.ok) {
    const error = toApiError(response, body);
    // A session that ended (timeout, sign-out elsewhere, revoked device) asks for the PIN: the
    // shell shows its timed-out dialog over the work, or the sign-in screen if nobody was in.
    // A late answer to a request sent before a new sign-in says nothing about the new one.
    if (
      response.status === 401 &&
      !url.startsWith('/v1/auth/pin') &&
      !url.startsWith('/v1/devices/register') &&
      sentToken === staffToken()
    ) {
      signalSignedOut(error.message);
    }
    throw error;
  }
  if (response.status === 204) return undefined as T;
  return body as T;
}

/**
 * The server stores drafts only after validating them, so a document that
 * fails to parse here means the editor and the hub disagree on the schema.
 */
function parseDocument(raw: unknown, what: string): MenuDocument {
  const parsed = MenuDocumentSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const first = parsed.error.issues[0];
  throw new ApiError(
    0,
    'SCHEMA_MISMATCH',
    `The ${what} on the hub does not match this editor's menu format` +
      (first === undefined ? '' : ` (${first.path.map(String).join('.')}: ${first.message})`),
  );
}

export async function getDraft(): Promise<DraftResponse> {
  const raw = await request<DraftResponse>('GET', '/v1/admin/menu/draft');
  return { ...raw, document: parseDocument(raw.document, 'draft') };
}

export async function saveDraft(
  document: MenuDocument,
  expectedRevision: number | undefined,
): Promise<SaveDraftResponse> {
  return request<SaveDraftResponse>('PUT', '/v1/admin/menu/draft', {
    body: JSON.stringify(
      expectedRevision === undefined ? { document } : { document, expectedRevision },
    ),
  });
}

/**
 * Publish the draft at `expectedRevision`, the revision the manager reviewed. If someone saved
 * the draft since, the hub refuses with 409 DRAFT_CHANGED and publishes nothing.
 */
export async function publishMenu(
  notes: string,
  expectedRevision: number,
  idempotencyKey: string,
): Promise<PublishResponse> {
  // The shape of MenuPublishRequestSchema (@cassidys/contracts), which the hub checks strictly.
  const body: { expectedRevision: number; notes?: string } = {
    expectedRevision,
    ...(notes.trim() === '' ? {} : { notes: notes.trim() }),
  };
  return request<PublishResponse>('POST', '/v1/admin/menu/publish', {
    headers: { 'idempotency-key': idempotencyKey },
    body: JSON.stringify(body),
  });
}

export async function listVersions(): Promise<MenuVersionSummary[]> {
  const raw = await request<{ versions: MenuVersionSummary[] }>('GET', '/v1/admin/menu/versions');
  return raw.versions;
}

export async function getVersion(menuVersionId: string): Promise<PublishedMenuResponse> {
  const raw = await request<{
    id: string;
    version: number;
    publishedAt: string;
    checksum: string;
    document: unknown;
  }>('GET', `/v1/admin/menu/versions/${encodeURIComponent(menuVersionId)}`);
  return {
    menuVersionId: raw.id,
    version: raw.version,
    publishedAt: raw.publishedAt,
    checksum: raw.checksum,
    document: parseDocument(raw.document, `published version ${raw.version}`),
  };
}

/** The latest published menu, or `undefined` when nothing has been published yet (503 MENU_NOT_PUBLISHED). */
export async function getPublishedMenu(): Promise<PublishedMenuResponse | undefined> {
  try {
    const raw = await request<PublishedMenuResponse>('GET', '/v1/menu');
    return { ...raw, document: parseDocument(raw.document, 'published menu') };
  } catch (error) {
    if (error instanceof ApiError && error.code === 'MENU_NOT_PUBLISHED') return undefined;
    throw error;
  }
}

/** The hub's location id, used to start an empty menu; `undefined` when the hub is unreachable. */
export async function getLocationId(): Promise<string | undefined> {
  try {
    const health = await request<HealthResponse>('GET', '/v1/health');
    return typeof health.locationId === 'string' && health.locationId !== ''
      ? health.locationId
      : undefined;
  } catch {
    return undefined;
  }
}

/** One key per publish attempt; a retry of the same attempt reuses it (BLUEPRINT §11.1). */
export function newIdempotencyKey(): string {
  if (typeof crypto.randomUUID === 'function') return `publish-${crypto.randomUUID()}`;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `publish-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}
