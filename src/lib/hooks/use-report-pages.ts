'use client'

import { useEffect, useState } from 'react'
import {
  fetchReportData,
  pagesShareSnapshot,
  viewReportPages,
  withoutFailedPages,
  type ReportPageChain,
  type ReportPagesView,
  type SettledReportPages,
} from '@/lib/reports/report-data'

export interface UseReportPagesResult<T> extends ReportPagesView<T> {
  /** Whether the last page says another follows. */
  hasMore: boolean
  /** Ask for the next page; it is appended when it lands. */
  loadMore: () => void
  /** Ask again for the page that failed, keeping the pages already shown. */
  retry: () => void
}

export interface UseReportPagesOptions<T> {
  /**
   * Whether a later page was cut from the same snapshot as the first. When a
   * page answers false, the chain is dropped and the first page is read
   * again, so rows from a list that changed while paging (e.g. a posting
   * landed) are not appended to the earlier pages.
   */
  sameSnapshot?: (first: T, page: T) => boolean
}

/**
 * The paged sibling of useReportData: `url` is the first page (null fetches
 * nothing), `nextUrl` turns an answered page into the next page's URL, or
 * null when it was the last. Any change to `url` starts over at its first
 * page and drops the pages and requests of the earlier one
 * (viewReportPages, lib/reports/report-data.ts).
 */
export function useReportPages<T>(
  url: string | null,
  fallbackError: string,
  nextUrl: (page: T) => string | null,
  options?: UseReportPagesOptions<T>,
): UseReportPagesResult<T> {
  const [chain, setChain] = useState<ReportPageChain>({ base: null, urls: [] })
  const [settled, setSettled] = useState<SettledReportPages<T>>({ base: null, results: {} })
  const view = viewReportPages(url, chain, settled)
  const { pending } = view
  const pagesMatch = pagesShareSnapshot(view.pages, options?.sameSnapshot)

  useEffect(() => {
    if (url === null || pending === null) return
    const controller = new AbortController()
    void fetchReportData<T>(pending, fallbackError, controller.signal).then((outcome) => {
      if (controller.signal.aborted) return
      setSettled((prev) => ({
        base: url,
        results: { ...(prev.base === url ? prev.results : {}), [pending]: outcome },
      }))
    })
    return () => controller.abort()
  }, [url, pending, fallbackError])

  useEffect(() => {
    if (pagesMatch) return
    setChain({ base: null, urls: [] })
    setSettled({ base: null, results: {} })
  }, [pagesMatch])

  const pages = pagesMatch ? view.pages : view.pages.slice(0, 1)
  const last = pages[pages.length - 1]
  const more = pagesMatch && url !== null && !view.loading && view.error === null && last !== undefined
    ? nextUrl(last)
    : null

  const loadMore = () => {
    if (url === null || more === null) return
    setChain((prev) => {
      const urls = prev.base === url ? prev.urls : [url]
      // A second click before the page landed asks for nothing new.
      return urls.includes(more) ? prev : { base: url, urls: [...urls, more] }
    })
  }

  const retry = () => setSettled((prev) => withoutFailedPages(prev))

  return { ...view, pages, hasMore: more !== null, loadMore, retry }
}
