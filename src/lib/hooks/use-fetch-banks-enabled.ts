'use client'

import { useEffect, useState } from 'react'

/** Whether the bank-browser worker (BankID fetch from Avanza and Northmill) is configured. Asked once while active. */
export function useFetchBanksEnabled(active = true): boolean {
  const [enabled, setEnabled] = useState(false)
  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    void fetch('/api/import/northmill', { cache: 'no-store', signal: controller.signal })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => { if (!controller.signal.aborted) setEnabled(data?.enabled === true) })
      .catch(() => { /* Unknown: only the PSD2 way in is offered. */ })
    return () => controller.abort()
  }, [active])
  return enabled
}
