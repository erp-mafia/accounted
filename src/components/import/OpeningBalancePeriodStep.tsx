'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { useTranslations } from 'next-intl'
import { ImportNotices } from '@/components/import/ImportNotices'
import { makeNotice } from '@/lib/import/notices'
import { pickDefaultOpeningBalancePeriod } from '@/lib/import/opening-balance/period-selection'
import { lineBalance } from '@/lib/bookkeeping/line-balance'
import { useFiscalPeriods } from '@/lib/reference-data/hooks'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Label } from '@/components/ui/label'
import { ExclamationCircleIcon } from '@/components/icons'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { formatCurrency } from '@/lib/utils'

interface EditableRow {
  id: string
  account_number: string
  account_name: string
  debit_amount: number
  credit_amount: number
}

interface OpeningBalancePeriodStepProps {
  rows: EditableRow[]
  /** The first day of the fiscal year they are for, where the person comes from a file or a link that says so. */
  yearStart?: string | null
  /** `replace` is true when the selected period already has opening balances
   *  (the existing IB verifikat will be stornoed and replaced). */
  onExecute: (fiscalPeriodId: string, replace: boolean) => void
  onBack: () => void
  isLoading: boolean
  error: string | null
}

export default function OpeningBalancePeriodStep({
  rows,
  yearStart,
  onExecute,
  onBack,
  isLoading,
  error,
}: OpeningBalancePeriodStepProps) {
  const t = useTranslations('import')
  // Session-cached period list (lib/reference-data).
  const { periods, isLoading: loadingPeriods } = useFiscalPeriods()
  const [selectedPeriodId, setSelectedPeriodId] = useState<string>('')
  // Auto-select once per load, never again on a background refresh of the list
  // (that would override a user pick). A period that already has an IB is a
  // valid pick: selecting it is what makes the replace path reachable.
  const autoSelectedRef = useRef(false)

  const { totalDebit, totalCredit, difference: balanceDiff } = lineBalance(rows)
  const isBalanced = balanceDiff === 0

  useEffect(() => {
    if (loadingPeriods || autoSelectedRef.current) return
    autoSelectedRef.current = true
    const openPeriod = pickDefaultOpeningBalancePeriod(periods, yearStart)
    if (openPeriod) setSelectedPeriodId(openPeriod.id)
  }, [periods, loadingPeriods, yearStart])

  const selectedPeriod = periods.find((p) => p.id === selectedPeriodId)
  const periodHasOB = !!selectedPeriod?.opening_balances_set
  const periodIsClosed = selectedPeriod?.is_closed
  const periodIsLocked = !!selectedPeriod?.locked_at

  // A period that already has IB can still be corrected, as long as it is open
  // and unlocked: the existing IB verifikat is stornoed and replaced.
  const canExecute =
    !!selectedPeriodId &&
    !periodIsClosed &&
    !periodIsLocked &&
    isBalanced &&
    !isLoading

  const handleExecute = useCallback(() => {
    if (canExecute) {
      onExecute(selectedPeriodId, periodHasOB)
    }
  }, [canExecute, selectedPeriodId, periodHasOB, onExecute])

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('ob_period_title')}</CardTitle>
        <CardDescription>
          {t('ob_period_description')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {/* Period selector */}
        <div className="space-y-2">
          <Label>{t('ob_period_label')}</Label>
          {loadingPeriods ? (
            // The field's own shape while the periods load.
            <LateReveal aria-label={t('ob_period_loading')}>
              <Skeleton className="h-8 w-full rounded-lg" />
            </LateReveal>
          ) : periods.length === 0 ? (
            <ImportNotices notices={[makeNotice('ob_no_periods', 'action')]} />
          ) : (
            <Select value={selectedPeriodId} onValueChange={setSelectedPeriodId}>
              <SelectTrigger>
                <SelectValue placeholder={t('ob_period_placeholder')} />
              </SelectTrigger>
              <SelectContent>
                {periods.map((p) => (
                  <SelectItem key={p.id} value={p.id} disabled={p.is_closed || !!p.locked_at}>
                    {t('ob_period_option', { name: p.name, start: p.period_start, end: p.period_end })}
                    {p.opening_balances_set && t('ob_period_has_ib_suffix')}
                    {p.is_closed && t('ob_period_closed_suffix')}
                    {p.locked_at && !p.is_closed && t('ob_period_locked_suffix')}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>

        {/* Replace notice: selecting a period that already has IB corrects it */}
        {periodHasOB && !periodIsClosed && !periodIsLocked && (
          <ImportNotices notices={[makeNotice('ob_period_has_ib', 'action')]} />
        )}

        {/* Summary */}
        <div className="rounded-lg p-4 space-y-3 bg-control shadow-raised">
          <h4 className="text-sm font-medium">{t('ob_period_summary')}</h4>
          <div className="grid grid-cols-2 gap-y-2 text-sm">
            <span className="text-muted-foreground">{t('ob_period_account_count')}</span>
            <span className="tabular-nums text-right">{rows.length}</span>
            <span className="text-muted-foreground">{t('ob_period_total_debit')}</span>
            <span className="tabular-nums text-right">
              {formatCurrency(totalDebit)}
            </span>
            <span className="text-muted-foreground">{t('ob_period_total_credit')}</span>
            <span className="tabular-nums text-right">
              {formatCurrency(totalCredit)}
            </span>
          </div>
          {isBalanced ? (
            <div className="flex items-center gap-2 pt-1 border-t-hairline text-sm">
              <StatusGlyph tone="ok" />
              <span>{t('ob_period_balanced')}</span>
            </div>
          ) : (
            <div className="flex items-center gap-2 pt-1 border-t-hairline text-sm">
              <StatusGlyph tone="error" className="shrink-0" />
              <span>
                {t.rich('ob_period_not_balanced', {
                  difference: formatCurrency(balanceDiff),
                  num: (chunks) => <span className="tabular-nums">{chunks}</span>,
                })}
              </span>
            </div>
          )}
        </div>

        {/* Error */}
        {error && (
          <div className="bg-destructive/8 flex items-start gap-3 rounded-lg px-4 py-3">
            <ExclamationCircleIcon className="h-4 w-4 text-destructive mt-0.5 shrink-0" />
            <p className="text-sm text-destructive">{error}</p>
          </div>
        )}

        {/* Actions */}
        <div className="flex justify-between pt-2">
          <Button variant="ghost" onClick={onBack} disabled={isLoading}>
            {t('mapping_back')}
          </Button>
          <Button onClick={handleExecute} disabled={!canExecute} loading={isLoading}>
            {isLoading ? (
              periodHasOB ? t('ob_replacing') : t('ob_booking')
            ) : periodHasOB ? (
              t('ob_period_replace')
            ) : (
              t('ob_period_book')
            )}
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}
