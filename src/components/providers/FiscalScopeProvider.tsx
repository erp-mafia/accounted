'use client'

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { LEGACY_STORAGE_KEY_PREFIX, STORAGE_KEY_PREFIX } from '@/components/common/fiscal-year-storage'
import { useFiscalPeriods } from '@/lib/reference-data/hooks'
import {
  appFiscalChoiceSource,
  currentYearNotRecorded,
  effectiveFiscalScope,
  prepareFiscalPeriods,
  resolveAppFiscalChoice,
  storedAppFiscalChoice,
  type EffectiveScopeOptions,
} from '@/lib/reference-data/fiscal-scope'
import type { FiscalPeriod } from '@/types'

interface FiscalScopeContextValue {
  /** The app-wide choice: a period id, or null for "Alla räkenskapsår". */
  choice: string | null
  /** Every period, newest first. */
  periods: FiscalPeriod[]
  /** The periods are loaded and the choice restored. */
  ready: boolean
  /** The person picks the app-wide year (the sidebar chip): kept for later visits. */
  setChoice: (periodId: string | null) => void
  /**
   * The app-wide year follows a page for this visit only (a deep link to
   * another year, an empty list's "all years"): nothing is persisted, so the
   * next visit opens on the person's own pick or the current year again.
   */
  followChoice: (periodId: string | null) => void
}

const FiscalScopeContext = createContext<FiscalScopeContextValue | null>(null)

interface ScopeState {
  companyId: string | null
  /** The persisted pick (a period id or ALL_YEARS_VALUE), or null: the current year. */
  stored: string | null
  /** A year followed for this visit only, over the stored pick. */
  followed: { periodId: string | null } | undefined
  ready: boolean
}

/**
 * The fiscal year as app-wide context (Stil v3, product decision
 * 2026-10-29): one choice beside the company name in the sidebar that every
 * page reads, instead of a year picker on each page. Persisted per company
 * in localStorage, and only the person's own pick of another year than the
 * current one: a year chosen in a form (an export, an archive, a notice) or
 * followed from a deep link never becomes the year the app opens on later.
 * Mounted once in the dashboard layout, inside the reference-data seed (the
 * period list is already cached there).
 */
