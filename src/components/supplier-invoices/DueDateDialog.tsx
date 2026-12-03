'use client'

import { useTranslations } from 'next-intl'
import { DueDateDialog as ChangeDueDateDialog } from '@/components/common/DueDateDialog'
import { isOverduePayable } from '@/lib/supplier-invoices/lifecycle'
import { paymentDayApartFromDueDate, type OpenPaymentInstruction } from '@/lib/supplier-invoices/stages'
import { formatDate } from '@/lib/utils'

/**
 * The due date of a supplier invoice not yet paid, moved after it was
 * registered. PUT /api/supplier-invoices/[id] takes it on any unsettled
 * invoice (lib/supplier-invoices/update-header.ts, the rule the API and the
 * MCP tool share) and moves the overdue label with it in the same write. The
 * footer asks isOverduePayable, the predicate the server writes the label
 * from and the daily check flips on. The dialog itself is shared with the
 * customer invoice (components/common/DueDateDialog.tsx). An open bank
 * payment keeps its own day when the due date moves: when the two part, the
 * dialog says so before the save, with the payment's day
 * (paymentDayApartFromDueDate, the rule the server's warning reads too).
 */
export function DueDateDialog({
  invoice,
  paymentOrder,
  onOpenChange,
  onSaved,
}: {
  invoice: { id: string; due_date: string; remaining_amount: number; is_credit_note: boolean | null }
  /** The open bank payment order of the invoice (the lifecycle's), or null. */
  paymentOrder: OpenPaymentInstruction['payment_order']
  onOpenChange: (open: boolean) => void
  onSaved: () => void
}) {
  const t = useTranslations('supplier_invoice_detail')
  return (
    <ChangeDueDateDialog
      namespace="supplier_invoice_detail"
      dueDate={invoice.due_date}
      isOverdue={(dueDate, today) =>
        isOverduePayable({ remaining_amount: invoice.remaining_amount, is_credit_note: invoice.is_credit_note, due_date: dueDate }, today)
      }
      save={{ url: `/api/supplier-invoices/${invoice.id}`, method: 'PUT' }}
      errorContext="supplier_invoice"
      inputId="supplier-invoice-due-date"
      notice={(dueDate) => {
        const day = paymentOrder ? paymentDayApartFromDueDate(paymentOrder, dueDate) : null
        return day ? t('due_date_payment_day_not_moved', { date: formatDate(day) }) : null
      }}
      onOpenChange={onOpenChange}
      onSaved={onSaved}
    />
  )
}
