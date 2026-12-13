import { fetchInExecutionBudget } from '@/lib/http/execution-budget';
import { TokenBucketRateLimiter, connectionRateKey } from '../rate-limiter';
import { withRetry } from '../retry';
import { BL_BASE_URL, BL_BATCH_PAGE_SIZE, BL_RATE_LIMIT } from './config';
import { isTimeoutError } from '@/lib/http/fetch-with-timeout';
import { cleanProviderPayload } from '../provider-text';

// Per attempt, sized for one record. The migration worker passes its own for
// whole register pages (MIGRATION_LIST_TIMEOUT_MS in provider-data-fetcher.ts).
const FETCH_TIMEOUT_MS = 15_000;
// The SIE export renders a whole fiscal year server-side (megabytes for an
// active company): give it more room than ordinary CRUD reads.
const SIE_FETCH_TIMEOUT_MS = 60_000;

export class BjornLundenApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly body?: string,
  ) {
    super(message);
    this.name = 'BjornLundenApiError';
  }
}

/**
 * True when BL stopped the call on its own side: it holds no scope for our
 * service provider on this key. Two answers say so:
 *
 * - 403 "Calls to details:READ is out of allowed scope for service provider
 *   Arcim". Seen 2026-09-05 for a company that had not activated the
 *   integration, and 2026-12-11 for pasted keys minutes after Lundify's
 *   activation had sent the same person back to us.
 * - 500 `Cannot invoke "blaapi.local.domain.ServiceScope.getServiceName()"
 *   because "scope" is null`. Seen 2026-12-07 to 2026-12-12 for the keys
 *   Lundify's activation itself handed back, and for pasted ones.
 *
 * Neither says that the key is mistyped, so neither may be reported as "check
 * what you pasted". Why BL holds no scope right after an activation is not
 * known.
 *
 * An UNKNOWN key is a different signal: BL fails to bind the company database
 * and answers 500. That body is not stable (observed both a null
 * ServiceInfo.getCurrentUser() message and a Spring BeanCreationException for
 * databaseConnector), so callers key the unknown-key verdict on the status
 * alone, after this check.
 */
export function isBjornLundenScopeError(error: unknown): boolean {
  if (!(error instanceof BjornLundenApiError)) return false;
  if (error.statusCode === 403) return /out of allowed scope/i.test(error.body ?? '');
  return (
    error.statusCode === 500 &&
    /\bServiceScope\b.*"scope" is null/.test(bjornLundenErrorSummary(error.body).blMessage ?? '')
  );
}

const BL_LOG_TEXT_MAX = 160;
// A status word or reason phrase (FORBIDDEN, Internal Server Error): letters
// only, so no key, GUID or number rides along in it.
const BL_STATUS_WORD = /^[A-Za-z_ ]{1,40}$/;
const GUID_SHAPE = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/gi;
// A long run with a digit in it is a token or a key, never a word of BL's
// sentence; a Java class name such as BeanCreationException stays readable.
const OPAQUE_RUN = /[A-Za-z0-9_\-+/=]{24,}/g;

function blErrorRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * BL's own words in an error answer, cut down for a log line: its status word
 * (`FORBIDDEN`, `INTERNAL_SERVER_ERROR`) and its message. BL answers errors as
 * a serialized Spring ResponseEntity, `{"headers":{},"body":{"status",
 * "message",...},"statusCode","statusCodeValue"}`, so both are read from
 * `body` first and the top level second; a body that is text (not JSON, a
 * JSON string, or a `body` that is a string) is the message itself. Never the
 * raw body, which carries a headers object: the message loses every `secret`
 * passed (the key and the token the call sent) and anything shaped like a
 * GUID or a token, and is cut at a word boundary within 160 characters, so
 * the logger's personnummer redaction still sees whole numbers.
 */
export function bjornLundenErrorSummary(
  body: string | undefined,
  secrets: ReadonlyArray<string | null | undefined> = [],
): { blStatus: string | null; blMessage: string | null } {
  if (!body?.trim()) return { blStatus: null, blMessage: null };
  let parsed: unknown = body;
  try {
    parsed = JSON.parse(body);
  } catch {
    // Not JSON (a gateway's HTML or plain text): its text is the message.
  }
  const text = (value: unknown): string | null =>
    typeof value === 'string' && value.trim() ? value.trim() : null;
  const top = blErrorRecord(parsed);
  const inner = blErrorRecord(top?.body);
  const pick = (key: string): string | null => text(inner?.[key]) ?? text(top?.[key]);
  const status = pick('status') ?? pick('statusCode') ?? pick('error');
  // Every secret, however short, longest first: a key inside a longer one
  // must not leave the rest of the longer one readable.
  const keys = secrets
    .filter((secret): secret is string => !!secret?.trim())
    .sort((a, b) => b.length - a.length);
  let message = (top ? pick('message') ?? text(top.body) : text(parsed)) ?? '';
  for (const key of keys) message = message.split(key).join('[key]');
  message = message
    .replace(GUID_SHAPE, '[guid]')
    .replace(OPAQUE_RUN, (run) => (/\d/.test(run) ? '[token]' : run))
    .replace(/\s+/g, ' ')
    .trim();
  if (message.length > BL_LOG_TEXT_MAX) {
    const lastSpace = message.lastIndexOf(' ', BL_LOG_TEXT_MAX);
    message = message.slice(0, lastSpace > 0 ? lastSpace : BL_LOG_TEXT_MAX);
  }
  return {
    blStatus: status && BL_STATUS_WORD.test(status) && !keys.some((key) => status.includes(key))
      ? status
      : null,
    blMessage: message || null,
  };
}

