'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { RowFailure } from '@/components/ui/row-failure'

/**
 * Under a Fortnox connection whose move took the unpaid supplier invoices
 * only: says where the paid ones are, and fetches them as invoices on one
 * press. `onFetch` answers why the fetch could not start, or null when it did.
 */
export function PaidSupplierInvoicesLine({ onFetch }: { onFetch: () => Promise<string | null> }) {
  const t = useTranslations('extensions')
  const [starting, setStarting] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  async function start() {
    setFailure(null)
    setStarting(true)
    try {
      setFailure(await onFetch())
    } finally {
      setStarting(false)
    }
  }

  return (
    <>
      <p className="mt-0.5 text-xs text-muted-foreground">
        {t('ext_arcim_paid_supplier_invoices_left')}{' '}
        <button
          type="button"
          disabled={starting}
          onClick={() => void start()}
          className="underline decoration-foreground/25 underline-offset-[3px] transition-colors duration-150 hover:text-foreground disabled:opacity-50"
        >
          {t('ext_arcim_paid_supplier_invoices_fetch')}
        </button>
      </p>
      <RowFailure className="mt-0.5">{failure}</RowFailure>
    </>
  )
}
