'use client'

// "Markera som inlämnad": the run's AGI was filed without Accounted seeing
// the kvittens. Ticks off the period's AGI deadline, the same mark as in
// Viktiga datum and gnubok_mark_agi_period_filed: it stops the asking and is
// never a kvittens (lib/salary/agi/period-mark.ts).

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { RunAgiPeriodMark } from '@/lib/salary/agi/period-mark'

export const MARK_AGI_FILED_ID = 'mark-agi-filed'

interface Props {
  mark: RunAgiPeriodMark
  open: boolean
  onOpenChange: (open: boolean) => void
  onDone: () => void
}

export function MarkAgiFiled({ mark, open, onOpenChange, onDone }: Props) {
  const t = useTranslations('salary_agi')
  const locale = useLocale()
  const [filedOn, setFiledOn] = useState(() => todayIsoStockholm())
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  async function setCompletion(body: { is_completed: boolean; done_on?: string }) {
    const res = await fetch(`/api/deadlines/${mark.deadline_id}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (res.ok) return true
    const data = await res.json().catch(() => null)
    setFailure(getErrorMessage(data, { statusCode: res.status, locale: locale as ErrorLocale, fallback: t('mark_filed_retry') }))
    return false
  }

  async function run(completed: boolean) {
    setBusy(true)
    setFailure(null)
    try {
      // A tick made before the pay went out does not cover it, and ticking a
      // ticked deadline writes nothing: take it off first, so the new tick
      // carries the moment it is made.
      if (completed && mark.is_completed && !(await setCompletion({ is_completed: false }))) return
      if (!(await setCompletion(completed ? { is_completed: true, done_on: filedOn } : { is_completed: false }))) return
      onOpenChange(false)
    } catch {
      setFailure(t('mark_filed_retry'))
    } finally {
      setBusy(false)
      onDone()
    }
  }

  const error = failure && (
    <p role="alert" className="text-xs text-destructive">
      {t('mark_filed_failed')}. {failure}
    </p>
  )

  return (
    <div id={MARK_AGI_FILED_ID} className="scroll-mt-24 text-sm">
      {mark.marked ? (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            {t('mark_filed_line')}{' '}
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(false)}
              className="underline underline-offset-[3px] transition-colors duration-150 hover:text-foreground"
            >
              {t('mark_filed_undo')}
            </button>
          </p>
          {error}
        </div>
      ) : !open ? (
        <button
          type="button"
          onClick={() => onOpenChange(true)}
          className="text-xs text-muted-foreground underline-offset-[3px] transition-colors duration-150 hover:text-foreground hover:underline"
        >
          {t('mark_filed_toggle')}
        </button>
      ) : (
        <div className="space-y-3 rounded-lg border bg-card p-4">
          <p className="font-medium">{t('mark_filed_title')}</p>
          <p className="text-xs text-muted-foreground">{t('mark_filed_description')}</p>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            {t('mark_filed_date')}
            <input
              type="date"
              className="h-9 w-48 max-w-full rounded-md border bg-background px-2 text-sm"
              value={filedOn}
              max={todayIsoStockholm()}
              onChange={(e) => e.target.value && setFiledOn(e.target.value)}
            />
          </label>
          {error}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
              {t('mark_filed_cancel')}
            </Button>
            <Button onClick={() => void run(true)} loading={busy}>
              {t('mark_filed_button')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
