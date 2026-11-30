'use client'

import { useState } from 'react'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { DueDateDialog } from '@/components/common/DueDateDialog'
import { useFormat } from '@/lib/hooks/use-format'
import type { InvoiceDueDateChange } from '@/lib/invoices/due-date-change'
import { isInvoiceOverdue, type OverdueInvoiceInput } from '@/lib/invoices/overdue'
import { cn, formatDate } from '@/lib/utils'

async function readChanges(url: string): Promise<InvoiceDueDateChange[]> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`due date history: ${res.status}`)
  const body = (await res.json()) as { data?: InvoiceDueDateChange[] }
  return body.data ?? []
}

/**
 * The Förfallodatum value on the invoice page: the date, "Ändra" where the
 * date may move (a sent invoice still owed, for someone who may write), and
 * under it each earlier move, newest first: the date it replaced, who moved
 * it and when (GET /api/invoices/[id]/due-date). The history is best-effort:
 * a failed read shows the date alone.
 */
export function InvoiceDueDate({
  invoice,
  editable,
  showHistory,
  actionClassName,
  onSaved,
}: {
  invoice: OverdueInvoiceInput & { id: string; due_date: string }
  /** Show "Ändra": the caller asks whether the person may write and the invoice is still owed. */
  editable: boolean
  /** Read the history: an issued invoice, for a role that reads the company's log. */
  showHistory: boolean
  /** The page's in-row action style. */
  actionClassName?: string
  onSaved: () => void
}) {
  const t = useTranslations('invoice_detail')
  const { formatDateLong } = useFormat()
  const [open, setOpen] = useState(false)
  const { data: changes, mutate } = useSWR(
    showHistory ? `/api/invoices/${invoice.id}/due-date` : null,
    readChanges,
    { revalidateOnFocus: false },
  )

  return (
    <>
      <span className="tabular-nums">{formatDate(invoice.due_date)}</span>
      {editable && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label={t('due_date_dialog_title')}
          className={cn(actionClassName, 'ml-3')}
        >
          {t('due_date_edit')}
        </button>
      )}
      {(changes ?? []).map((change) => (
        <span key={`${change.at}-${change.to}`} className="block text-xs text-muted-foreground">
          {change.by
            ? t('due_date_changed_by', { from: formatDate(change.from), by: change.by, when: formatDateLong(change.at) })
            : t('due_date_changed', { from: formatDate(change.from), when: formatDateLong(change.at) })}
        </span>
      ))}
      {open && (
        <DueDateDialog
          namespace="invoice_detail"
          dueDate={invoice.due_date}
          isOverdue={(dueDate, today) => isInvoiceOverdue({ ...invoice, due_date: dueDate }, today)}
          save={{ url: `/api/invoices/${invoice.id}/due-date`, method: 'POST' }}
          errorContext="invoice"
          inputId="invoice-due-date"
          onOpenChange={(next) => {
            if (!next) setOpen(false)
          }}
          onSaved={() => {
            onSaved()
            void mutate()
          }}
        />
      )}
    </>
  )
}
