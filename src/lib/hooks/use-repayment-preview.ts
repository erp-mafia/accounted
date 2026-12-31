'use client'

import { useEffect, useState } from 'react'
import { accountClass } from '@/lib/invariants/account-number'
import { roundOre } from '@/lib/money'

interface SidedLine {
  account: string
  side: string
  amount: number
}

/**
 * The query asking for the underlag of `lines`: each liability they debit on
 * the net. Null when they debit none, so nothing is asked.
 */
export function repaymentQuery(lines: readonly SidedLine[], date: string | null, text: string): string | null {
  if (!date) return null
  const params = new URLSearchParams({ date, text })
  for (const account of [...new Set(lines.map((l) => l.account))].filter((a) => accountClass(a) === 2).sort()) {
    const net = roundOre(lines.filter((l) => l.account === account).reduce((n, l) => n + (l.side === 'debet' ? l.amount : -l.amount), 0))
    if (net > 0) params.append('pay', `${account}:${net}`)
  }
  return params.has('pay') ? params.toString() : null
}

/** Where the preview of the underlag this booking would get is, or null when it would get none. */
export function useRepaymentPreview(lines: readonly SidedLine[], date: string | null, text: string): string | null {
  const query = repaymentQuery(lines, date, text)
  const [answered, setAnswered] = useState<string | null>(null)

  useEffect(() => {
    if (!query) return
    let cancelled = false
    void (async () => {
      try {
        const res = await fetch(`/api/owner-debt/statement/preview?check=1&${query}`)
        if (!res.ok) return
        const body = (await res.json()) as { data: unknown }
        if (!cancelled && body.data) setAnswered(query)
      } catch {
        // No link: the underlag is still made when the row is booked.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [query])

  return query && answered === query ? `/api/owner-debt/statement/preview?${query}` : null
}
