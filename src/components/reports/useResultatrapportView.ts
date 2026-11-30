'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  parseResultatrapportView,
  RESULTATRAPPORT_VIEW_STORAGE_PREFIX,
  type ResultatrapportView,
} from '@/lib/reports/month-grid'

/**
 * The resultatrapport's view (one period, or the year per month), remembered
 * per company in localStorage the way the report family remembers its period
 * preset (ReportDateRange) and its recent reports (useRecentReports). `ready`
 * is false until the stored choice is read, so the page does not load one
 * view and then switch to the other. A null company reads nothing: the
 * period view.
 */
export function useResultatrapportView(companyId: string | null | undefined) {
  const owner = companyId ?? null
  const [state, setState] = useState<{ owner: string | null; view: ResultatrapportView } | null>(null)

  useEffect(() => {
    let cancelled = false
    // Deferred to a microtask so the read is no synchronous setState in the
    // effect body, and the server and the first client render agree.
    Promise.resolve().then(() => {
      if (cancelled) return
      let stored: string | null = null
      if (owner) {
        try {
          stored = window.localStorage.getItem(RESULTATRAPPORT_VIEW_STORAGE_PREFIX + owner)
        } catch {
          // Storage blocked (private mode, site data disabled): the period view.
        }
      }
      setState({ owner, view: parseResultatrapportView(stored) })
    })
    return () => {
      cancelled = true
    }
  }, [owner])

  const setView = useCallback(
    (view: ResultatrapportView) => {
      setState({ owner, view })
      if (!owner) return
      try {
        window.localStorage.setItem(RESULTATRAPPORT_VIEW_STORAGE_PREFIX + owner, view)
      } catch {
        // Storage blocked or full: the view applies now, it is just not remembered.
      }
    },
    [owner],
  )

  const ready = state !== null && state.owner === owner
  const view: ResultatrapportView = ready && state ? state.view : 'period'
  return { view, ready, setView }
}
