'use client'

import { DueDateDialog as ChangeDueDateDialog } from '@/components/common/DueDateDialog'
import { isOverduePayable } from '@/lib/supplier-invoices/lifecycle'

/**
 * The due date of a supplier invoice not yet paid, moved after it was
 * registered. PUT /api/supplier-invoices/[id] takes it on any unsettled
 * invoice (lib/supplier-invoices/update-header.ts, the rule the API and the
 * MCP tool share) and moves the overdue label with it in the same write. The
 * footer asks isOverduePayable, the predicate the server writes the label
 * from and the daily check flips on. The dialog itself is shared with the
 * customer invoice (components/common/DueDateDialog.tsx).
 */
export function DueDateDialog({
  invoice,
  onOpenChange,
  onSaved,
}: {
  invoice: { id: string; due_date: string; remaining_amount: number; is_credit_note: boolean | null }
  onOpenChange: (open: boolean) => void
  onSaved: () => void
}) {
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
      onOpenChange={onOpenChange}
      onSaved={onSaved}
    />
  )
}
