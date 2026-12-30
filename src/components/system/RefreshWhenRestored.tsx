'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { renderIsOld, renderTracker } from '@/lib/navigation/restored-render'

/**
 * Re-renders the current route from the server when the client router showed
 * it from its cache (back/forward, or a link click within staleTimes.dynamic).
 * The cached render paints at once and the fresh one replaces it, so a live
 * page never sits on numbers from an earlier visit. A fresh render costs
 * nothing extra. See lib/navigation/restored-render.ts.
 */
export function RefreshWhenRestored({ renderId }: { renderId: string }) {
  const router = useRouter()
  // Identity of this mount, stable across StrictMode's effect re-run.
  const [mount] = useState(() => ({}))
  useEffect(() => {
    if (renderTracker.isRestored(renderId, mount)) router.refresh()
  }, [renderId, mount, router])
  // A new render has a new id, and starts a new age.
  useEffect(() => {
    let at = Date.now()
    const comeBack = () => {
      if (document.visibilityState !== 'visible' || !renderIsOld(at, Date.now())) return
      at = Date.now()
      router.refresh()
    }
    document.addEventListener('visibilitychange', comeBack)
    // From another window beside it, where the tab was never hidden.
    window.addEventListener('focus', comeBack)
    return () => {
      document.removeEventListener('visibilitychange', comeBack)
      window.removeEventListener('focus', comeBack)
    }
  }, [renderId, router])
  return null
}
