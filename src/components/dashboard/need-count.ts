'use client'

import { createContext, useEffect, useRef, useSyncExternalStore } from 'react'
import type { NeedCountBasis } from './need-rows'

/** How old a menu count may be when the person moves on to a page or comes back to the tab. */
export const COUNT_MAX_AGE_MS = 5 * 60_000
/** The same when the menu's own counts say something was just done or came in. */
export const COUNT_MAX_AGE_AFTER_CHANGE_MS = 60_000

/**
 * A count a page publishes for its own sidebar row: the page builds its rows
 * in the browser, so it publishes the number and the sidebar shows what was
 * last published for the company. It is kept for the browser session, so the
 * row keeps its count on the area's other pages and across a reload; before
 * the page has been seen in a session the row shows none.
 *
 * A count is as old as its last publish. The work it counts is also done
 * where no page of ours sees it (the person's own AI, a colleague, the bank
 * sync), so a count nobody read again kept saying 42 long after 3 were left.
 * `expire` marks one past an age as due for a new read; it stands until the
 * new one is published, as the badges do while they refresh.
 */
export function countStore(storagePrefix: string) {
  const counts = new Map<string, number>()
  /** When each count was published (ms); one read back from the session keeps the time it was. */
  const publishedAt = new Map<string, number>()
  /** The companies whose count is due for a new read. */
  const due = new Set<string>()
  const listeners = new Set<() => void>()

  function tell(): void {
    for (const listener of listeners) listener()
  }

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
      const stored = parseStored(window.sessionStorage.getItem(storagePrefix + companyId))
      if (stored) {
        counts.set(companyId, stored.count)
        publishedAt.set(companyId, stored.at)
        return stored.count
      }
    } catch {
      // Storage may be blocked: the count then lives for the page only.
    }
    return null
  }

  function publish(companyId: string, count: number, now = Date.now()): void {
    const value = Math.max(0, Math.floor(count))
    const news = counts.get(companyId) !== value || due.has(companyId)
    counts.set(companyId, value)
    // The same number read again is a new reading of it.
    publishedAt.set(companyId, now)
    due.delete(companyId)
    try {
      window.sessionStorage.setItem(storagePrefix + companyId, JSON.stringify({ count: value, at: now }))
    } catch {
      // See read().
    }
    if (news) tell()
  }

  /** Mark the company's count as due for a new read when it is at least `maxAgeMs` old. */
  function expire(companyId: string, maxAgeMs: number, now = Date.now()): void {
    if (read(companyId) === null || due.has(companyId)) return
    if (now - (publishedAt.get(companyId) ?? 0) < maxAgeMs) return
    due.add(companyId)
    tell()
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

  /** Whether the company's count is due for a new read; false when none is known yet. */
  function useDue(companyId: string | null | undefined): boolean {
    return useSyncExternalStore(
      subscribe,
      () => (companyId ? due.has(companyId) : false),
      () => false,
    )
  }

  /**
   * Keep the count true while its own page is not open, and say when it is to
   * be read again: on each page the person opens and each return to the tab
   * once it is COUNT_MAX_AGE_MS old, and sooner when `changes` (the counts
   * the menu polls) moved. A tab nobody looks at reads nothing.
   */
  function useDueOn(companyId: string | null | undefined, pathname: string, changes: string): boolean {
    useEffect(() => {
      if (!companyId) return
      const check = () => {
        if (document.visibilityState === 'visible') expire(companyId, COUNT_MAX_AGE_MS)
      }
      check()
      document.addEventListener('visibilitychange', check)
      return () => document.removeEventListener('visibilitychange', check)
    }, [companyId, pathname])
    const seen = useRef(changes)
    useEffect(() => {
      if (seen.current === changes) return
      seen.current = changes
      if (companyId && document.visibilityState === 'visible') expire(companyId, COUNT_MAX_AGE_AFTER_CHANGE_MS)
    }, [companyId, changes])
    return useDue(companyId)
  }

  return { publish, usePublish, useCount, useDueOn, expire, read, isDue: (companyId: string) => due.has(companyId) }
}

/** A count as the session keeps it; one stored before counts had a time is as old as can be. */
function parseStored(stored: string | null): { count: number; at: number } | null {
  if (stored === null) return null
  const value: unknown = JSON.parse(stored)
  if (typeof value === 'number') return Number.isFinite(value) ? { count: value, at: 0 } : null
  if (!value || typeof value !== 'object') return null
  const { count, at } = value as Record<string, unknown>
  return typeof count === 'number' && typeof at === 'number' ? { count, at } : null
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
/** Whether Hem's count is to be read again (NeedCountRefresh reads it). */
export const useNeedCountDue = needCounts.useDueOn

const NEED_BASIS_PREFIX = 'accounted:need-basis:'
const needBases = new Map<string, NeedCountBasis>()

/**
 * Hem: what its count was made of besides the worklist counts
 * (need-rows.ts needCountBasis), so the count can be read again without
 * drawing Hem. Kept with the count, for the browser session.
 */
export function usePublishNeedCountBasis(companyId: string | null | undefined, basis: NeedCountBasis): void {
  const key = JSON.stringify(basis)
  useEffect(() => {
    if (!companyId) return
    needBases.set(companyId, JSON.parse(key) as NeedCountBasis)
    try {
      window.sessionStorage.setItem(NEED_BASIS_PREFIX + companyId, key)
    } catch {
      // Storage may be blocked: the basis then lives for the page only.
    }
  }, [companyId, key])
}

/** What Hem last published for the company; null before Hem has been seen in the session. */
export function readNeedCountBasis(companyId: string): NeedCountBasis | null {
  const known = needBases.get(companyId)
  if (known) return known
  try {
    const stored = window.sessionStorage.getItem(NEED_BASIS_PREFIX + companyId)
    const parsed = stored === null ? null : (JSON.parse(stored) as Partial<NeedCountBasis> | null)
    return parsed && typeof parsed.other === 'number' ? (parsed as NeedCountBasis) : null
  } catch {
    // Storage blocked or holding something else: the count waits for Hem, as it did.
    return null
  }
}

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
/** Whether the Inkorg's count is to be read again (InboxListWarmup reads it). */
export const useInboxCountDue = inboxCounts.useDueOn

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
