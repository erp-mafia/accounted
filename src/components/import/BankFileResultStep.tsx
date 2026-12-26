'use client'

import { useTranslations } from 'next-intl'
import { CheckCircleIcon, ExclamationTriangleIcon } from '@/components/icons'
import { EmptyState } from '@/components/ui/empty-state'
import type { IngestResult } from '@/types'

interface BankFileResultStepProps {
  result: IngestResult
  onNewImport: () => void
  /** Where the rows are: a card import opens the card's rows. */
  transactionsHref?: string
  /** The company card imported to, when it was one. */
  card?: { name: string } | null
}

/** The end of a bank file import: what came in, and the way to book it. */
export default function BankFileResultStep({
  result,
  onNewImport,
  transactionsHref = '/transactions',
  card,
}: BankFileResultStepProps) {
  const t = useTranslations('transactions')
  const { imported, duplicates, errors, auto_matched_invoices: matched, first_error: firstError } = result
  // Every row failed: nothing came in and nothing was there already.
  const failed = imported === 0 && duplicates === 0

  return (
    <EmptyState
      tone={failed ? 'error' : 'done'}
      icon={failed ? ExclamationTriangleIcon : CheckCircleIcon}
      title={
        failed
          ? t('bank_file_result_failed')
          : imported > 0
            ? t('bank_file_result_imported', { count: imported })
            : t('bank_file_result_nothing_new')
      }
      description={
        <div className="space-y-1">
          {/* Without this line, skipped rows look like they vanished: fewer
              came in than the file holds, with no reason. */}
          {duplicates > 0 && <p>{t('import_duplicate_result', { count: duplicates })}</p>}
          {matched > 0 && <p>{t('bank_file_result_matched', { count: matched })}</p>}
          {errors > 0 && <p className="text-destructive">{t('bank_file_result_errors', { count: errors })}</p>}
          {errors > 0 && firstError && (
            <p data-ph-mask="" className="break-all font-mono text-xs">
              {firstError.message}
              {firstError.details ? `: ${firstError.details}` : ''}
              {firstError.code ? ` (${firstError.code})` : ''}
            </p>
          )}
        </div>
      }
      actionLabel={
        failed
          ? undefined
          : imported === 0
            ? t('bank_file_result_show_transactions')
            : card
              ? t('import_card_book_purchases')
              : t('bank_file_result_book')
      }
      actionHref={failed ? undefined : transactionsHref}
      secondaryActionLabel={t('bank_file_result_new_import')}
      onSecondaryAction={onNewImport}
    />
  )
}
