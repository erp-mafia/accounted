'use client'

import { useMemo, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog'
import { summariseSkattekontoBulk } from '@/lib/skatteverket/skattekonto-bulk-book'
import { cn, formatCurrency } from '@/lib/utils'
import type { SkattekontoTransactionWithSuggestion } from '@/types/skatteverket'

/**
 * SKV bulk booking: one summary confirmation for the whole selection,
 * grouped by deterministic suggestion. Count-based: voucher numbers are
 * assigned atomically at commit. Shared by Bankrader and the skattekonto
 * page; the page owns the selection and the run.
 */
export default function SkattekontoBulkBookDialog({
  rows,
  isSubmitting,
  progress,
  note,
  onOpenChange,
  onConfirm,
}: {
  /** The rows that will be booked (splitSkattekontoBulk). */
  rows: readonly SkattekontoTransactionWithSuggestion[]
  isSubmitting: boolean
  /** Rows answered so far, for a page that keeps the dialog up while the run goes. */
  progress?: { done: number; total: number } | null
  /** One muted line under the total, e.g. the ticked rows left out. */
  note?: ReactNode
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}) {
  const t = useTranslations('transactions')
  const { groups, total } = useMemo(() => summariseSkattekontoBulk(rows), [rows])

  return (
    <ConfirmationDialog
      open
      onOpenChange={onOpenChange}
      title={t('skv_bulk_title', { count: rows.length })}
      isSubmitting={isSubmitting}
      confirmLabel={t('skv_bulk_confirm')}
      submittingLabel={progress ? t('batch_progress', { done: progress.done, total: progress.total }) : undefined}
      warningText={t('skv_bulk_warning', { count: rows.length })}
      onConfirm={onConfirm}
    >
      <div className="space-y-2 py-2 text-sm">
        {groups.map((group) => (
          <div
            key={`${group.account}|${group.label}`}
            className="flex items-baseline justify-between gap-4"
          >
            {/* Wraps, never cut: the line ends with the account, and this
                confirm is the only place the list shows it. */}
            <span className="min-w-0 break-words">
              {t('skv_bulk_group', {
                count: group.count,
                label: group.label,
                account: group.account,
              })}
            </span>
            <span className={cn('shrink-0 tabular-nums', group.sum > 0 && 'text-success')}>
              {group.sum > 0 ? '+' : ''}
              {formatCurrency(group.sum)}
            </span>
          </div>
        ))}
        <div className="flex items-baseline justify-between gap-4 border-t-hairline pt-2 font-medium">
          <span>{t('skv_bulk_total', { count: rows.length })}</span>
          <span className="tabular-nums">
            {total > 0 ? '+' : ''}
            {formatCurrency(total)}
          </span>
        </div>
        {note && <p className="pt-2 text-xs leading-5 text-muted-foreground">{note}</p>}
      </div>
    </ConfirmationDialog>
  )
}