function isRetryableError(error: unknown): boolean {
  if (isTimeoutError(error)) return true;
  if (error instanceof BjornLundenApiError) {
    if (error.statusCode === 401 || error.statusCode === 403 || error.statusCode === 404) {
      return false;
    }
    return error.statusCode === 429 || error.statusCode >= 500;
  }
  return false;
}

interface BLPaginatedResponse<T> {
  pageRequested: number;
  totalPages: number;
  totalRows: number;
  data: T[];
}

export interface BLFinancialYear {
  entityId: number;
  /** BL's period key, e.g. "202501" */
  id?: string;
  fromDate: string;
  toDate: string;
  open?: boolean;
}

export class BjornLundenClient {
  private readonly rateLimiter: TokenBucketRateLimiter;
  private readonly baseUrl: string;

  constructor(baseUrl?: string) {
    this.baseUrl = baseUrl ?? BL_BASE_URL;
    this.rateLimiter = new TokenBucketRateLimiter(BL_RATE_LIMIT, 'ratelimit:bjornlunden');
  }

  /**
   * @param options.timeoutMs Per-attempt timeout; default FETCH_TIMEOUT_MS.
   * @param options.retry Set to false to fail fast on the first error instead
   *   of retrying. Used by credential probes, where a bad User-Key answers
   *   HTTP 500 (a "retryable" status) and would otherwise burn the full retry
   *   budget with backoff before reporting the bad key.
   */
  async get<T>(
    accessToken: string,
    userKey: string,
    path: string,
    options?: { retry?: boolean; timeoutMs?: number },
  ): Promise<T> {
    return withRetry(
      async () => {
        await this.rateLimiter.acquire(connectionRateKey(userKey));
        const url = `${this.baseUrl}${path}`;
        const response = await fetchInExecutionBudget(url, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'User-Key': userKey,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(options?.timeoutMs ?? FETCH_TIMEOUT_MS),
        });

        if (!response.ok) {
          const body = await response.text().catch(() => '');
          throw new BjornLundenApiError(
            `Björn Lunden API error: ${response.status} ${response.statusText}`,
            response.status,
            body,
          );
        }

        return cleanProviderPayload(await response.json()) as T;
      },
      {
        maxAttempts: options?.retry === false ? 1 : 3,
        initialDelayMs: 1000,
        shouldRetry: isRetryableError,
      },
    );
  }

  async getPage<T>(
    accessToken: string,
    userKey: string,
    relativePath: string,
    options?: { page?: number; pageSize?: number; timeoutMs?: number },
  ): Promise<{ items: T[]; page: number; totalPages: number; totalCount: number }> {
    // Sandbox-verified: the batch endpoints honor `page` and `rows`. The
    // response envelope echoes `pageRequested`, but a `pageRequested` REQUEST
    // param is silently ignored (as is `rowsRequested`): sending those would
    // re-fetch page 1 forever.
    const params = new URLSearchParams();
    params.set('page', String(options?.page ?? 1));
    params.set('rows', String(options?.pageSize ?? BL_BATCH_PAGE_SIZE));

    const path = `${relativePath}?${params.toString()}`;
    const response = await this.get<BLPaginatedResponse<T> | T[]>(accessToken, userKey, path, { timeoutMs: options?.timeoutMs });

    // The register endpoints (/customer, /supplier) ignore paging and answer
    // the whole register as one bare array. That is the one and only page.
    // Read as an envelope it has no `data`, which looked like an empty
    // register: every Björn Lundén migration before 2026-09-08 imported zero
    // customers and zero suppliers that way and rebuilt both from invoice
    // stubs.
    if (Array.isArray(response)) {
      return { items: response, page: 1, totalPages: 1, totalCount: response.length };
    }

    return {
      items: Array.isArray(response.data) ? response.data : [],
      page: response.pageRequested ?? (options?.page ?? 1),
      totalPages: response.totalPages ?? 1,
      totalCount: response.totalRows ?? 0,
    };
  }

  async getAll<T>(accessToken: string, userKey: string, path: string): Promise<T[]> {
    const response = await this.get<T[] | BLPaginatedResponse<T>>(accessToken, userKey, path);
    if (Array.isArray(response)) {
      return response;
    }
    return Array.isArray(response.data) ? response.data : [];
  }

  /**
   * Fetch a binary resource with the same rate-limit/retry behavior as get().
   * Used for the SIE export, which BL serves as raw bytes
   * (Content-Type: text/vnd.sie-gruppen.si, typically CP437-encoded) despite
   * the swagger declaring a base64 string: callers must run the bytes
   * through detectEncoding()/decodeBuffer().
   */
  async getBytes(accessToken: string, userKey: string, path: string): Promise<ArrayBuffer> {
    return withRetry(
      async () => {
        await this.rateLimiter.acquire(connectionRateKey(userKey));
        const url = `${this.baseUrl}${path}`;
        const response = await fetchInExecutionBudget(url, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'User-Key': userKey,
          },
          signal: AbortSignal.timeout(SIE_FETCH_TIMEOUT_MS),
        });

        if (!response.ok) {
          const body = await response.text().catch(() => '');
          throw new BjornLundenApiError(
            `Björn Lunden API error: ${response.status} ${response.statusText}`,
            response.status,
            body,
          );
        }

        return response.arrayBuffer();
      },
      {
        maxAttempts: 3,
        initialDelayMs: 1000,
        shouldRetry: isRetryableError,
      },
    );
  }

  /** All financial years registered in BL for the company behind the User-Key. */
  async listFinancialYears(accessToken: string, userKey: string): Promise<BLFinancialYear[]> {
    return this.getAll<BLFinancialYear>(accessToken, userKey, '/financialyear');
  }

  async getDetail<T>(accessToken: string, userKey: string, path: string): Promise<T> {
    return this.get<T>(accessToken, userKey, path);
  }
}
