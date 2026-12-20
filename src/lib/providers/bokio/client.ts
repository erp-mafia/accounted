import { fetchInExecutionBudget } from '@/lib/http/execution-budget';
import { TokenBucketRateLimiter, connectionRateKey } from '../rate-limiter';
import { withRetry } from '../retry';
import { BOKIO_BASE_URL, BOKIO_RATE_LIMIT } from './config';
import { createLogger } from '@/lib/logger';
import { isTimeoutError } from '@/lib/http/fetch-with-timeout';
import { cleanProviderPayload } from '../provider-text';

const log = createLogger('bokio-client');

// Per attempt, sized for one record. The migration worker passes its own for
// whole register pages (MIGRATION_LIST_TIMEOUT_MS in provider-data-fetcher.ts).
const FETCH_TIMEOUT_MS = 15_000;

export class BokioApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly body?: string,
  ) {
    super(message);
    this.name = 'BokioApiError';
  }
}

export class BokioResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BokioResponseError';
  }
}

/**
 * Accept either the integration token itself or a copied Authorization value.
 * Only surrounding whitespace and one explicit Bearer scheme are removed:
 * internal token characters are left untouched.
 */
export function normalizeBokioAccessToken(accessToken: string): string {
  return accessToken.trim().replace(/^Bearer\s+/i, '').trim();
}