export function FiscalScopeProvider({ children }: { children: ReactNode }) {
  const companyId = useCompanyOptional()?.company?.id ?? null
  const { periods: cached, isLoading, refresh } = useFiscalPeriods()
  const periods = useMemo(() => prepareFiscalPeriods(cached, false), [cached])

  // The first booking of a new year opens it on the server, from any door. This
  // provider never remounts, so nothing would read the list again: until a
  // reload the sidebar stayed on last year, and the invoice just made was not
  // in the list under it. While no recorded year holds today, a navigation
  // reads the list again. Once the year is there, this stops by itself.
  const pathname = usePathname()
  const readOnPath = useRef(pathname)
  useEffect(() => {
    if (readOnPath.current === pathname) return
    readOnPath.current = pathname
    if (!isLoading && currentYearNotRecorded(cached)) void refresh()
  }, [pathname, cached, isLoading, refresh])

  const [state, setState] = useState<ScopeState>({
    companyId: null,
    stored: null,
    followed: undefined,
    ready: false,
  })

  // Restore once per company, after its periods have loaded.
  useEffect(() => {
    if (!companyId || isLoading || state.companyId === companyId) return
    let stored: string | null = null
    try {
      stored = window.localStorage.getItem(STORAGE_KEY_PREFIX + companyId)
      // The old key mixed the person's pick with in-page pickers and deep
      // links; nothing reads it any more.
      window.localStorage.removeItem(LEGACY_STORAGE_KEY_PREFIX + companyId)
    } catch {
      // Storage blocked (private mode, a sandboxed frame): the default year.
    }
    setState({ companyId, stored, followed: undefined, ready: true })
  }, [companyId, isLoading, state.companyId])

  // Another tab picked a year: follow it.
  useEffect(() => {
    if (!companyId) return
    const key = STORAGE_KEY_PREFIX + companyId
    const onStorage = (event: StorageEvent) => {
      if (event.key !== key) return
      setState((s) => (s.companyId === companyId ? { ...s, stored: event.newValue, followed: undefined } : s))
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [companyId])

  const setChoice = useCallback(
    (periodId: string | null) => {
      if (!companyId) return
      const stored = storedAppFiscalChoice(periods, periodId)
      try {
        const key = STORAGE_KEY_PREFIX + companyId
        if (stored === null) window.localStorage.removeItem(key)
        else window.localStorage.setItem(key, stored)
      } catch {
        // Not persisted; the choice still holds for this tab.
      }
      setState({ companyId, stored, followed: undefined, ready: true })
    },
    [companyId, periods],
  )

  const followChoice = useCallback(
    (periodId: string | null) => {
      setState((s) => (s.companyId === companyId && s.ready ? { ...s, followed: { periodId } } : s))
    },
    [companyId],
  )

  const ready = state.ready && state.companyId === companyId
  // Derived on every change of the periods, so a year recorded during the
  // visit becomes the default without a reload.
  const choice = useMemo(
    () => (ready ? resolveAppFiscalChoice(periods, appFiscalChoiceSource(state.stored, state.followed)) : null),
    [ready, periods, state.stored, state.followed],
  )
  const value = useMemo<FiscalScopeContextValue>(
    () => ({ choice, periods, ready, setChoice, followChoice }),
    [choice, periods, ready, setChoice, followChoice],
  )
  return <FiscalScopeContext.Provider value={value}>{children}</FiscalScopeContext.Provider>
}

export interface FiscalScope {
  /** The period this page shows, or null for all years (only where allowAll). */
  periodId: string | null
  period: FiscalPeriod | null
  /** Every period, newest first, for a page that lists them. */
  periods: FiscalPeriod[]
  /** False until the periods have loaded and the choice is restored: hold the first fetch. */
  ready: boolean
  /** The person picks the app-wide year, kept for later visits (the sidebar does; a page rarely needs to). */
  setPeriodId: (periodId: string | null) => void
  /** The app-wide year follows this page for the visit only: a deep link's year, never persisted. */
  followPeriodId: (periodId: string | null) => void
}

/**
 * The fiscal year a page shows: the app-wide choice under the page's own
 * constraints (effectiveFiscalScope). A report passes { allowAll: false,
 * hideFuture: true } and always gets one started year.
 */
export function useFiscalScope(options: EffectiveScopeOptions = {}): FiscalScope {
  const ctx = useContext(FiscalScopeContext)
  if (!ctx) throw new Error('useFiscalScope must be used inside FiscalScopeProvider')
  const { allowAll, hideFuture } = options
  const pick = useMemo(
    () => effectiveFiscalScope(ctx.periods, ctx.choice, { allowAll, hideFuture }),
    [ctx.periods, ctx.choice, allowAll, hideFuture],
  )
  return { ...pick, periods: ctx.periods, ready: ctx.ready, setPeriodId: ctx.setChoice, followPeriodId: ctx.followChoice }
}

/**
 * A page whose year lives in its URL (?period=, the year-end pages, which
 * are linked to per year): the deep link wins on arrival and the sidebar
 * follows it for this visit, without persisting it, so a link to last
 * year's bokslut never becomes the year the app opens on later; a later pick
 * in the sidebar moves the URL. With no year in the URL the page takes the
 * app-wide year into it. Returns the URL's period id, the one the page
 * fetches.
 */
export function useUrlFiscalPeriod(
  urlPeriodId: string | null,
  /** The page's path, with any query it keeps (?vy=klassisk); the year goes in as period=<id>. */
  basePath: string,
  options: EffectiveScopeOptions = {},
): string | null {
  const router = useRouter()
  const { periodId, ready, followPeriodId } = useFiscalScope(options)
  // The URL year the sidebar was last aligned to.
  const adopted = useRef<string | null>(null)
  useEffect(() => {
    if (!ready) return
    if (urlPeriodId && adopted.current !== urlPeriodId) {
      // Arrival, or a link on the page to another year: the sidebar follows
      // for this visit.
      adopted.current = urlPeriodId
      if (periodId !== urlPeriodId) followPeriodId(urlPeriodId)
      return
    }
    if (periodId && periodId !== urlPeriodId) {
      // No year in the URL yet, or the sidebar chose another one: the URL follows.
      adopted.current = periodId
      router.replace(`${basePath}${basePath.includes('?') ? '&' : '?'}period=${encodeURIComponent(periodId)}`)
    }
  }, [ready, periodId, urlPeriodId, followPeriodId, router, basePath])
  return urlPeriodId
}

/** The raw app-wide choice and its setters, for the sidebar chip. */
export function useFiscalScopeChoice(): FiscalScopeContextValue {
  const ctx = useContext(FiscalScopeContext)
  if (!ctx) throw new Error('useFiscalScopeChoice must be used inside FiscalScopeProvider')
  return ctx
}
