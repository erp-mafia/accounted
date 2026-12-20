/**
 * Client-side load of one report payload, and the rule that keeps a report
 * view on the request its current parameters asked for.
 *
 * Every report view used to carry its own fetch effect, and most of them set
 * state from whichever response came back last. Switching räkenskapsår (or the
 * date range, the dimension, the per-datum date) while the previous request
 * was still in flight could then paint the older parameters' figures under
 * the newer picker. The views now share one hook (lib/hooks/use-report-data.ts)
 * and the logic it relies on lives here, where it is testable without a DOM:
 *
 *  - startReportRequest aborts through its cleanup and never settles once
 *    cancelled, so a superseded response is dropped;
 *  - viewReportData only reads a settled result tagged with the CURRENT
 *    request key, so a response can never surface under other parameters.
 *
 * Nothing is cached between requests: a report opens on fresh figures, as it
 * did before, and only the latest payload is held in memory.
 */

import { getErrorMessage } from '@/lib/errors/get-error-message'
import type { ReportDataStatusResult } from '@/lib/reports/data-status'

/** A finished request, tagged with the key it was requested under. */
export interface SettledReport<T> {
  key: string
  data: T | null
  error: string | null
  /** The route's data_status beside its data, when the route returns one. */
  dataStatus?: ReportDataStatusResult
}

/** What a report view renders from: data, error, or still loading. */
export interface ReportDataView<T> {
  data: T | null
  error: string | null
  loading: boolean
  /**
   * How far the figures can be trusted (lib/reports/data-status.ts), from the
   * same answer as `data`; absent when the route returns none.
   */
  dataStatus?: ReportDataStatusResult
}

/**
 * One key per request: the URL plus a counter that refetch() bumps, so asking
 * again for the same URL is a new request whose answer the old one cannot
 * stand in for.
 */
export function reportRequestKey(url: string, attempt: number): string {
  return `${attempt}:${url}`
}

/**
 * Fetches one report route and unwraps its `{ data }` envelope, with the
 * `data_status` beside it when the route returns one. An error envelope
 * becomes its user-facing message (getErrorMessage); a network or parse
 * failure becomes `fallbackError`, the view's own line. Never rejects.
 */
export async function fetchReportData<T>(
  url: string,
  fallbackError: string,
  signal?: AbortSignal,
): Promise<{ data: T | null; error: string | null; dataStatus?: ReportDataStatusResult }> {
  try {
    const res = await fetch(url, { signal })
    const body = await res.json()
    // `body.error` is the canonical envelope OBJECT: rendering it bare threw
    // "Objects are not valid as a React child" and blanked the report page.
    if (body?.error) return { data: null, error: getErrorMessage(body) }
    return {
      data: (body?.data ?? null) as T | null,
      error: null,
      ...(body?.data_status ? { dataStatus: body.data_status as ReportDataStatusResult } : {}),
    }
  } catch {
    return { data: null, error: fallbackError }
  }
}

/**
 * Starts the request for `key` and hands its outcome to `settle`, unless the
 * returned cancel function ran first (the hook's effect cleanup, on the next
 * parameter change or unmount): then the fetch is aborted and nothing settles.
 */
export function startReportRequest<T>(
  key: string,
  url: string,
  fallbackError: string,
  settle: (result: SettledReport<T>) => void,
): () => void {
  const controller = new AbortController()
  void fetchReportData<T>(url, fallbackError, controller.signal).then((outcome) => {
    if (!controller.signal.aborted) settle({ key, ...outcome })
  })
  return () => controller.abort()
}

/**
 * The view of the current request. A null key means nothing is requested
 * (a prerequisite such as the period is missing). A settled result for any
 * other key is ignored: the view keeps loading until its own answer lands.
 */
export function viewReportData<T>(
  settled: SettledReport<T> | null,
  key: string | null,
): ReportDataView<T> {
  if (key === null) return { data: null, error: null, loading: false }
  if (settled === null || settled.key !== key) return { data: null, error: null, loading: true }
  return {
    data: settled.data,
    error: settled.error,
    loading: false,
    ...(settled.dataStatus ? { dataStatus: settled.dataStatus } : {}),
  }
}

/** The page URLs a paged view has asked for under one base URL, in order. */
export interface ReportPageChain {
  base: string | null
  urls: string[]
}

/** The answered pages of one base URL, by page URL. */
export interface SettledReportPages<T> {
  base: string | null
  results: Record<string, { data: T | null; error: string | null }>
}

/** What a paged view renders from. */
export interface ReportPagesView<T> {
  /** The answered pages, in order, up to the first one not answered yet. */
  pages: T[]
  /** The page URL to fetch now: the first one asked for and not answered. */
  pending: string | null
  error: string | null
  loading: boolean
}

/**
 * The pages of the current base URL. The base URL is the first page; the
 * view asks for each further page by its own URL (loadMore), and the pages
 * render in the order they were asked for. A chain or answers kept for
 * another base URL are ignored: a new base starts over at its first page,
 * so a page of earlier parameters can never be appended under new ones.
 */
/**
 * The answers without the failed ones: what "Försök igen" starts from, so
 * the view asks again for the first page that failed and keeps the rest.
 */
export function withoutFailedPages<T>(settled: SettledReportPages<T>): SettledReportPages<T> {
  const results = Object.fromEntries(
    Object.entries(settled.results).filter(([, result]) => result.error === null && result.data !== null),
  )
  return { base: settled.base, results }
}

export function viewReportPages<T>(
  url: string | null,
  chain: ReportPageChain,
  settled: SettledReportPages<T>,
): ReportPagesView<T> {
  if (url === null) return { pages: [], pending: null, error: null, loading: false }
  const urls = chain.base === url ? chain.urls : [url]
  const results = settled.base === url ? settled.results : {}
  const pages: T[] = []
  for (const pageUrl of urls) {
    const result = results[pageUrl]
    if (!result) return { pages, pending: pageUrl, error: null, loading: true }
    if (result.error !== null || result.data === null) {
      return { pages, pending: null, error: result.error, loading: false }
    }
    pages.push(result.data)
  }
  return { pages, pending: null, error: null, loading: false }
}

/**
 * Whether every answered page belongs to the same snapshot as the first.
 * `sameSnapshot` compares one later page with the first; without it, or with
 * a single page, the pages are taken to belong together.
 */
export function pagesShareSnapshot<T>(
  pages: readonly T[],
  sameSnapshot?: (first: T, page: T) => boolean,
): boolean {
  const first = pages[0]
  if (!sameSnapshot || first === undefined) return true
  return pages.slice(1).every((page) => sameSnapshot(first, page))
}
