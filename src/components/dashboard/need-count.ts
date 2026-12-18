'use client'

import { createContext, useEffect, useSyncExternalStore } from 'react'

/**
 * A count a page publishes for its own sidebar row: the page builds its rows
 * in the browser, so it publishes the number and the sidebar shows what was
 * last published for the company. It is kept for the browser session, so the
 * row keeps its count on the area's other pages and across a reload; before
 * the page has been seen in a session the row shows none.
 */
function countStore(storagePrefix: string) {
  const counts = new Map<string, number>()
  const listeners = new Set<() => void>()

  function subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  function read(companyId: string): number | null {
    const known = counts.get(companyId)
    if (known !== undefined) return known
    try {
      const stored = window.sessionStorage.getItem(storagePrefix + companyId)
      const parsed = stored === null ? NaN : Number(stored)
      if (Number.isFinite(parsed)) {
        counts.set(companyId, parsed)
        return parsed
      }
    } catch {
      // Storage may be blocked: the count then lives for the page only.
    }
    return null
  }

  function publish(companyId: string, count: number): void {
    const value = Math.max(0, Math.floor(count))
    if (counts.get(companyId) === value) return
    counts.set(companyId, value)
    try {
      window.sessionStorage.setItem(storagePrefix + companyId, String(value))
    } catch {
      // See read().
    }
    for (const listener of listeners) listener()
  }

  /** The page: publish its count once its rows have loaded (`count` null while loading). */
  function usePublish(companyId: string | null | undefined, count: number | null): void {
    useEffect(() => {
      if (companyId && count !== null) publish(companyId, count)
    }, [companyId, count])
  }

  /** The last count published for the company; null when none is known yet. */
  function useCount(companyId: string | null | undefined): number | null {
    return useSyncExternalStore(
      subscribe,
      () => (companyId ? read(companyId) : null),
      () => null,
    )
  }

  return { publish, usePublish, useCount }
}

/**
 * Behöver dig's count for the sidebar row: the number of things Hem counts
 * (countThings over the page's rows, the figure in "Visa alla N som lista"),
 * not a second count of its own, published by the Att göra page that builds
 * the rows.
 */
const needCounts = countStore('accounted:need-count:')

/** Publish the count the Att göra page shows for this company. */
export const publishNeedCount = needCounts.publish
/** The Att göra page: publish its count once its rows have loaded (`count` null while loading). */
export const usePublishNeedCount = needCounts.usePublish
/** The last count published for the company; null when none is known yet. */
export const useNeedCount = needCounts.useCount

/**
 * Inkorg's count for its sidebar row, where the decision inbox is switched
 * on: the decisions its list says wait (lib/worklist/decision-inbox.ts
 * decisionCount), published by the inbox as its list stands, so the row
 * follows every decision made there.
 */
const inboxCounts = countStore('accounted:inbox-count:')

/** Publish the count the decision inbox shows for this company. */
export const publishInboxCount = inboxCounts.publish
/** The decision inbox: publish its count once its list has loaded (`count` null while loading). */
export const usePublishInboxCount = inboxCounts.usePublish
/** The last count the decision inbox published for the company; null when none is known yet. */
export const useInboxCount = inboxCounts.useCount

/**
 * True while Hem's top bar holds the page's one filled button (Börja): a
 * block drawn inside the page (the Kom igång steps) then keeps its own
 * actions outline, so one filled button is in view.
 */
export const HemPrimaryTaken = createContext(false)

/**
 * Börja: where a step's table (StepItems, loaded with the step) tells the
 * step what it read, so the step's fields can say the earliest date and the
 * sum. Null outside a step.
 */
export const StepSummarySink = createContext<((summary: { earliest: string | null; sum: { value: number; currency: string | null } | null }) => void) | null>(null)
