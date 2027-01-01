'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { BulkSelectionBar } from '@/components/ui/bulk-selection-bar'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { BulkSelection } from '@/lib/hooks/use-bulk-selection'
import { roundOre } from '@/lib/money'
import { formatCurrency } from '@/lib/utils'
import type { SupplierInvoiceAttestDue } from '@/lib/worklist/types'
import { approveInvoice } from './attest-doors'
import { useAttestUndo } from './use-attest-undo'

/** An invoice that may be attested with others, and whether the yes books it first. */
export interface AttestableInvoice {
  invoice: SupplierInvoiceAttestDue
  book: boolean
}

/** Attestera's bulk bar: the invoices picked and what they come to, attested one after the other through the same doors as one. */
export function AttestSeveralBar({
  invoices,
  selection,
  listed,
  onAnswered,
  onUndone,
}: {
  /** The invoices that may be picked, in the list's order. */
  invoices: readonly AttestableInvoice[]
  selection: BulkSelection
  /** Whether the list shows what the person asked for right now: until it does, the press does nothing. */
  listed: () => boolean
  /** The run is over: why each refused invoice was refused, by id. */
  onAnswered: (failures: ReadonlyMap<string, string>) => Promise<void>
  onUndone: () => void
}) {
  const t = useTranslations('attest_view')
  const tInkorg = useTranslations('inkorg')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const { undoAction } = useAttestUndo(onUndone)
  const [busy, setBusy] = useState(false)
  const picked = invoices.filter((entry) => selection.selectedIds.has(entry.invoice.supplier_invoice_id))
  const currency = picked[0]?.invoice.currency
  // One sum only where it is one currency's.
  const total = picked.every((entry) => entry.invoice.currency === currency) ? roundOre(picked.reduce((sum, entry) => sum + entry.invoice.total, 0)) : null

  async function attestPicked() {
    if (!listed()) return
    setBusy(true)
    const failures = new Map<string, string>()
    const given: string[] = []
    try {
      // One at a time: the bookings take their voucher numbers in the list's order.
      for (const { invoice, book } of picked) {
        const id = invoice.supplier_invoice_id
        try {
          const answer = await approveInvoice(id, book)
          if (answer.ok) {
            given.push(id)
            continue
          }
          const reason = getErrorMessage(answer.refusal.body, { statusCode: answer.refusal.status, locale, context: 'supplier_invoice' })
          failures.set(id, answer.booked ? t('booked_not_attested', { reason }) : reason)
        } catch (error) {
          failures.set(id, getErrorMessage(error, { locale, context: 'supplier_invoice' }))
        }
      }
      if (given.length > 0) toast({ title: t('done_count', { count: given.length }), action: undoAction('approved', given, { booked: picked.some((entry) => entry.book) }) })
      selection.deselect(given)
      await onAnswered(failures)
    } finally {
      setBusy(false)
    }
  }

  return (
    <BulkSelectionBar
      selection={selection}
      selectableCount={invoices.length}
      countLabel={tInkorg('bulk_selected', { count: picked.length })}
      amountLabel={total !== null && currency ? formatCurrency(total, currency) : undefined}
      selectAllLabel={tInkorg('bulk_select_all', { count: invoices.length })}
      clearLabel={tInkorg('bulk_clear')}
      busy={busy}
    >
      <Button onClick={() => void attestPicked()} loading={busy}>
        {t('approve_count', { count: picked.length })}
      </Button>
    </BulkSelectionBar>
  )
}
