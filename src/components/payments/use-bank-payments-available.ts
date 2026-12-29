import { useEffect, useState } from 'react'
import { fetchPaymentsAvailability } from './payments-client'

/**
 * Whether bank payments are switched on for the company (GET
 * /api/payments/availability), for a page that picks its way to pay by it.
 * null until the answer; without one it is false: the payment file and the
 * manual details still stand. Nothing is read until `enabled`.
 */
export function useBankPaymentsAvailable(enabled = true): boolean | null {
  const [available, setAvailable] = useState<boolean | null>(null)
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    fetchPaymentsAvailability()
      .then((data) => {
        if (!cancelled) setAvailable(data.available)
      })
      .catch(() => {
        if (!cancelled) setAvailable(false)
      })
    return () => {
      cancelled = true
    }
  }, [enabled])
  return available
}
