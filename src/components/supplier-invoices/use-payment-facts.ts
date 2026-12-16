'use client'

import { useEffect, useRef, useState } from 'react'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { chunk } from '@/lib/utils'
import type { SupplierInvoicePaymentFacts } from '@/lib/supplier-invoices/payment-facts'

/** Ids per request (the route's own ceiling). */
const IDS_PER_REQUEST = 100

type Facts = Readonly<Record<string, SupplierInvoicePaymentFacts>>

/**
 * What the payment state of the supplier invoices on screen is read off, by
 * the id asked with (GET /api/supplier-invoices/payment-facts): the whole
 * state for a surface that only knows an id, the proof for a list that
 * already holds the rows. `by: 'verifikat'` asks with the verifikat that
 * booked the invoices (Alla inköp).
 *
 * `version` is anything that changes when the invoice did (its updated_at):
 * the facts are then read again, and the ones read before stay on screen
 * meanwhile. Only what is missing is asked for, a request at a time, so a
 * list that grows never reads its first rows again. An invoice without facts
 * shows the state its own row gives; a failed read leaves it there.
 */
export function useSupplierInvoicePaymentFacts(
  wanted: ReadonlyArray<{ id: string; version?: string | null }>,
  { by = 'invoice' }: { by?: 'invoice' | 'verifikat' } = {},
): Facts {
  const companyId = useCompanyOptional()?.company?.id ?? null
  const [facts, setFacts] = useState<Facts>({})
  const held = useRef(new Map<string, string>())
  const key = wanted.map((w) => `${w.id}@${w.version ?? ''}`).join(',')

  useEffect(() => {
    if (!companyId || !key) return
    const missing = key
      .split(',')
      .map((part) => part.split('@') as [string, string])
      .filter(([id, version]) => held.current.get(id) !== version)
    if (missing.length === 0) return
    let stopped = false
    void (async () => {
      for (const part of chunk(missing, IDS_PER_REQUEST)) {
        try {
          const param = by === 'verifikat' ? 'verifikat_ids' : 'ids'
          const res = await fetch(`/api/supplier-invoices/payment-facts?${param}=${part.map(([id]) => id).join(',')}`)
          if (!res.ok || stopped) return
          const { data } = (await res.json()) as { data: Facts }
          if (stopped) return
          for (const [id, version] of part) held.current.set(id, version)
          setFacts((prev) => ({ ...prev, ...data }))
        } catch {
          // Unread: each row keeps the state its own facts give, with less beside it.
          return
        }
      }
    })()
    return () => {
      stopped = true
    }
  }, [companyId, key, by])

  return facts
}
