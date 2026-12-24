'use client'

import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { ArrowRightIcon, CheckCircleIcon, XCircleIcon } from '@/components/icons'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import type { OpeningBalanceExecuteResult } from '@/lib/import/opening-balance/types'
import { formatWholeKr } from '@/lib/utils'

interface OpeningBalanceResultStepProps {
  result: OpeningBalanceExecuteResult
  onNewImport: () => void
  /** The user came from a SIE preview: its vouchers are still to be imported. */
  onResumeSieImport?: () => void
}

export default function OpeningBalanceResultStep({
  result,
  onNewImport,
  onResumeSieImport,
}: OpeningBalanceResultStepProps) {
  const t = useTranslations('import')
  const isCorrection = !!result.reversed_entry_id
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-3">
          {result.success ? (
            <CheckCircleIcon className="h-5 w-5 text-success" />
          ) : (
            <XCircleIcon className="h-5 w-5 text-destructive" />
          )}
          <CardTitle>
            {t(result.success ? (isCorrection ? 'ob_result_corrected' : 'ob_result_booked') : 'ob_result_failed')}
          </CardTitle>
        </div>
      </CardHeader>
      <CardContent className="space-y-6">
        {result.success ? (
          <>
            {/* Stats */}
            <div className="grid grid-cols-3 gap-4">
              <div className="rounded-lg p-4 text-center bg-control shadow-raised">
                <p className="font-display text-2xl tabular-nums">
                  {result.lines_created}
                </p>
                <p className="text-sm text-muted-foreground mt-1">{t('ob_result_lines')}</p>
              </div>
              <div className="rounded-lg p-4 text-center bg-control shadow-raised">
                <p className="font-display text-2xl tabular-nums">
                  {formatWholeKr(result.total_debit)}
                </p>
                <p className="text-sm text-muted-foreground mt-1">{t('ob_result_debit')}</p>
              </div>
              <div className="rounded-lg p-4 text-center bg-control shadow-raised">
                <p className="font-display text-2xl tabular-nums">
                  {formatWholeKr(result.total_credit)}
                </p>
                <p className="text-sm text-muted-foreground mt-1">{t('ob_result_credit')}</p>
              </div>
            </div>

            {/* Next steps. Coming from a SIE preview, the one step left is
                its vouchers: the file was set aside, not imported. */}
            {onResumeSieImport ? (
              <p className="text-sm text-muted-foreground">{t('ob_result_resume_sie_hint')}</p>
            ) : (
              <div className="space-y-2">
                <h4 className="text-sm font-medium">{t('ob_result_next_title')}</h4>
                <ol className="text-sm text-muted-foreground space-y-1.5 list-decimal list-inside">
                  <li>{t('ob_result_next_review')}</li>
                  <li>{t('ob_result_next_balance')}</li>
                  <li>{t('ob_result_next_import')}</li>
                </ol>
              </div>
            )}

            {/* Actions */}
            <div className="flex flex-wrap gap-3">
              {onResumeSieImport && (
                <Button onClick={onResumeSieImport}>
                  {t('ob_result_resume_sie')}
                  <ArrowRightIcon className="h-4 w-4" />
                </Button>
              )}
              {result.journal_entry_id && (
                <Button asChild variant={onResumeSieImport ? 'outline' : 'default'}>
                  <Link href={`/bookkeeping/${result.journal_entry_id}`}>
                    {t('ob_result_show_voucher')}
                    <ArrowRightIcon className="h-4 w-4 ml-2" />
                  </Link>
                </Button>
              )}
              <Button variant="outline" asChild>
                <Link href="/reports">
                  {t('ob_result_show_reports')}
                </Link>
              </Button>
              <Button variant="ghost" onClick={onNewImport}>
                {t('ob_result_new_import')}
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="bg-destructive/8 rounded-lg px-4 py-3">
              <p className="text-sm text-destructive">
                {result.error || t('ob_result_unknown_error')}
              </p>
            </div>

            <div className="flex gap-3">
              <Button variant="outline" onClick={onNewImport}>
                {t('ob_result_retry')}
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  )
}
