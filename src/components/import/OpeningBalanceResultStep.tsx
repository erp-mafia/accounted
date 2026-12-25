'use client'

import { useTranslations } from 'next-intl'
import { CheckCircleIcon, ExclamationTriangleIcon } from '@/components/icons'
import { EmptyState } from '@/components/ui/empty-state'
import type { OpeningBalanceExecuteResult } from '@/lib/import/opening-balance/types'
import { formatCurrency } from '@/lib/utils'

interface OpeningBalanceResultStepProps {
  result: OpeningBalanceExecuteResult
  onNewImport: () => void
  /** The user came from a SIE preview: its vouchers are still to be imported. */
  onResumeSieImport?: () => void
}

/** The end of an opening balance import: what was booked, and where to check it. */
export default function OpeningBalanceResultStep({
  result,
  onNewImport,
  onResumeSieImport,
}: OpeningBalanceResultStepProps) {
  const t = useTranslations('import')

  if (!result.success) {
    return (
      <EmptyState
        tone="error"
        icon={ExclamationTriangleIcon}
        title={t('ob_result_failed')}
        description={<span data-ph-mask="">{result.error || t('ob_result_unknown_error')}</span>}
        actionLabel={t('ob_result_retry')}
        onAction={onNewImport}
      />
    )
  }

  const voucherHref = result.journal_entry_id ? `/bookkeeping/${result.journal_entry_id}` : undefined
  return (
    <EmptyState
      tone="done"
      icon={CheckCircleIcon}
      title={t(result.reversed_entry_id ? 'ob_result_corrected' : 'ob_result_booked')}
      // Coming from a SIE preview, the one step left is its vouchers: the file
      // was set aside, not imported.
      description={
        <>
          <p data-ph-mask="">
            {t('ob_result_summary', { count: result.lines_created, total: formatCurrency(result.total_debit) })}
          </p>
          {onResumeSieImport && <p>{t('ob_result_resume_sie_hint')}</p>}
        </>
      }
      actionLabel={onResumeSieImport ? t('ob_result_resume_sie') : t('ob_result_show_balance')}
      onAction={onResumeSieImport}
      actionHref={onResumeSieImport ? undefined : '/reports/balansrapport'}
      secondaryActionLabel={voucherHref ? t('ob_result_show_voucher') : undefined}
      secondaryActionHref={voucherHref}
    />
  )
}
