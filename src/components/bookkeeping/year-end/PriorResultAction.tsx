'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { getErrorMessage } from '@/lib/errors/get-error-message'

type ActionState =
  | { kind: 'idle' }
  | { kind: 'staging' }
  | { kind: 'staged'; operationId: string }
  | { kind: 'refused'; message: string }

/**
 * The action on the PRIOR_RESULT_NOT_DISPOSED blocker of the year-end Kontroll
 * step: stages the omföring of last year's result as a proposal and links to
 * it under Att godkänna, where the person reviews the lines before anything is
 * booked. While the year before still takes verifikat the amount can change,
 * so the row points to closing that year instead.
 */
export function PriorResultAction({
  periodId,
  openPreviousYear,
  onOpenYear,
}: {
  periodId: string
  openPreviousYear: { id: string; period_start: string; period_end: string } | null
  /** Shows another räkenskapsår on the Bokslut page. */
  onOpenYear: (periodId: string) => void
}) {
  const t = useTranslations('year_end_preflight')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const { canWrite, lockedTitle } = useViewerLock()
  const [state, setState] = useState<ActionState>({ kind: 'idle' })
  // The pressed button is gone once the proposal is staged: focus moves to
  // the link that replaces it, so a keyboard or screen reader user stays put.
  const reviewLink = useRef<HTMLAnchorElement>(null)
  useEffect(() => {
    if (state.kind === 'staged') reviewLink.current?.focus()
  }, [state.kind])

  async function stage() {
    setState({ kind: 'staging' })
    try {
      const res = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/prior-result-omforing`, { method: 'POST' })
      const body: unknown = await res.json().catch(() => null)
      const operationId = (body as { data?: { operation_id?: unknown } } | null)?.data?.operation_id
      if (res.ok && typeof operationId === 'string') {
        setState({ kind: 'staged', operationId })
        return
      }
      setState({
        kind: 'refused',
        message: getErrorMessage(body, { locale, statusCode: res.status, fallback: t('prior_result_failed') }),
      })
    } catch (err) {
      setState({ kind: 'refused', message: getErrorMessage(err, { locale, fallback: t('prior_result_failed') }) })
    }
  }

  if (openPreviousYear) {
    return (
      <p className="mt-2 text-[13px] leading-5 text-muted-foreground">
        {t('prior_result_close_first', { start: openPreviousYear.period_start, end: openPreviousYear.period_end })}{' '}
        <button type="button" onClick={() => onOpenYear(openPreviousYear.id)} className={QUIET_LINK_CLASS}>
          {t('prior_result_open_year')}
        </button>
      </p>
    )
  }

  if (state.kind === 'staged') {
    return (
      <p role="status" className="mt-2 text-[13px] leading-5 text-muted-foreground">
        {t('prior_result_staged')}{' '}
        <Link ref={reviewLink} href={`/pending/${state.operationId}`} className={QUIET_LINK_CLASS}>
          {t('prior_result_review')}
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
      <Button
        variant="outline"
        disabled={!canWrite}
        loading={state.kind === 'staging'}
        title={lockedTitle}
        onClick={() => void stage()}
      >
        {t('prior_result_stage')}
      </Button>
    </div>
  )
}
