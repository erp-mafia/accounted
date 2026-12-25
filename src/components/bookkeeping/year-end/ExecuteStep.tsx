'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { StepBar } from '@/components/ui/step-bar'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { LockClosedIcon } from '@/components/icons'

interface ExecuteStepProps {
  periodName: string
  isRunning: boolean
  error: string | null
  /** Advisory: AB closing a profit year with no bolagsskatt booked. */
  bolagsskattMissing?: boolean
  /**
   * Whether the closed year can be opened again here (FiscalYearReopenDialog):
   * a form that prepares an årsredovisning, until it is signed, adopted or filed.
   */
  canBeReopened: boolean
  onBack: () => void
  onExecute: () => Promise<void>
}

/**
 * Final confirmation before executing year-end. The step says whether the year
 * can be opened again afterwards; red is only for a year the user cannot
 * reopen here.
 */
export function ExecuteStep({
  periodName,
  isRunning,
  error,
  bolagsskattMissing,
  canBeReopened,
  onBack,
  onExecute,
}: ExecuteStepProps) {
  const t = useTranslations('yearEndExecute')
  const tCommon = useTranslations('common')
  const [confirmOpen, setConfirmOpen] = useState(false)
  const { canWrite, lockedTitle } = useViewerLock()

  return (
    <div className="space-y-6">
      <section>
        <div className="mb-3 flex items-center gap-2 px-1">
          <LockClosedIcon className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          <h3 className="font-sans text-xs font-medium text-muted-foreground">{t('ready_title')}</h3>
          <div className="h-px flex-1 bg-border/60" />
        </div>
        <div className="space-y-4 px-1">
          <p className="text-sm">
            {t.rich('intro', { period: periodName, strong: (chunks) => <strong>{chunks}</strong> })}
          </p>
          <ul className="text-sm space-y-2 list-disc pl-5 text-muted-foreground">
            <li>{t('item_revaluation')}</li>
            <li>{t('item_closing_entry')}</li>
            <li>{t('closes')}</li>
            <li>{t('item_next_period')}</li>
            <li>{t('item_continuity')}</li>
          </ul>
          <p className="text-sm text-muted-foreground">
            {canBeReopened ? t('can_be_reopened') : t('cannot_be_reopened')}
          </p>
          {bolagsskattMissing && (
            <p className="text-xs leading-5 text-attn">{t('bolagsskatt_missing')}</p>
          )}
          <RowFailure>{error}</RowFailure>
        </div>
      </section>

      <StepBar>
        <Button variant="ghost" onClick={onBack} disabled={isRunning}>
          {tCommon('back')}
        </Button>
        <Button
          variant={canBeReopened ? 'default' : 'destructive'}
          onClick={() => setConfirmOpen(true)}
          loading={isRunning}
          disabled={!canWrite}
          title={lockedTitle}
        >
          {isRunning ? t('executing') : t('execute')}
        </Button>
      </StepBar>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={t('confirm_title')}
        description={t(canBeReopened ? 'confirm_can_be_reopened' : 'confirm_cannot_be_reopened', { period: periodName })}
        confirmLabel={t('confirm_label')}
        cancelLabel={tCommon('cancel')}
        destructive={!canBeReopened}
        onConfirm={onExecute}
      />
    </div>
  )
}