function bokioAuthorizationHeader(accessToken: string): string {
  return `Bearer ${normalizeBokioAccessToken(accessToken)}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function looksLikeBokioCompany(value: unknown): value is Record<string, unknown> {
  return (
    isPlainObject(value) &&
    (typeof value['id'] === 'string' ||
      typeof value['name'] === 'string' ||
      typeof value['organizationNumber'] === 'string')
  );
}

/**
 * Extract the company object from a company-information response body.
 * If the documented `companyInformation` envelope key is present, the company
 * must be inside it (a malformed envelope is rejected, never bypassed via
 * outer fields); otherwise the flat object the live API returns is accepted.
 * Either way the object must carry an identifying field, so `{}` or an
 * unrelated JSON object is rejected. Returns null when no company is found.
 */
export function unwrapBokioCompanyInformation(
  body: unknown,
): Record<string, unknown> | null {
  if (!isPlainObject(body)) return null;

  if ('companyInformation' in body) {
    const wrapped = body['companyInformation'];
    return looksLikeBokioCompany(wrapped) ? wrapped : null;
  }

  return looksLikeBokioCompany(body) ? body : null;
}

/**
 * True when Bokio answered 403 because the company's price plan does not
 * include API access (docs.bokio.se/docs/price-plan-requirements): private
 * integrations are included in Plus, Premium and Business but not in Basic,
 * and an expired plan answers the same way. The token itself can be fine, so
 * this must never be reported as "check what you pasted".
 *
 * The documented body is `{"error":"price_plan_feature_required", ...}`, but
 * Bokio's generic apiError schema names that field `code`. Matching the string
 * in the raw body covers both shapes; other 403s (missing scope, membership)
 * carry a different body and stay ordinary authentication refusals.
 */
export function isBokioPricePlanError(error: unknown): boolean {
  return (
    error instanceof BokioApiError &&
    error.statusCode === 403 &&
    /price_plan_feature_required/i.test(error.body ?? '')
  );
}

const BOKIO_ERROR_CODE_SHAPE = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * The machine-readable code from a Bokio error body (`error` or `code`), or
 * null. Only an identifier-shaped value is returned, never the message,
 * details or anything else from the body, so the result is safe to log.
 */
export function bokioErrorCode(body: string | undefined): string | null {
  if (!body) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Not JSON: no code. The caller still has the HTTP status.
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  for (const key of ['error', 'code']) {
    const value = parsed[key];
    if (typeof value === 'string' && BOKIO_ERROR_CODE_SHAPE.test(value)) return value;
  }
  return null;
}

function isRetryableError(error: unknown): boolean {
  if (isTimeoutError(error)) return true;
  if (error instanceof BokioApiError) {
    if (error.statusCode === 401 || error.statusCode === 403 || error.statusCode === 404) {
      return false;
    }
    return error.statusCode === 429 || error.statusCode >= 500;
  }
  return false;
}

interface BokioPaginatedResponse<T> {
  items?: T[];
  data?: T[];    // Some Bokio endpoints use 'data' instead of 'items'
  totalItems: number;
  totalPages: number;
  currentPage: number;
}

export class BokioClient {
  private readonly rateLimiter: TokenBucketRateLimiter;
  private readonly baseUrl: string;

  constructor(baseUrl?: string) {
    this.baseUrl = baseUrl ?? BOKIO_BASE_URL;
    this.rateLimiter = new TokenBucketRateLimiter(BOKIO_RATE_LIMIT, 'ratelimit:bokio');
  }

  async get<T>(accessToken: string, path: string, options: { timeoutMs?: number } = {}): Promise<T> {
    return withRetry(
      async () => {
        await this.rateLimiter.acquire(connectionRateKey(accessToken));
        const url = `${this.baseUrl}${path}`;
        const response = await fetchInExecutionBudget(url, {
          headers: {
            Authorization: bokioAuthorizationHeader(accessToken),
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(options.timeoutMs ?? FETCH_TIMEOUT_MS),
        });

        if (!response.ok) {
          const body = await response.text().catch(() => '');
          throw new BokioApiError(
            `Bokio API error: ${response.status} ${response.statusText}`,
            response.status,
            body,
          );
        }

        return cleanProviderPayload(await response.json()) as T;
      },
      {
        maxAttempts: 3,
        initialDelayMs: 1000,
        shouldRetry: isRetryableError,
      },
    );
  }

  /**
   * Fetch a paginated list endpoint.
   * Bokio returns `{ items: [...], totalItems, totalPages, currentPage }`.
   * Some endpoints may use `data` instead of `items`.
   */
  async getPage<T>(
    accessToken: string,
    companyId: string,
    relativePath: string,
    options?: {
      page?: number;
      pageSize?: number;
      query?: string;
      timeoutMs?: number;
    },
  ): Promise<{ items: T[]; page: number; totalPages: number; totalCount: number }> {
    const params = new URLSearchParams();
    params.set('page', String(options?.page ?? 1));
    params.set('pageSize', String(options?.pageSize ?? 50));
    if (options?.query) {
      params.set('query', options.query);
    }

    const path = `/companies/${companyId}${relativePath}?${params.toString()}`;
    const response = await this.get<BokioPaginatedResponse<T>>(accessToken, path, { timeoutMs: options?.timeoutMs });

    // Bokio uses 'items' for most endpoints but 'data' for some (e.g., credit notes)
    const items = Array.isArray(response.items)
      ? response.items
      : Array.isArray(response.data)
        ? response.data
        : [];

    const result = {
      items,
      page: response.currentPage ?? (options?.page ?? 1),
      totalPages: response.totalPages ?? 1,
      totalCount: response.totalItems ?? 0,
    };

    log.info(
      `getPage ${relativePath} page=${result.page}/${result.totalPages}: ` +
      `${result.items.length} items (totalCount=${result.totalCount})` +
      (result.items.length === 0 && result.totalCount > 0
        ? `; WARNING: 0 items despite totalCount=${result.totalCount}, raw keys: ${Object.keys(response).join(', ')}`
        : ''),
    );

    // Extra diagnostic: if no items found and response has unexpected keys, log them
    if (result.items.length === 0) {
      const rawObj = response as unknown as Record<string, unknown>;
      const keys = Object.keys(rawObj).filter(k => !['totalItems', 'totalPages', 'currentPage', 'items', 'data'].includes(k));
      if (keys.length > 0) {
        log.warn(
          `Unexpected response keys for ${relativePath}: ${keys.join(', ')}. ` +
          `Values: ${keys.map(k => `${k}=${typeof rawObj[k] === 'object' ? JSON.stringify(rawObj[k]).slice(0, 200) : rawObj[k]}`).join(', ')}`,
        );
      }
    }

    return result;
  }

  /**
   * Fetch a non-paginated list endpoint (e.g. chart-of-accounts).
   * Returns the full `data` array.
   */
  async getAll<T>(
    accessToken: string,
    companyId: string,
    relativePath: string,
  ): Promise<T[]> {
    const path = `/companies/${companyId}${relativePath}`;
    const response = await this.get<T[] | { items: T[] }>(accessToken, path);
    // Bokio returns a raw array for some endpoints (e.g. chart-of-accounts)
    if (Array.isArray(response)) {
      return response;
    }
    return Array.isArray(response.items) ? response.items : [];
  }

  /**
   * Fetch a single resource detail.
   * Bokio returns the object directly (no wrapper).
   */
  async getDetail<T>(
    accessToken: string,
    companyId: string,
    relativePath: string,
  ): Promise<T> {
    const path = `/companies/${companyId}${relativePath}`;
    return this.get<T>(accessToken, path);
  }

  /**
   * Download a binary resource (e.g. an uploaded receipt) as raw bytes.
   * Bokio serves `/uploads/{id}/download` as application/octet-stream, so the
   * declared content type must come from the upload's own `contentType`, not
   * the response header. Same rate-limit + retry envelope as get().
   */
  async getBytes(
    accessToken: string,
    companyId: string,
    relativePath: string,
  ): Promise<{ bytes: ArrayBuffer; contentType: string | null }> {
    return withRetry(
      async () => {
        await this.rateLimiter.acquire(connectionRateKey(accessToken));
        const url = `${this.baseUrl}/companies/${companyId}${relativePath}`;
        const response = await fetchInExecutionBudget(url, {
          headers: { Authorization: bokioAuthorizationHeader(accessToken) },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });

        if (!response.ok) {
          const body = await response.text().catch(() => '');
          throw new BokioApiError(
            `Bokio API error: ${response.status} ${response.statusText}`,
            response.status,
            body,
          );
        }

        return {
          bytes: await response.arrayBuffer(),
          contentType: response.headers.get('content-type'),
        };
      },
      {
        maxAttempts: 3,
        initialDelayMs: 1000,
        shouldRetry: isRetryableError,
      },
    );
  }

  /**
   * Probe one company via the documented v1 company-information endpoint.
   *
   * Bokio's published v1 spec wraps the body as `{ companyInformation: {...} }`,
   * but the live api.bokio.se/v1 returns the company object flat
   * (`{ id, name, organizationNumber, companyType, address, ... }`). Both are
   * accepted: a valid token must never be reported as a failure because the
   * spec and the deployed API disagree on the envelope.
   */
  async getCompany<T>(
    accessToken: string,
    companyId: string,
  ): Promise<T | null> {
    try {
      const normalizedCompanyId = companyId.trim();
      const response = await this.get<unknown>(
        accessToken,
        `/companies/${encodeURIComponent(normalizedCompanyId)}/company-information`,
      );

      const company = unwrapBokioCompanyInformation(response);
      if (company == null) {
        throw new BokioResponseError(
          'Bokio company-information response contains no company object',
        );
      }

      return company as T;
    } catch (err) {
      if (err instanceof BokioApiError && err.statusCode === 404) {
        return null;
      }
      throw err;
    }
  }
}
