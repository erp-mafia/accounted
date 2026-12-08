'use client'

import { useCallback, useRef, useSyncExternalStore, type SetStateAction } from 'react'
import { usePathname } from 'next/navigation'
import { createKeyedFallback, createPageStateStore } from '@/lib/navigation/page-state'
import { useCompanyOptional } from '@/contexts/CompanyContext'

const store = createPageStateStore(() => (typeof sessionStorage === 'undefined' ? null : sessionStorage))

/**
 * Preserve per-tab, per-company view choices without storing report or accounting data.
 * `validate` checks a preference with its own shape before the page gets it.
 */
export function usePageState<T>(name: string, initial: T, validate?: (value: unknown) => value is T) {
  const companyId = useCompanyOptional()?.company?.id
  const pathname = usePathname()
  const fallbackRef = useRef(createKeyedFallback<T>())
  const validateRef = useRef(validate)
  const key = `Accounted:view:${companyId ?? 'none'}:${pathname}:${name}`
  const fallback = fallbackRef.current(key, initial)
  const state = useSyncExternalStore(store.subscribe, () => store.read(key, fallback, validateRef.current), () => fallback)
  const setState = useCallback((next: SetStateAction<T>) => {
    const current = store.read(key, fallback, validateRef.current)
    const value = typeof next === 'function' ? (next as (previous: T) => T)(current) : next
    store.write(key, value, Boolean(companyId))
  }, [key, fallback, companyId])
  const hydrated = useSyncExternalStore(store.subscribe, () => true, () => false)
  return [state, setState, hydrated] as const
}
