'use client'

import { useCallback, useRef, useSyncExternalStore, type SetStateAction } from 'react'
import { usePathname } from 'next/navigation'
import { createPageStateStore } from '@/lib/navigation/page-state'
import { useCompanyOptional } from '@/contexts/CompanyContext'

const store = createPageStateStore(() => (typeof sessionStorage === 'undefined' ? null : sessionStorage))

/**
 * Preserve per-tab, per-company view choices without storing report or accounting data.
 * `validate` checks a preference with its own shape before the page gets it.
 */
export function usePageState<T>(name: string, initial: T, validate?: (value: unknown) => value is T) {
  const companyId = useCompanyOptional()?.company?.id
  const pathname = usePathname()
  const initialRef = useRef(initial)
  const validateRef = useRef(validate)
  const key = `Accounted:view:${companyId ?? 'none'}:${pathname}:${name}`
  const state = useSyncExternalStore(store.subscribe, () => store.read(key, initialRef.current, validateRef.current), () => initialRef.current)
  const setState = useCallback((next: SetStateAction<T>) => {
    const current = store.read(key, initialRef.current, validateRef.current)
    const value = typeof next === 'function' ? (next as (previous: T) => T)(current) : next
    store.write(key, value, Boolean(companyId))
  }, [key, companyId])
  const hydrated = useSyncExternalStore(store.subscribe, () => true, () => false)
  return [state, setState, hydrated] as const
}
