'use client'

import { useCallback, useSyncExternalStore } from 'react'

/**
 * Whether a CSS media query matches right now, kept in step with the window.
 * False on the server and during hydration, so a server-rendered tree never
 * disagrees with the first client render.
 */
export function useMediaQuery(
  query: string,
  /** Runs when the match changes, before the render that follows: the old layout is still mounted. */
  beforeChange?: () => void,
): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const media = window.matchMedia(query)
      const changed = () => {
        beforeChange?.()
        onChange()
      }
      media.addEventListener('change', changed)
      return () => media.removeEventListener('change', changed)
    },
    [query, beforeChange],
  )
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  )
}
