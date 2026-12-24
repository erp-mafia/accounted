'use client'

import { useTranslations } from 'next-intl'
import { CheckCircleIcon } from '@/components/icons'
import { EmptyState } from '@/components/ui/empty-state'

export interface SkattekontoFileImportResult {
  imported: number
  duplicates: number
  promoted: number
  errors: number
}

/** The end of a skattekonto file import: the events wait on the Skattekonto page. */
export default function SkattekontoFileResultStep({
  result,
  onNewImport,
}: {
  result: SkattekontoFileImportResult
  onNewImport: () => void
}) {
  const t = useTranslations('import')
  return (
    <EmptyState
      tone="done"
      icon={CheckCircleIcon}
      title={t('skattekonto_result_title')}
      description={
        <div className="space-y-1">
          <p>
            {t('skattekonto_result_summary', { imported: result.imported, duplicates: result.duplicates })}
            {result.promoted > 0 && ` ${t('skattekonto_result_promoted', { count: result.promoted })}`}
          </p>
          {result.errors > 0 && (
            <p className="text-destructive">{t('skattekonto_result_errors', { count: result.errors })}</p>
          )}
        </div>
      }
      actionLabel={t('skattekonto_result_open_skattekonto')}
      actionHref="/skattekonto"
      secondaryActionLabel={t('skattekonto_result_new_import')}
      onSecondaryAction={onNewImport}
    />
  )
}
