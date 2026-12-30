'use client'

import { useEffect } from 'react'
import type { WorklistCounts } from '@/lib/worklist/types'
import { publishNeedCount, readNeedCountBasis } from './need-count'
import { needCountNow } from './need-rows'

/**
 * Hem's count in the menu, read again while Hem is not open: the work it
 * counts is also done on other pages, by the person's own AI and by
 * colleagues, and the number only followed when Hem was opened. Mounted by
 * the menu once the count has grown old (useNeedCountDue). Reads the counts
 * Hem's rows are made of (GET /api/worklist/counts) and publishes what Hem
 * would show. A read that failed, or counted only some of it, publishes
 * nothing: the old number stands and the next page tries again. Renders
 * nothing.
 */
export function NeedCountRefresh({ companyId }: { companyId: string }) {
  useEffect(() => {
    const basis = readNeedCountBasis(companyId)
    // Which rows a proposal covers is Hem's own read, and moves with every approval: Hem counts those.
    if (!basis || (basis.preparedBankRows ?? 0) > 0) return
    let mounted = true
    void (async () => {
      try {
        const res = await fetch('/api/worklist/counts')
        if (!res.ok) return
        const { data } = (await res.json()) as { data?: WorklistCounts }
        if (mounted && data && !data.incomplete) publishNeedCount(companyId, needCountNow(basis, data))
      } catch (error) {
        console.error('[need-count] counts read failed', error)
      }
    })()
    return () => {
      mounted = false
    }
  }, [companyId])
  return null
}
