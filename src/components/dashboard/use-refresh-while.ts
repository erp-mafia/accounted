import { useEffect } from 'react'
import { useRouter } from 'next/navigation'

/** How often the page is read again while work goes on elsewhere. */
const RELOAD_MS = 20_000

/**
 * Reads the page again every RELOAD_MS while `active`, when it is in front,
 * and each time the person comes back to it: what is being done elsewhere (in
 * their AI, or with an answer they gave) shows without a reload.
 */
export function useRefreshWhile(active: boolean): void {
  const router = useRouter()
  useEffect(() => {
    if (!active) return
    const refresh = () => {
      if (document.visibilityState === 'visible') router.refresh()
    }
    const timer = window.setInterval(refresh, RELOAD_MS)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [active, router])
}
