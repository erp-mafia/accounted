'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { getErrorMessage } from '@/lib/errors/get-error-message'

type CutoffState =
  | { kind: 'idle' }
  | { kind: 'staging' }
  | { kind: 'staged'; operationId: string }
  | { kind: 'refused'; message: string; filedVatPeriods: string[] }

/** The filed tax periods a KONTANTMETOD_CUTOFF_VAT_PERIOD_FILED answer names. */
function filedVatPeriodsOf(body: unknown): string[] {
  const details = (body as { error?: { details?: { filed_vat_periods?: unknown } } } | null)?.error?.details
  const periods = details?.filed_vat_periods
  return Array.isArray(periods) ? periods.filter((p): p is string => typeof p === 'string') : []
}

/**
 * The kontantmetoden cut-off blocker's action on the year-end Kontroll step:
 * stages the cut-off (one verifikat per invoice unpaid at the year end) as a
 * proposal and links to it under Att godkänna, where the person reviews every
 * line before anything is booked. A filed VAT period the cut-off changes is
 * named in the refusal; "Förbered ändå" stages it acknowledged, and the
 * proposal then says that a corrected momsdeklaration is due.
 */
export function KontantmetodCutoffAction({ periodId }: { periodId: string }) {
  const t = useTranslations('year_end_preflight')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const { canWrite, lockedTitle } = useViewerLock()
  const [state, setState] = useState<CutoffState>({ kind: 'idle' })
  // The pressed button is gone once the proposal is staged: focus moves to
  // the link that replaces it, so a keyboard or screen reader user stays put.
  const reviewLink = useRef<HTMLAnchorElement>(null)
  useEffect(() => {
    if (state.kind === 'staged') reviewLink.current?.focus()
  }, [state.kind])

  async function stage(acknowledgeFiledVatPeriods: string[]) {
    setState({ kind: 'staging' })
    try {
      const res = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/kontantmetod-cutoff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          acknowledgeFiledVatPeriods.length > 0 ? { acknowledge_filed_vat_periods: acknowledgeFiledVatPeriods } : {},
        ),
      })
      const body: unknown = await res.json().catch(() => null)
      const operationId = (body as { data?: { operation_id?: unknown } } | null)?.data?.operation_id
      if (res.ok && typeof operationId === 'string') {
        setState({ kind: 'staged', operationId })
        return
      }
      setState({
        kind: 'refused',
        message: getErrorMessage(body, { locale, statusCode: res.status, fallback: t('cutoff_failed') }),
        filedVatPeriods: filedVatPeriodsOf(body),
      })
    } catch (err) {
      setState({
        kind: 'refused',
        message: getErrorMessage(err, { locale, fallback: t('cutoff_failed') }),
        filedVatPeriods: [],
      })
    }
  }

  if (state.kind === 'staged') {
    return (
      <p role="status" className="mt-2 text-[13px] leading-5 text-muted-foreground">
        {t('cutoff_staged')}{' '}
        <Link ref={reviewLink} href={`/pending/${state.operationId}`} className={QUIET_LINK_CLASS}>
          {t('cutoff_review')}
        </Link>
      </p>
    )
  }

  return (
    <div className="mt-2 space-y-2">
      {state.kind === 'refused' && (
        <p role="alert" className="text-[13px] leading-5 text-destructive">
          {state.message}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          disabled={!canWrite || state.kind === 'staging'}
          title={lockedTitle}
          onClick={() => void stage([])}
        >
          {state.kind === 'staging' ? t('cutoff_staging') : t('cutoff_stage')}
        </Button>
        {state.kind === 'refused' && state.filedVatPeriods.length > 0 && (
          <Button
            variant="outline"
            disabled={!canWrite}
            title={lockedTitle}
            onClick={() => void stage(state.filedVatPeriods)}
          >
            {t('cutoff_stage_anyway')}
          </Button>
        )}
      </div>
    </div>
  )
}
