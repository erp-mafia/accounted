'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { CheckCircleIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { DetailSection } from '@/components/ui/detail-section'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  useDialogFailure,
} from '@/components/ui/dialog'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RowFailure } from '@/components/ui/row-failure'
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { AgiFilingMark } from '@/lib/deadlines/agi-period-filed'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'

/**
 * The run's AGI filed outside Accounted (on skatteverket.se, by an ombud or
 * from another system): the mark on the month's AGI deadline, the same one
 * Viktiga datum ticks and gnubok_mark_agi_period_filed sets. Nothing is sent
 * to Skatteverket, and no run, declaration or verifikat changes.
 */

/**
 * Ticks the deadline off on the filing date, or takes the tick away. A tick
 * from before this pay went out does not cover it, so a mark replaces the tick
 * already there, in the same write. Answers the mark as saved, or why it
 * failed. A deadline Skatteverket's kvittens confirmed meanwhile has no mark to
 * show, as readAgiFilingMark answers it.
 */
async function setTick(
  mark: AgiFilingMark,
  body: { is_completed: true; done_on: string; replace: true } | { is_completed: false },
  { locale, fallback }: { locale: ErrorLocale; fallback: string },
): Promise<{ saved: AgiFilingMark | null } | { reason: string }> {
  try {
    const res = await fetch(`/api/deadlines/${mark.deadline_id}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const answer = await res.json().catch(() => null)
    if (!res.ok) return { reason: getErrorMessage(answer, { locale, fallback, statusCode: res.status }) }
    const row = (answer as { data?: { completed_at?: string | null; status?: string | null } } | null)?.data
    if (row?.status === 'confirmed') return { saved: null }
    return { saved: { ...mark, marked: body.is_completed, completed_at: row?.completed_at ?? null } }
  } catch (err) {
    return { reason: getErrorMessage(err, { locale, fallback }) }
  }
}

/** The AGI section of a run whose month is marked: when, and the way back. */
export function AgiMarkedFiled({
  mark,
  readOnly,
  onChanged,
}: {
  mark: AgiFilingMark
  readOnly: boolean
  /** The mark is gone: the page shows that and reads the run again. */
  onChanged: (saved: AgiFilingMark | null) => Promise<void>
}) {
  const t = useTranslations('salary_agi')
  const locale = useLocale() as ErrorLocale
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  async function undo() {
    setBusy(true)
    setFailure(null)
    const outcome = await setTick(mark, { is_completed: false }, { locale, fallback: t('filed_outside_undo_failed') })
    if ('reason' in outcome) setFailure(outcome.reason)
    else await onChanged(outcome.saved)
    setBusy(false)
  }

  return (
    <DetailSection kicker={t('title')}>
      <div className="flex items-start gap-2 text-sm">
        <CheckCircleIcon className="mt-0.5 h-4 w-4 shrink-0 text-success" />
        <p className="text-muted-foreground tabular-nums">
          {t('filed_outside_marked', { date: mark.completed_at ? todayIsoStockholm(new Date(mark.completed_at)) : '' })}
          {!readOnly && (
            <>
              {' '}
              <button type="button" className={QUIET_LINK_CLASS} onClick={() => void undo()} disabled={busy}>
                {t('filed_outside_undo')}
              </button>
            </>
          )}
        </p>
      </div>
      <RowFailure className="mt-1">{failure}</RowFailure>
    </DetailSection>
  )
}

/** The line under the AGI panel of a run not filed from here: mark it as filed, with the date. */
export function MarkAgiFiled({
  mark,
  period,
  onChanged,
}: {
  mark: AgiFilingMark
  /** The AGI's redovisningsperiod, YYYY-MM: the payout month. */
  period: string
  /** The mark is set: the page shows it and reads the run again. */
  onChanged: (saved: AgiFilingMark | null) => Promise<void>
}) {
  const t = useTranslations('salary_agi')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const [open, setOpen] = useState(false)
  const [filedOn, setFiledOn] = useState(todayIsoStockholm)
  const [busy, setBusy] = useState(false)
  const [failure, fail] = useDialogFailure(open)

  async function save() {
    // The server refuses it too, in Swedish: said here in the person's language.
    if (filedOn > todayIsoStockholm()) return fail(t('filed_outside_future'))
    setBusy(true)
    fail(null)
    const outcome = await setTick(
      mark,
      { is_completed: true, done_on: filedOn, replace: true },
      { locale, fallback: t('filed_outside_failed') },
    )
    if ('reason' in outcome) fail(outcome.reason)
    else {
      setOpen(false)
      await onChanged(outcome.saved)
    }
    setBusy(false)
  }

  return (
    <>
      <p className="mt-3 text-[13px] leading-5 text-muted-foreground">
        {t('filed_outside_question')}{' '}
        <button type="button" className={QUIET_LINK_CLASS} onClick={() => setOpen(true)}>
          {t('filed_outside_mark')}
        </button>
      </p>
      <Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next) }}>
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle>{t('filed_outside_dialog_title', { period })}</DialogTitle>
            <DialogDescription>{t('filed_outside_dialog_body')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="agi-filed-on">{t('filed_outside_date')}</Label>
            <Input
              id="agi-filed-on"
              type="date"
              value={filedOn}
              max={todayIsoStockholm()}
              onChange={(e) => setFiledOn(e.target.value)}
              className="tabular-nums"
            />
          </div>
          <DialogFooter>
            {failure && <DialogFailure>{failure}</DialogFailure>}
            <Button variant="ghost" onClick={() => setOpen(false)} disabled={busy}>
              {tCommon('cancel')}
            </Button>
            <Button onClick={() => void save()} disabled={filedOn.length !== 10} loading={busy}>
              {t('filed_outside_mark')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
